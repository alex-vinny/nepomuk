#!/usr/bin/env node
'use strict';

/**
 * azure-connector — Azure DevOps CLI tool
 *
 * Usage: azure-connector <command> [subcommand] [options] [args]
 *
 * The command list lives in one place, printHelp() below (`azure-connector --help`), and the
 * guide in docs/. PR comments are Markdown files; work item comments are Markdown or HTML files.
 */


const path = require('path');
const fs = require('fs');
const os = require('os');
const { loadConfig, saveConfig, requirePat, parseUrl, patExpiry, warnIfExpiring, loadGeneratedBlocks } = require('./lib/config');
const { request, requestBinary, validatePat } = require('./lib/api');
const pr = require('./lib/pr');
const wi = require('./lib/workitem');
const { parseMentionSpecs, mentionedIds } = require('./lib/mentions');
const tasks = require('./lib/tasks');
const relations = require('./lib/relations');
const hierarchy = require('./lib/hierarchy');
const fmt = require('./lib/format');
const build = require('./lib/build');
const pool = require('./lib/pool');
// Suffixed: `repo` and `iteration` are already local variable names in several
// handlers, and a shadowed module reference fails at call time, not at load.
const iterationLib = require('./lib/iteration');
const repoLib = require('./lib/repo');
const links = require('./lib/links');
const verify = require('./lib/verify');

// ── helpers ────────────────────────────────────────────────────────────────

function die(msg) {
  console.error(`ERROR: ${msg}`);
  process.exit(1);
}

// A gated write runs only with --yes and without --dry-run: --dry-run always wins, so a
// preview that was asked for never turns into a write because --yes rode along.
function writeConfirmed(flags) {
  return Boolean(flags && flags.yes) && !(flags && flags['dry-run']);
}

// Azure repo paths look like "/SCH/Foo.cs". When this CLI is called from Git
// Bash, the MSYS layer rewrites a leading-slash argument into a Windows path
// before Node sees it (e.g. "/SCH/Foo.cs" -> "C:/Program Files/Git/SCH/Foo.cs"),
// which breaks the inline-comment anchor. Undo that mangling so --file works
// from any shell (and accept a slash-less path, which MSYS leaves untouched).
function normalizeAzureRepoPath(p) {
  // null/undefined/'' or a valueless flag (true) → no path (PR-level, not "/true").
  if (!p || p === true) return null;
  let s = String(p).replace(/\\/g, '/');

  // Clean repo-style path (typical when called from PowerShell/cmd).
  if (s.startsWith('/') && !/^\/[A-Za-z]:\//.test(s)) return s;

  // Strip the Git install root that MSYS prepended. EXEPATH points at the
  // bin dir (".../Git/bin" or ".../Git/usr/bin"); its parent is the root.
  const exe = (process.env.EXEPATH || '').replace(/\\/g, '/');
  const root = exe.replace(/\/(?:usr\/)?bin\/?$/i, '');
  if (root && s.toLowerCase().startsWith(root.toLowerCase() + '/')) {
    s = s.slice(root.length);
  }

  // If it still looks like a Windows drive path we couldn't recover, hand back
  // the original so the failure is visible rather than silently corrupted.
  if (/^[A-Za-z]:\//.test(s)) return p;

  return s.startsWith('/') ? s : '/' + s;
}

// The same MSYS rewrite hits `raw <path>` and `wiki get --page`, where it is worse than a
// broken anchor: the request goes out as ".../acme/C:/Program Files/Git/..." and Azure answers
// 400 "potentially dangerous Request.Path value ... (:)", which names neither the shell nor
// the fix. An API path or a wiki page never starts with a drive letter, so one that does was
// rewritten: recover it from the Git root, or refuse before any request.
function demangleMsysArg(value, what) {
  if (!value || value === true) return value;
  const s = String(value);
  if (!/^[A-Za-z]:[\\/]/.test(s)) return s;
  const fixed = normalizeAzureRepoPath(s);
  if (typeof fixed === 'string' && fixed !== s && fixed.startsWith('/')) return fixed;
  throw new Error(
    `${what} "${s}" looks like a path Git Bash rewrote into a Windows path — nothing was sent. ` +
    'Re-run with MSYS_NO_PATHCONV=1, drop the leading slash, or run from PowerShell.'
  );
}

// Flags that may be given more than once. Repeated, they become an array; given once they stay a
// plain value, so every command that reads them as one value keeps working (and refuses the array).
const REPEATABLE_FLAGS = new Set(['field']);

function parseArgs(argv) {
  const args = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      if (REPEATABLE_FLAGS.has(key) && key in flags) flags[key] = [].concat(flags[key], val);
      else flags[key] = val;
    } else {
      args.push(argv[i]);
    }
  }
  return { args, flags };
}

// Every flag any command reads. parseArgs accepts anything that starts with `--`,
// so without this check a typo (`--jsn`, `--porject`) is absorbed in silence and the
// command runs with the flag simply not applied — `wi get --json` printing human text
// and exiting 0 is the shape of that bug.
//
// This FAILS rather than warning, because the caller is usually an agent.
//
// A human sees a warning scroll past and reacts. An agent reads the exit code and
// the last line of output: a warning on stderr followed by exit 0 reads as success,
// so it records "I set --json" / "I passed --yes" and carries the wrong belief into
// every later step. The failure mode is silent and compounding.
//
// A hard error is the opposite: it is unmissable, it names the likely correction,
// and retrying with the fix costs one call. The usual argument against — breaking
// existing scripted callers — barely applies here, because those callers are agents
// that read the error and correct themselves. `--no-strict-flags` is the escape
// hatch for a genuinely unattended pipeline.
const KNOWN_FLAGS = new Set([
  'activity', 'all', 'all-fields', 'allow-duplicate', 'allow-empty', 'allow-hidden', 'area', 'as-comment', 'assignee', 'attach-images',
  'base-file', 'base-url', 'body-file', 'branch', 'comment', 'content', 'current', 'definition', 'depth',
  'desc', 'desc-file', 'draft', 'dry-run', 'entered', 'estimate', 'expect-head', 'field',
  'fields', 'file', 'filter', 'force', 'from-markdown', 'full', 'h', 'help', 'hours', 'ids', 'iteration', 'json', 'line',
  'name', 'no-preflight', 'no-resolve', 'no-type', 'no-validate', 'no-wi', 'org', 'out', 'page', 'parent', 'pat',
  'pat-name', 'pat-valid-to', 'pat-warn-days', 'profile', 'project', 'raw', 'repo',
  'since', 'source', 'state', 'status', 'target', 'team', 'time-in-state', 'title',
  'title-contains', 'top', 'type', 'unassigned', 'wi', 'wiki', 'wiql', 'work-items', 'yes', 'plan',
  'against', 'batch', 'verify', 'no-strict-flags',
  'strategy', 'delete-source-branch', 'transition-work-items', 'message-file', 'bypass', 'auto',
  'allow-same-level', 'to', 'content-type', 'mention',
  'wait', 'timeout', 'append', 'body-field', 'html', 'markdown',
  'stages', 'pool', 'builds',
]);

// Flags one command accepts on top of KNOWN_FLAGS. `pr diff --patch` asked for the unified
// diff before it became the default; it is still accepted there, and only there, so it can
// never be silently ignored by another command.
const COMMAND_FLAGS = {
  'pr diff': ['patch'],
  'wi detach': ['purge'],
};

/** Pure: the flags `<group> [sub]` accepts. */
function knownFlagsFor(group, sub) {
  const extra = COMMAND_FLAGS[`${group} ${sub}`];
  return extra ? new Set([...KNOWN_FLAGS, ...extra]) : KNOWN_FLAGS;
}

/**
 * Pure: unknown flags, each with a spelling suggestion when one is close.
 *
 * Picks the CLOSEST candidate, not the first within the threshold — taking the first
 * makes the suggestion depend on set order, and a wrong suggestion is worse than none
 * when the caller is an agent that will act on it.
 */
function closestFlag(name, known = KNOWN_FLAGS) {
  let best = null;
  let bestDistance = 3; // more than 2 edits is not a suggestion
  for (const candidate of known) {
    const d = levenshtein(name, candidate);
    if (d < bestDistance) { best = candidate; bestDistance = d; }
  }
  return best;
}

function unknownFlags(flags, known = KNOWN_FLAGS) {
  return Object.keys(flags || {})
    .filter((k) => !known.has(k))
    .map((k) => ({ flag: k, suggestion: closestFlag(k, known) }));
}

// --json is in KNOWN_FLAGS because many commands honour it, so the unknown-flag check
// lets it through everywhere. On a command that only prints text, the flag used to be
// accepted and ignored: `pr comments --json` printed text, exit 0, and the caller's
// JSON.parse failed one step later — or worse, a caller that did not parse believed it
// had the structured output. The list below is every command that really emits JSON;
// on any other, --json is refused up front, like an unknown flag.
const JSON_COMMANDS = new Set([
  'sprints', 'iterations', 'create-repo', 'raw',
  'repo list', 'repo get', 'repo refs',
  'pr get', 'pr list', 'pr comments', 'pr attachments', 'pr attach', 'pr timeline',
  'wi get', 'wi search', 'wi missing', 'wi relations', 'wi updates', 'wi history', 'wi attach',
  'build list', 'build last', 'pool queue',
]);

// The writes that run without --yes and take --dry-run. Under requireYes they preview unless --yes.
const DRY_RUN_WRITES = new Set([
  'pr create', 'pr comment', 'pr reply', 'pr edit-comment', 'pr set-desc',
  'wi set-field', 'wi set-state', 'wi complete', 'wi comment', 'wi edit-comment', 'wi set-estimate',
]);

/** Pure: does `<group> [sub]` emit JSON under --json? Groups without subcommands match on the group. */
function supportsJson(group, sub) {
  return JSON_COMMANDS.has(String(group)) || JSON_COMMANDS.has(`${group} ${sub}`);
}

function checkJsonSupported(flags, group, sub) {
  if (!flags || !flags.json || supportsJson(group, sub)) return;
  const cmd = !sub || sub === true ? String(group) : `${group} ${sub}`;
  die(`--json is not supported by "${cmd}" — nothing was run. That command prints text only, `
    + 'so the flag would have been ignored and the output would not parse. Drop --json, '
    + `or use one of: ${[...JSON_COMMANDS].join(', ')}.`);
}

function checkUnknownFlags(flags, known = KNOWN_FLAGS) {
  const unknown = unknownFlags(flags, known);
  if (!unknown.length) return;
  const lines = unknown.map(({ flag, suggestion }) => {
    const owners = Object.keys(COMMAND_FLAGS).filter((cmd) => COMMAND_FLAGS[cmd].includes(flag));
    if (owners.length) return `  --${flag}   accepted only by: ${owners.join(', ')}`;
    return `  --${flag}${suggestion ? `   did you mean --${suggestion}?` : '   (no close match)'}`;
  });
  if (flags['no-strict-flags']) {
    console.error(`warning: ignoring unknown flag(s):\n${lines.join('\n')}`);
    return;
  }
  die(`Unknown flag(s) — nothing was run:\n${lines.join('\n')}\n`
    + 'An unknown flag is silently dropped, so the command would have run WITHOUT it. '
    + 'Fix the spelling, or pass --no-strict-flags to proceed anyway.');
}

// Small edit distance, capped: only used to suggest a correction in a warning.
function levenshtein(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 99;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length];
}

// Convert literal escape sequences like \\n, \\t, \\r into real characters when the
// description is passed inline via --desc. Shells (especially PowerShell) pass the
// backslash-n text literally, so without this the PR description is rendered as one
// cramped line. File input (--body-file / --desc-file) is already real text and is
// left untouched.
function unescapeDescription(text) {
  if (text == null || typeof text !== 'string') return text;
  return text
    .replace(/\\n/g, '\n')
    .replace(/\\r\\n/g, '\n')
    .replace(/\\r/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\\\\/g, '\\');
}

// Resolve a work-item argument that may be either a full Azure DevOps URL or a
// bare numeric id. When a bare id is given, the project is taken from the
// --project flag, AZURE_PROJECT env var, or the configured default project.
function needWorkItemUrlOrId(raw, config, flags) {
  if (!raw) die('Missing work item URL or id.');

  const parsed = parseUrl(raw);
  if (parsed && parsed.type === 'workitem') {
    return parsed;
  }

  const id = parseInt(raw, 10);
  if (isNaN(id)) die(`Cannot parse work item URL or id: ${raw}`);

  const project = (flags.project && flags.project !== true)
    ? flags.project
    : (config.project || null);
  if (!project) die(
    `Work item id "${raw}" requires a project. Pass --project "<project>", ` +
    `set AZURE_PROJECT, or run: azure-connector config --project "<project>"`
  );

  return { type: 'workitem', org: config.org, project, id };
}

// Resolve a PR argument that may be either a full Azure DevOps URL or a bare
// numeric id. Unlike work items, a PR id is only unique within its repository,
// so a bare id also needs a project and a repo — taken from --project/--repo,
// the AZURE_PROJECT/AZURE_REPO env vars, or the configured defaults.
function needPrUrlOrId(raw, config, flags = {}) {
  if (!raw) die('Missing PR URL or id.');

  // `pr-compare` is only meaningful to the commands that handle it explicitly
  // (pr get / pr diff); they call parseUrl themselves before reaching here.
  const parsed = parseUrl(raw);
  if (parsed && parsed.type === 'pr') return parsed;
  if (parsed) die(`Expected a pr URL but got type '${parsed.type}'.`);

  const prId = parseInt(raw, 10);
  if (isNaN(prId) || String(prId) !== String(raw).trim()) {
    die(`Cannot parse PR URL or id: ${raw}`);
  }

  const pick = (k, envK, cfgK) =>
    (flags[k] && flags[k] !== true) ? flags[k] : (process.env[envK] || config[cfgK] || null);
  const project = pick('project', 'AZURE_PROJECT', 'project');
  const repo = pick('repo', 'AZURE_REPO', 'repo');

  const missing = [];
  if (!project) missing.push('--project "<project>" (or AZURE_PROJECT)');
  if (!repo) missing.push('--repo "<repo>" (or AZURE_REPO)');
  if (missing.length) die(
    `PR id "${raw}" requires ${missing.join(' and ')}. ` +
    'Set defaults with: azure-connector config --project "<p>" --repo "<r>", ' +
    'or pass the full PR URL instead.'
  );

  return { type: 'pr', org: config.org, project, repo, prId };
}

// ── command handlers ───────────────────────────────────────────────────────

async function cmdConfig(args, flags) {
  const config = loadConfig();
  const has = (k) => flags[k] && flags[k] !== true;
  if (flags.pat || flags.org || flags.project || flags.repo || flags['base-url'] || has('pat-valid-to') || has('pat-name') || has('pat-warn-days')) {
    const patch = {};
    if (flags.pat) patch.pat = flags.pat;
    if (flags.org) patch.org = flags.org;
    if (flags.project) patch.project = flags.project;
    if (flags.repo) patch.repo = flags.repo;
    if (flags['base-url']) patch.baseUrl = flags['base-url'];
    if (has('pat-valid-to')) patch.patValidTo = flags['pat-valid-to'];
    if (has('pat-name')) patch.patName = flags['pat-name'];
    if (has('pat-warn-days')) patch.patWarnDays = parseInt(flags['pat-warn-days'], 10);
    saveConfig(patch);
    return;
  }
  // Show current config (mask PAT)
  const masked = {
    pat: config.pat ? config.pat.slice(0, 6) + '…' + config.pat.slice(-4) : '(not set)',
    org: config.org,
    project: config.project || '(not set)',
    repo: config.repo || '(not set)',
    baseUrl: config.baseUrl,
    patName: config.patName || '(unknown)',
    patValidTo: config.patValidTo || '(unknown)',
    patWarnDays: config.patWarnDays,
    profile: config.profileName,
    patSource: config.patSource,
  };
  console.log(JSON.stringify(masked, null, 2));
  const e = patExpiry(config);
  if (e.known) {
    console.log(`\nPAT expiry: ${e.validTo} — ${e.expired ? `EXPIRED ${-e.daysLeft} day(s) ago` : `${e.daysLeft} day(s) left`}`);
  }
  if (config.profilesConfigured && config.profilesConfigured.length) {
    console.log(`\nProfiles:    ${config.profilesConfigured.join(', ')}  (select with --profile <name>, AZURE_PROFILE, or a URL's org)`);
  }
  console.log(`\nConfig file: ${require('./lib/config').configPath()}`);
  console.log('Env vars:    AZURE_PAT, AZURE_ORG, AZURE_PROJECT, AZURE_REPO, AZURE_BASE_URL, AZURE_PROFILE, AZURE_PAT_VALID_TO, AZURE_PAT_NAME, AZURE_PAT_WARN_DAYS, AZURE_PREFLIGHT');
}

// ── PAT commands ─────────────────────────────────────────────────────────────

async function cmdPatCheck(config) {
  const mask = config.pat ? config.pat.slice(0, 6) + '…' + config.pat.slice(-4) : '(not set)';
  console.log(`Org:      ${config.org}`);
  console.log(`Profile:  ${config.profileName}`);
  console.log(`PAT:      ${mask}  (source: ${config.patSource})`);
  console.log(`Name:     ${config.patName || '(unknown — record with: azure-connector config --pat-name "<name>")'}`);
  const e = patExpiry(config);
  if (e.known) {
    console.log(`Expires:  ${e.validTo}  (${e.expired ? `EXPIRED ${-e.daysLeft}d ago` : `${e.daysLeft}d left`})`);
  } else {
    console.log('Expires:  (unknown — record with: azure-connector config --pat-valid-to <YYYY-MM-DD>)');
  }
  process.stdout.write('Auth:     testing connectionData… ');
  try {
    const v = await validatePat(config);
    console.log(`OK — authenticated as ${v.user}`);
  } catch (err) {
    console.log('FAILED');
    die(err.message);
  }
  warnIfExpiring(config);
}

// ── PR commands ────────────────────────────────────────────────────────────

async function cmdPrGet(rawUrl, config, flags = {}) {
  const compare = parseUrl(rawUrl);
  if (compare && compare.type === 'pr-compare') {
    const { org, project, repo, sourceRef, targetRef } = compare;
    const result = await pr.findPullRequestsByBranch({ config, org, project, repo, sourceRef, targetRef });
    const prs = result.value || [];
    if (prs.length > 0) {
      prs.forEach((prData) => fmt.printPullRequest(prData));
    } else {
      console.log(`No PR found for ${sourceRef} → ${targetRef}. Showing branch diff:`);
      const diff = await pr.getBranchDiff({ config, org, project, repo, sourceRef, targetRef });
      fmt.printBranchDiff(diff, sourceRef, targetRef);
    }
    return;
  }

  const p = needPrUrlOrId(rawUrl, config, flags);
  const data = await pr.getPullRequest({ config, ...p });

  // Linked work items are what a reviewer needs first, and "(none)" is itself a
  // finding — so this is always fetched, not hidden behind a flag.
  const workItems = await pr.getPullRequestWorkItems({ config, ...p });

  // --full adds the review state: votes per reviewer and the thread counts.
  let extras = null;
  if (flags.full) {
    const threads = await pr.getComments({ config, ...p });
    extras = { threads: threads.value || [] };
  }

  if (flags.json) {
    console.log(JSON.stringify({ ...data, workItems, ...(extras || {}) }, null, 2));
    return;
  }

  fmt.printPullRequest(data, { workItems, ...(extras || {}) });
}

async function cmdPrDiff(rawUrl, config, flags = {}) {
  const compare = parseUrl(rawUrl);

  let org, project, repo, sourceRef, targetRef;

  if (compare && compare.type === 'pr-compare') {
    ({ org, project, repo, sourceRef, targetRef } = compare);
    // Strip refs/heads/ prefix if present
    sourceRef = sourceRef.replace(/^refs\/heads\//, '');
    targetRef = targetRef.replace(/^refs\/heads\//, '');
  } else {
    const parsed = needPrUrlOrId(rawUrl, config, flags);
    const prData = await pr.getPullRequest({ config, ...parsed });
    ({ org, project, repo } = parsed);
    sourceRef = prData.sourceRefName.replace(/^refs\/heads\//, '');
    targetRef = prData.targetRefName.replace(/^refs\/heads\//, '');
  }

  const diff = await pr.getBranchDiff({ config, org, project, repo, sourceRef, targetRef });
  const changes = (diff.changes || []).filter((c) => !c.item?.isFolder);

  fmt.printBranchDiff(diff, sourceRef, targetRef);

  if (!changes.length) return;

  // Unified diff is the default (that is what a review needs); --full / --content
  // restores the whole-file dump of every changed file from the source branch.
  const contentMode = flags.full === true || flags.content === true;

  if (!contentMode) {
    console.log('\nFetching unified diffs...');
    const results = [];
    for (const c of changes) {
      const filePath = c.item?.path;
      const changeType = c.changeType || 'edit';
      if (!filePath) {
        results.push({ path: filePath, changeType, patch: null });
        continue;
      }
      let oldContent = null;
      let newContent = null;
      if (changeType !== 'add') {
        try {
          oldContent = await pr.getFileContent({ config, org, project, repo, path: filePath, branch: targetRef });
        } catch (e) {
          oldContent = `(error fetching old content: ${e.message})`;
        }
      }
      if (changeType !== 'delete') {
        try {
          newContent = await pr.getFileContent({ config, org, project, repo, path: filePath, branch: sourceRef });
        } catch (e) {
          newContent = `(error fetching new content: ${e.message})`;
        }
      }
      const patch = fmt.computeUnifiedDiff(filePath, oldContent, newContent);
      results.push({ path: filePath, changeType, patch });
    }
    fmt.printPatches(results);
  } else {
    console.log('\nFetching file contents...');
    const results = [];
    for (const c of changes) {
      const filePath = c.item?.path;
      const changeType = c.changeType || 'edit';
      if (!filePath || changeType === 'delete') {
        results.push({ path: filePath, changeType, content: null });
        continue;
      }
      try {
        const content = await pr.getFileContent({ config, org, project, repo, path: filePath, branch: sourceRef });
        results.push({ path: filePath, changeType, content: typeof content === 'string' ? content : JSON.stringify(content, null, 2) });
      } catch (e) {
        results.push({ path: filePath, changeType, content: `(error fetching: ${e.message})` });
      }
    }
    fmt.printFileContents(results);
  }
}

async function cmdPrList(rawRepo, flags, config) {
  let org, project, repo;
  const parsed = rawRepo && rawRepo !== true ? parseUrl(rawRepo) : null;
  if (parsed && (parsed.type === 'repo' || parsed.type === 'pr' || parsed.type === 'tag')) {
    ({ org, project, repo } = parsed);
  } else {
    org = (flags.org && flags.org !== true) ? flags.org : config.org;
    project = (flags.project && flags.project !== true) ? flags.project : config.project;
    repo = (flags.repo && flags.repo !== true) ? flags.repo
      : (rawRepo && rawRepo !== true && !/^https?:/i.test(rawRepo) ? rawRepo : null);
  }
  if (!org || !project || !repo) {
    die('Usage: pr list <repo-url> | --project <p> --repo <r> [--status active|completed|abandoned|all] [--target <branch>] [--top <n>] [--since <YYYY-MM-DD>] [--json]');
  }
  const status = (flags.status && flags.status !== true) ? flags.status : 'completed';
  const top = (flags.top && flags.top !== true) ? parseInt(flags.top, 10) : 50;
  const targetRef = (flags.target && flags.target !== true) ? flags.target : undefined;
  const data = await pr.listPullRequests({ config, org, project, repo, status, top, targetRef });
  let prs = (data && data.value) || [];
  if (flags.since && flags.since !== true) {
    const since = new Date(`${flags.since}T00:00:00`);
    if (isNaN(since.getTime())) die(`Invalid --since date: ${flags.since} (use YYYY-MM-DD).`);
    prs = prs.filter((p) => new Date(p.closedDate || p.creationDate) >= since);
  }
  if (flags.json) { console.log(JSON.stringify(prs, null, 2)); return; }
  console.log(`${prs.length} PR(s) [${status}] in ${project}/${repo}${targetRef ? ` -> ${targetRef}` : ''}`);
  for (const p of prs) {
    const date = String(p.closedDate || p.creationDate || '').slice(0, 10);
    const author = String(p.createdBy?.displayName || '').slice(0, 22).padEnd(22);
    console.log(`#${p.pullRequestId}\t${date}\t${String(p.status).padEnd(9)}\t${author}\t${p.title}`);
  }
}

async function cmdPrComments(rawUrl, config, flags = {}) {
  const p = needPrUrlOrId(rawUrl, config, flags);
  const data = await pr.getComments({ config, ...p });
  if (flags.json) {
    console.log(JSON.stringify(pr.summarizeCommentThreads(data), null, 2));
    return;
  }
  fmt.printCommentThreads(data);
}

/**
 * `pr vote <url|id> <vote>` — cast, change or clear YOUR vote (the PAT's identity).
 *
 * Without --yes it prints the PR, your current vote and the one it would set, and exits.
 * The vote is a write that other people and branch policies act on, so it follows the
 * same rule as `pr complete`: nothing changes without --yes. --expect-head refuses the
 * vote when the PR moved after the review, so an approval never covers unread commits.
 */
async function cmdPrVote(rawUrl, voteArg, flags, config) {
  if (voteArg === undefined || voteArg === true) {
    die('Missing vote. Usage: pr vote <pr-url|id> <10|5|0|-5|-10|approve|approve-with-suggestions|reset|wait-for-author|reject> [--expect-head <sha>] [--yes]');
  }
  let vote;
  try { vote = pr.parseVote(voteArg); } catch (e) { die(e.message); }

  const p = needPrUrlOrId(rawUrl, config, flags);
  const data = await pr.getPullRequest({ config, ...p });
  const me = await validatePat(config);
  const mine = (data.reviewers || []).find((r) => String(r.id).toLowerCase() === String(me.id).toLowerCase());
  const current = mine ? Number(mine.vote) : null;
  const head = data.lastMergeSourceCommit && data.lastMergeSourceCommit.commitId;
  const branch = (r) => String(r || '').replace(/^refs\/heads\//, '');

  console.log(`PR #${p.prId}: ${data.title}`);
  console.log(`  ${branch(data.sourceRefName)} → ${branch(data.targetRefName)} · head ${head ? head.slice(0, 10) : '(unknown)'} · status ${data.status}`);
  console.log(`  reviewer: ${me.user}${mine ? '' : ' (not on the PR yet — the vote adds you)'}`);
  console.log(`  vote: ${current === null ? '(none)' : `${current} ${pr.voteLabel(current)}`} → ${vote} ${pr.voteLabel(vote)}`);

  const blockers = pr.voteBlockers(data, { expectHead: flags['expect-head'] });
  if (blockers.length) die(`Cannot vote on PR #${p.prId}:\n  - ${blockers.join('\n  - ')}`);

  if (current === vote) {
    console.log('\nYour vote is already that — nothing to change.');
    return;
  }
  if (!writeConfirmed(flags)) {
    console.log('\nDRY RUN — nothing was written. Re-run with --yes to set the vote.');
    return;
  }

  await pr.setReviewerVote({ config, ...p, reviewerId: me.id, vote });

  // Read it back: a 200 on the PUT is not proof the PR shows the vote.
  const after = await pr.getPullRequest({ config, ...p });
  const now = (after.reviewers || []).find((r) => String(r.id).toLowerCase() === String(me.id).toLowerCase());
  if (!now || Number(now.vote) !== vote) {
    die(`Azure accepted the request but PR #${p.prId} shows your vote as ${now ? now.vote : '(none)'}, not ${vote}. Check it in the web UI.`);
  }
  console.log(`\nVoted ${vote} (${pr.voteLabel(vote)}) on PR #${p.prId} as ${me.user}.`);
}

/**
 * `pr abandon` — previews the PR it would close unless --yes. A completed PR cannot be
 * abandoned and an abandoned one is left alone; the status is read back after the write.
 */
async function cmdPrAbandon(rawUrl, config, flags = {}) {
  const p = needPrUrlOrId(rawUrl, config, flags);
  const data = await pr.getPullRequest({ config, ...p });
  const branch = (r) => String(r || '').replace(/^refs\/heads\//, '');
  console.log(`PR #${p.prId}: ${data.title}`);
  console.log(`  ${branch(data.sourceRefName)} → ${branch(data.targetRefName)}${data.isDraft ? ' · draft' : ''}`);
  console.log(`  status: ${data.status} → abandoned`);

  if (data.status === 'abandoned') {
    console.log('\nThe PR is already abandoned — nothing to change.');
    return;
  }
  if (data.status !== 'active') {
    die(`PR #${p.prId} is ${data.status}; only an active PR can be abandoned. Nothing was written.`);
  }
  if (!writeConfirmed(flags)) {
    console.log('\nDRY RUN — nothing was written. Re-run with --yes to abandon the PR.');
    return;
  }

  await pr.abandonPullRequest({ config, ...p });
  // Read it back: a 200 on the PATCH is not proof the PR is closed.
  const after = await pr.getPullRequest({ config, ...p });
  if (after.status !== 'abandoned') {
    die(`Azure accepted the request but PR #${p.prId} shows status ${after.status}, not abandoned. Check it in the web UI.`);
  }
  console.log(`\nPR #${p.prId} abandoned. (Branches remain — delete them separately if needed.)`);
}

/**
 * `pr complete` — merge the PR now, with an optional policy bypass, or arm auto-complete.
 *
 * Without --yes it prints the plan (votes, pending policies, the options it would send)
 * and exits. The completion is pinned to the head shown in that plan, so a push between
 * the preview and the write makes Azure refuse it instead of merging unseen code.
 */
async function cmdPrComplete(rawUrl, flags, config) {
  const strategy = flags.strategy === undefined ? 'noFastForward' : flags.strategy;
  if (!pr.MERGE_STRATEGIES.includes(strategy)) {
    die(`--strategy must be one of: ${pr.MERGE_STRATEGIES.join(', ')}.`);
  }
  if (flags.bypass === true || (typeof flags.bypass === 'string' && !flags.bypass.trim())) {
    die('--bypass needs a reason, e.g. --bypass "Approved before the last push, which only merged the target branch". '
      + 'Azure records it on the PR.');
  }
  const bypassReason = typeof flags.bypass === 'string' ? flags.bypass.trim() : null;
  const auto = !!flags.auto;
  if (auto && bypassReason) die('--auto and --bypass do not mix: auto-complete waits for the policies, bypass skips them.');

  const p = needPrUrlOrId(rawUrl, config, flags);
  const data = await pr.getPullRequest({ config, ...p });
  if (data.status !== 'active') die(`PR #${p.prId} is "${data.status}", not active — nothing to complete.`);
  const workItemIds = (await pr.getPullRequestWorkItems({ config, ...p })).map((w) => w.id);
  const projectId = data.repository && data.repository.project && data.repository.project.id;
  const pending = projectId
    ? pr.pendingPolicies(await pr.getPolicyEvaluations({ config, ...p, projectId, prId: p.prId }))
    : null;

  let message = pr.defaultMergeMessage(data, workItemIds);
  const fromFile = !!flags['message-file'];
  if (fromFile) {
    try { message = require('fs').readFileSync(flags['message-file'], 'utf8').trim(); }
    catch (e) { die(`Could not read --message-file "${flags['message-file']}": ${e.message}`); }
    if (!message) die(`--message-file "${flags['message-file']}" is empty.`);
  }
  const fit = pr.fitMergeMessage({
    prData: data, workItemIds, message, fromFile,
    options: {
      strategy, deleteSourceBranch: !!flags['delete-source-branch'],
      transitionWorkItems: !!flags['transition-work-items'], bypassReason,
    },
  });
  message = fit.message;

  const head = data.lastMergeSourceCommit && data.lastMergeSourceCommit.commitId;
  const branch = (r) => String(r || '').replace(/^refs\/heads\//, '');
  console.log(`PR #${p.prId}: ${data.title}`);
  console.log(`  ${branch(data.sourceRefName)} → ${branch(data.targetRefName)}`);
  console.log(`  head ${head ? head.slice(0, 10) : '(unknown)'} · status ${data.status} · merge ${data.mergeStatus}`);
  console.log('  votes:');
  for (const r of data.reviewers || []) {
    console.log(`    ${String(r.vote).padStart(3)} ${pr.voteLabel(r.vote)}${r.isRequired ? ' (required)' : ''} — ${r.displayName}`);
  }
  if (pending == null) console.log('  policies: (could not resolve the project id; not checked)');
  else if (!pending.length) console.log('  policies: all blocking policies approved');
  else {
    console.log('  policies not approved yet:');
    for (const x of pending) console.log(`    ${x.status.padEnd(9)} ${x.type}${x.name ? ` — ${x.name}` : ''} (config ${x.id})`);
  }
  console.log(`  ${auto ? 'auto-complete' : 'complete now'} · ${strategy} · delete source branch: ${flags['delete-source-branch'] ? 'yes' : 'no'}`
    + ` · transition work items: ${flags['transition-work-items'] ? 'yes' : 'no'}`);
  if (bypassReason) console.log(`  BYPASS policies — reason: ${bypassReason}`);
  const firstLine = message.split(/\r?\n/)[0];
  console.log(`  merge message: ${firstLine}${message.length > firstLine.length ? ` (+${message.length - firstLine.length} chars)` : ''}`);
  console.log(`  completion options: ${fit.length}/${pr.MAX_COMPLETION_OPTIONS} chars`);
  if (fit.dropped) {
    console.log(`  note: title + description + work items made the options ${fit.originalLength}/${pr.MAX_COMPLETION_OPTIONS} chars,`
      + ' which Azure refuses; the description is left out of the merge message. Pass --message-file to write your own.');
  }

  const blockers = pr.completionBlockers(data, {
    expectHead: flags['expect-head'], auto, bypass: !!bypassReason, force: !!flags.force,
  });
  if (fit.tooLong) {
    blockers.push(`the completion options are ${fit.length} chars and Azure refuses more than ${pr.MAX_COMPLETION_OPTIONS}`
      + ` ("Completion options have exceeded the maximum encoded length"). `
      + (fromFile ? 'Shorten the --message-file.' : 'Shorten the PR title or the --bypass reason, or pass a short --message-file.'));
  }
  if (!auto && !bypassReason && pending && pending.length) {
    blockers.push(`${pending.length} blocking polic${pending.length === 1 ? 'y is' : 'ies are'} not approved. `
      + 'Wait for them, arm auto-complete with --auto, or skip them with --bypass "<reason>" if you are allowed to.');
  }
  if (blockers.length) die(`Cannot complete PR #${p.prId}:\n  - ${blockers.join('\n  - ')}`);

  if (!writeConfirmed(flags)) {
    console.log('\nDRY RUN — nothing was written. Re-run with --yes to ' + (auto ? 'arm auto-complete.' : 'complete.'));
    return;
  }

  const autoCompleteUserId = auto ? (await validatePat(config)).id : null;
  const body = pr.buildCompletionBody({
    prData: data,
    strategy,
    deleteSourceBranch: !!flags['delete-source-branch'],
    transitionWorkItems: !!flags['transition-work-items'],
    message,
    bypassReason,
    autoCompleteUserId,
  });
  await pr.completePullRequest({ config, ...p, body });

  if (auto) {
    const after = await pr.getPullRequest({ config, ...p });
    if (!after.autoCompleteSetBy) die(`Azure accepted the request but PR #${p.prId} shows no auto-complete. Check it in the web UI.`);
    console.log(`\nAuto-complete set on PR #${p.prId} by ${after.autoCompleteSetBy.displayName}; it merges once the policies pass.`);
    return;
  }

  // Azure finishes the merge asynchronously: the PATCH answers before the target moves.
  let after = null;
  for (let i = 0; i < 15; i++) {
    after = await pr.getPullRequest({ config, ...p });
    if (after.status === 'completed') break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (after.status !== 'completed') {
    die(`PR #${p.prId} is still "${after.status}" (merge ${after.mergeStatus}) 30 s after the request. `
      + `Run "pr get ${p.prId}" in a moment; if it stays active, Azure refused the completion.`);
  }
  const mergeCommit = after.lastMergeCommit && after.lastMergeCommit.commitId;
  console.log(`\nPR #${p.prId} completed${mergeCommit ? ` — merge commit ${mergeCommit.slice(0, 10)}` : ''}.`);
}

// Thin network wrapper around pr.threadsAnchoredAt — kept separate so the matching
// rule itself stays pure and unit-tested.
async function findThreadsAt({ config, p, filePath, lineNumber }) {
  try {
    const data = await pr.getComments({ config, ...p });
    return pr.threadsAnchoredAt(data, filePath, lineNumber);
  } catch (e) {
    console.error(`  note: could not check for duplicate threads (${e.message}); posting anyway.`);
    return [];
  }
}

// Resolve an inline-comment anchor against the PR's LATEST iteration so a comment
// never lands on a phantom line. Auto-corrects file-path casing/leading-slash,
// picks the correct side (right for add/edit, left for delete), and verifies the
// line exists on that side. Throws a clear, actionable error when it can't.
async function resolveInlineAnchor({ config, p, filePath, lineNumber, iterationsResp }) {
  const warnings = [];
  const its = iterationsResp || await pr.getIterations({ config, ...p });
  const iterations = (its && its.value) || [];
  if (!iterations.length) {
    throw new Error(`PR #${p.prId} has no iterations (no commits?). Cannot anchor an inline comment.`);
  }
  const latest = iterations[iterations.length - 1];
  const changesResp = await pr.getIterationChanges({ config, ...p, iterationId: latest.id });
  const entries = (changesResp && changesResp.changeEntries) || [];

  const norm = (s) => String(s || '').replace(/^\/+/, '').replace(/\\/g, '/').toLowerCase();
  const want = norm(filePath);
  const match = entries.find((e) => norm(e.item && e.item.path) === want);
  if (!match) {
    const sample = entries.map((e) => e.item && e.item.path).filter(Boolean).slice(0, 25);
    throw new Error(
      `File "${filePath}" is not among the ${entries.length} changed file(s) in PR #${p.prId} `
      + `(latest iteration ${latest.id}). Check the path, or the diff is stale.\nChanged files include:\n  `
      + sample.join('\n  ')
    );
  }

  const canonicalPath = match.item.path; // Azure's canonical casing
  if (canonicalPath !== filePath) warnings.push(`path corrected: "${filePath}" -> "${canonicalPath}"`);

  const changeType = String(match.changeType || '').toLowerCase();
  let side = 'right';
  if (changeType.includes('delete') && !changeType.includes('edit') && !changeType.includes('add')) {
    side = 'left';
    warnings.push('file is deleted in this PR; anchoring on the LEFT (pre-image) side');
  }

  if (lineNumber != null) {
    const commit = side === 'right'
      ? latest.sourceRefCommit && latest.sourceRefCommit.commitId
      : latest.targetRefCommit && latest.targetRefCommit.commitId;
    if (commit) {
      let content;
      try {
        content = await pr.getFileContent({ config, ...p, path: canonicalPath, commitId: commit });
      } catch (e) {
        warnings.push(`could not fetch file to verify line (${e.message}); posting without line verification`);
      }
      if (typeof content === 'string') {
        const lineCount = content.split(/\r\n|\r|\n/).length;
        if (lineNumber > lineCount) {
          throw new Error(
            `Line ${lineNumber} does not exist in "${canonicalPath}" (${side} side has ${lineCount} line(s)). `
            + `The diff used to pick this line is stale — re-read the PR diff and use the new right-hand line numbers.`
          );
        }
      }
    }
  }

  return { path: canonicalPath, line: lineNumber, side, warnings };
}

/**
 * `pr comment --batch <manifest.json>` — validate every anchor first, then post.
 *
 * The property this buys, together with --expect-head: EITHER THE WHOLE REVIEW
 * LANDS AGAINST THE HEAD YOU REVIEWED, OR NOTHING DOES. Posting one at a time in a
 * shell loop meant a failure at item 5 of 13 left the review half-published with no
 * record of where it stopped.
 *
 * Manifest: an array of items, or { expectHead, comments: [...] }.
 * Each item: { file, line, bodyFile } — bodyFile keeps rich text out of the shell,
 * which is the same reason inline text is refused everywhere else.
 */
async function cmdPrCommentBatch(rawUrl, flags, config) {
  const manifestPath = flags.batch;
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); }
  catch (e) { die(`Could not read --batch "${manifestPath}": ${e.message}`); }

  const items = Array.isArray(manifest) ? manifest : (manifest.comments || []);
  if (!items.length) die(`--batch "${manifestPath}" contains no comments.`);
  const expectHead = (flags['expect-head'] && flags['expect-head'] !== true)
    ? flags['expect-head'] : (Array.isArray(manifest) ? null : manifest.expectHead);

  const p = needPrUrlOrId(rawUrl, config, flags);
  const base = path.dirname(path.resolve(manifestPath));

  // ── phase 1: validate everything, post nothing ────────────────────────────
  const iterationsResp = await pr.getIterations({ config, ...p });
  const head = pr.latestHeadCommit(iterationsResp);
  if (expectHead) {
    const v = pr.checkExpectedHead(head, expectHead);
    if (!v.ok) {
      die(`PR #${p.prId} head has MOVED since the review was written.\n`
        + `  reviewed: ${v.expected}\n  current:  ${v.actual || '(unknown)'}\n`
        + `Nothing was posted — all ${items.length} comment(s) were held back.`);
    }
  }
  console.error(`Validating ${items.length} comment(s) against head ${String(head).slice(0, 10)}…`);

  const existing = await pr.getComments({ config, ...p }).catch(() => null);
  const prepared = [];
  const problems = [];
  for (const [i, item] of items.entries()) {
    const label = `#${i + 1}`;
    try {
      if (!item.bodyFile) throw new Error('missing "bodyFile"');
      const bodyPath = path.isAbsolute(item.bodyFile) ? item.bodyFile : path.join(base, item.bodyFile);
      const content = fs.readFileSync(bodyPath, 'utf8');
      if (!content.trim()) throw new Error(`body file "${item.bodyFile}" is empty`);
      // Uploading inside an all-or-nothing batch needs its own rules (what if post #5
      // fails after the images went up?), so a batch refuses local images for now.
      const localImages = pr.findLocalImageRefs(content, { baseDir: path.dirname(bodyPath) });
      if (localImages.length) {
        throw new Error(`body points at local image(s) (${localImages.map((r) => r.ref).join(', ')}), which a batch `
          + 'does not upload; post that comment alone with `pr comment --attach-images`');
      }

      let filePath = normalizeAzureRepoPath(item.file);
      const lineNumber = item.line != null ? parseInt(item.line, 10) : null;
      let side = 'right';
      if (filePath) {
        const anchor = await resolveInlineAnchor({ config, p, filePath, lineNumber, iterationsResp });
        filePath = anchor.path;
        side = anchor.side;
        anchor.warnings.forEach((w) => console.error(`  ${label} note: ${w}`));
        if (existing && !flags['allow-duplicate']) {
          const dup = pr.threadsAnchoredAt(existing, filePath, lineNumber);
          if (dup.length) throw new Error(`a thread already exists at ${filePath}:${lineNumber} (thread ${dup[0].id})`);
        }
      }
      prepared.push({ label, content, filePath, lineNumber, side });
    } catch (e) {
      problems.push(`  ${label} ${item.file || '(PR-level)'}:${item.line ?? ''} — ${e.message}`);
    }
  }

  if (problems.length) {
    die(`${problems.length} of ${items.length} comment(s) failed validation:\n${problems.join('\n')}\n`
      + 'Nothing was posted. Fix the manifest and re-run — a half-posted review is worse than none.');
  }
  console.error(`  ✓ all ${prepared.length} anchor(s) valid.`);

  if (flags['dry-run']) {
    console.log(`DRY RUN — ${prepared.length} comment(s) would be posted to PR #${p.prId}:`);
    for (const c of prepared) {
      console.log(`  ${c.label} ${c.filePath ? `${c.filePath}:${c.lineNumber ?? '(file)'} [${c.side}]` : 'PR-level'}`
        + `  (${c.content.length} chars)`);
    }
    return;
  }

  // ── phase 2: post ─────────────────────────────────────────────────────────
  const posted = [];
  for (const c of prepared) {
    try {
      const r = await pr.addComment({ config, ...p, content: c.content, filePath: c.filePath, lineNumber: c.lineNumber, side: c.side });
      posted.push({ label: c.label, threadId: r.id, where: c.filePath ? `${c.filePath}:${c.lineNumber ?? ''}` : 'PR-level' });
      console.log(`  ${c.label} posted — thread ${r.id}`);
    } catch (e) {
      // Validation passed, so a failure here is a transport/permission problem.
      // Report exactly what did land: silence would leave a partial review untracked.
      console.error(`\n  ${c.label} FAILED after ${posted.length} comment(s) were already posted: ${e.message}`);
      console.error('  Already posted (do NOT re-run the whole batch — you would duplicate these):');
      posted.forEach((x) => console.error(`    ${x.label} thread ${x.threadId}  ${x.where}`));
      process.exitCode = 1;
      return;
    }
  }
  console.log(`\n${posted.length} comment(s) posted to PR #${p.prId}.`);
}

async function cmdPrComment(rawUrl, text, flags, config) {
  if (flags.batch) return cmdPrCommentBatch(rawUrl, flags, config);
  if (text && text !== true) {
    die('Inline text is not supported for PR comments. Write the body to a Markdown file and use --body-file <path>.');
  }
  if (!flags['body-file']) {
    die('Missing --body-file <path>. PR comments must be provided from a Markdown file.');
  }
  let content;
  try {
    content = fs.readFileSync(flags['body-file'], 'utf8');
  } catch (e) {
    die(`Could not read --body-file "${flags['body-file']}": ${e.message}`);
  }
  if (!content.trim()) die('Comment body file is empty.');
  const p = needPrUrlOrId(rawUrl, config, flags);
  let filePath = normalizeAzureRepoPath(flags.file);
  const lineNumber = flags.line ? parseInt(flags.line, 10) : null;
  let side = 'right';

  // --expect-head: refuse to post when the PR has moved since the diff was read.
  // This is the guard --dry-run cannot give you: a shifted anchor still validates,
  // so a comment lands quietly on whatever now occupies that line.
  let iterationsResp = null;
  const expectHead = (flags['expect-head'] && flags['expect-head'] !== true) ? flags['expect-head'] : null;
  if (flags['expect-head'] === true) {
    die('--expect-head needs the commit sha you reviewed, e.g. --expect-head b31b63dc89. '
      + 'Get it from `pr diff --json` or from the iteration you based the review on.');
  }
  if (expectHead) {
    iterationsResp = await pr.getIterations({ config, ...p });
    const head = pr.latestHeadCommit(iterationsResp);
    const verdict = pr.checkExpectedHead(head, expectHead);
    if (!verdict.ok && verdict.reason === 'malformed') {
      die(`--expect-head "${expectHead}" is not a commit sha (expected 7-40 hex characters).`);
    }
    if (!verdict.ok) {
      die(`PR #${p.prId} head has MOVED since you read the diff.\n`
        + `  reviewed: ${verdict.expected}\n`
        + `  current:  ${verdict.actual || '(unknown)'}\n`
        + 'Nothing was posted. Line numbers from the old diff may now point at different code — '
        + 're-read the diff, re-check the anchors, then post against the new head.');
    }
    console.error(`  note: head confirmed at ${verdict.actual} (matched ${verdict.expected}).`);
  }

  // Self-correcting anchor: validate/repair the file+line against the PR's latest
  // iteration before posting (skip with --no-validate for the old blind behavior).
  if (filePath && !flags['no-validate']) {
    const anchor = await resolveInlineAnchor({ config, p, filePath, lineNumber, iterationsResp });
    filePath = anchor.path;
    side = anchor.side;
    anchor.warnings.forEach((w) => console.error(`  note: ${w}`));
  }

  // A second thread on a line that already has one is nearly always a repeat of a
  // finding, not a new one, and nothing else in the flow surfaces it — on a PR with
  // dozens of threads the alternative is grepping `pr comments` by hand.
  if (filePath && !flags['allow-duplicate']) {
    const existing = await findThreadsAt({ config, p, filePath, lineNumber });
    if (existing.length) {
      const where = `${filePath}:${lineNumber ?? '(file-level)'}`;
      die(`${existing.length} thread(s) already anchored at ${where}:\n`
        + existing.map((t) => `  thread ${t.id}  ${t.status || 'active'}  ${t.firstLine}`).join('\n')
        + '\nNothing was posted. If this really is a separate finding, re-run with --allow-duplicate.');
    }
  }

  const images = await planPrBodyImages({ content, bodyFile: flags['body-file'], flags, config, p });

  if (flags['dry-run']) {
    console.log('DRY RUN — nothing posted.');
    console.log(filePath ? `Would anchor at: ${filePath}:${lineNumber ?? '(file-level)'} [${side} side]` : 'Would post a PR-level comment.');
    const body = images ? images.preview : content;
    if (images) printImagePlan(images);
    console.log(`Body (${body.length} chars):\n${body}`);
    return;
  }

  if (images) content = await images.commit();
  const result = await postAfterImages(images, () => pr.addComment({ config, ...p, content, filePath, lineNumber, side }));
  console.log(`Comment posted. Thread ID: ${result.id}`);
  if (result.threadContext?.filePath) {
    const loc = result.threadContext.rightFileStart?.line || result.threadContext.leftFileStart?.line;
    console.log(`Location: ${result.threadContext.filePath}:${loc ?? ''} [${side} side]`);
  }
}

// `pr link` / `wi link` — emit the canonical reference line instead of retyping it.
// The project comes from the PR's own repository object / the work item's Area path
// root and is never assumed: an org can hold repos spread across several projects
// and work items split across more than one board, so a hand-built link is one
// wrong segment away from pointing nowhere.
async function cmdPrLink(rawUrl, flags, config) {
  const p = needPrUrlOrId(rawUrl, config, flags);
  const data = await pr.getPullRequest({ config, ...p });
  const project = data.repository?.project?.name || p.project;
  const repo = data.repository?.name || p.repo;
  let wiId = (flags.wi && flags.wi !== true) ? flags.wi : null;
  if (!wiId && !flags['no-wi']) {
    try {
      const wis = await pr.getPullRequestWorkItems({ config, ...p });
      wiId = (wis && wis[0] && wis[0].id) || null;
    } catch { /* a PR with no work item is a finding, not an error — leave the tag off */ }
  }
  const line = links.prLinkLine({ org: p.org || config.org, project, repo, prId: p.prId, title: data.title, wiId });
  console.log(line);
  if (!wiId) console.error('  note: no linked work item — the [PBI ...] tag was omitted.');
}

async function cmdWiLink(rawUrl, flags, config) {
  const p = needWorkItemUrlOrId(rawUrl, config, flags);
  const data = await wi.getWorkItem({ config, ...p });
  const f = data.fields || {};
  const project = links.projectFromAreaPath(f['System.AreaPath']) || p.project;
  if (!project) die('Could not resolve the project: the work item has no System.AreaPath. Pass --project.');
  const line = links.wiLinkLine({
    org: p.org || config.org,
    project,
    wiId: p.id,
    title: f['System.Title'],
    type: flags['no-type'] ? null : f['System.WorkItemType'],
  });
  console.log(line);
  if (p.project && project !== p.project) {
    console.error(`  note: project resolved from the Area path as "${project}" (you passed "${p.project}").`);
  }
}

/**
 * --base-file: the description this edit was built from. Another session (or a person) may have
 * changed the PR description after it was read; writing on top of a stale copy silently undoes that
 * change (seen 2026-11-11: a parallel edit to the last line was reverted). Compares the live
 * description with the base, ignoring CRLF and trailing whitespace, and stops before any write.
 */
async function refuseIfDescriptionMoved(baseFile, description, config, p) {
  if (baseFile === true || baseFile === '') die('--base-file needs the path of the description you started from.');
  if (description == null) die('--base-file guards a description change: pass the new text with --body-file.');
  let base;
  try { base = require('fs').readFileSync(baseFile, 'utf8'); }
  catch (e) { die(`Could not read --base-file "${baseFile}": ${e.message}`); }
  const norm = (s) => String(s || '').replace(/\r\n/g, '\n').replace(/\s+$/, '');
  const live = norm((await pr.getPullRequest({ config, ...p })).description);
  if (live === norm(base)) return;
  const a = live.split('\n');
  const b = norm(base).split('\n');
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  die(`PR #${p.prId} description changed since --base-file was read (first difference at line ${i + 1}):\n`
    + `  base: ${b[i] === undefined ? '(end)' : b[i]}\n  live: ${a[i] === undefined ? '(end)' : a[i]}\n`
    + 'Re-read it (pr get --json), apply your change on top and re-run. Nothing was updated.');
}

async function cmdPrSetDesc(rawUrl, text, flags, config) {
  const p = needPrUrlOrId(rawUrl, config, flags);
  let description = (text && text !== true) ? unescapeDescription(text) : null;
  if (flags['body-file']) {
    try { description = require('fs').readFileSync(flags['body-file'], 'utf8'); }
    catch (e) { die(`Could not read --body-file "${flags['body-file']}": ${e.message}`); }
  }
  const newTitle = (flags.title && flags.title !== true) ? flags.title : null;
  const newTarget = flags.target !== undefined ? pr.targetBranchName(flags.target) : null;
  if (flags.target !== undefined && !newTarget) die('--target needs a branch name, e.g. --target releases/rc/x.');
  if (description == null && newTitle == null && newTarget == null) {
    die('Nothing to update. Provide new description text inline, via --body-file <path>, --title "<text>" and/or --target <branch>.');
  }
  if (newTarget && !(await pr.getRef({ config, ...p, branch: newTarget }))) {
    die(`Target branch "${newTarget}" does not exist in ${p.repo}. Nothing was updated.`);
  }
  if (flags['base-file'] !== undefined) await refuseIfDescriptionMoved(flags['base-file'], description, config, p);

  // Azure DevOps limits the PR description to 4000 characters (API returns HTTP 400 otherwise).
  // With images the limit is checked on the rewritten text, before anything is uploaded:
  // each attachment url is ~190 characters.
  const MAX_PR_DESCRIPTION = 4000;
  const tooLong = (d, note = '') => `PR description has ${d.length} characters${note}; Azure DevOps allows at most `
    + `${MAX_PR_DESCRIPTION}. Trim it (e.g. keep the summary in the description and move extra detail into a PR comment).`;
  const images = description != null
    ? await planPrBodyImages({ content: description, bodyFile: flags['body-file'], flags, config, p })
    : null;
  const measured = images ? images.preview : description;
  if (measured != null && measured.length > MAX_PR_DESCRIPTION) {
    die(tooLong(measured, images ? ' once the image urls are in' : '') + (images ? ' Nothing was uploaded.' : ''));
  }

  if (flags['dry-run']) {
    console.log('DRY RUN — nothing updated.');
    if (newTitle) console.log(`Title: ${newTitle}`);
    if (newTarget) console.log(`Target: refs/heads/${newTarget}`);
    if (images) printImagePlan(images);
    if (measured != null) console.log(`Description (${measured.length} chars):\n${measured}`);
    return;
  }

  if (images) {
    description = await images.commit();
    if (description.length > MAX_PR_DESCRIPTION) {
      die(`${tooLong(description, ' with the real urls')} The images are attached to the PR; after trimming, `
        + 're-run: identical files are reused, not uploaded again.');
    }
  }
  const targetRefName = newTarget ? `refs/heads/${newTarget}` : null;
  await postAfterImages(images, () => pr.updatePullRequest({ config, ...p, title: newTitle, description, targetRefName }));
  console.log(`PR #${p.prId} updated${newTitle ? ' (title)' : ''}${description != null ? ' (description)' : ''}`
    + `${newTarget ? ` (target ${targetRefName})` : ''}.`);
}

/**
 * `pr delete-thread <url|id> <threadId> [--comment <n>] [--yes]` — delete one of your own
 * comments, then close its thread.
 *
 * Without --yes it prints the comment and the status change and exits. The thread must be in
 * the listing of the PR in the url (see requirePrThread), the comment must be live, and it must
 * be yours: deleting a reviewer's finding loses their text, and to resolve their thread
 * `close-thread` or `thread-status` is enough. A failed delete stops before the close.
 */
async function cmdPrDeleteThread(rawUrl, threadIdStr, flags, config) {
  const usage = 'Usage: pr delete-thread <pr-url|id> <threadId> [--comment <n>] [--yes]';
  if (!threadIdStr || threadIdStr === true) die(`Missing threadId argument. ${usage}`);
  const threadId = parseInt(threadIdStr, 10);
  if (isNaN(threadId) || String(threadId) !== String(threadIdStr).trim()) die(`Invalid threadId: ${threadIdStr}`);
  const commentArg = flags.comment === undefined ? '1' : String(flags.comment);
  const commentId = parseInt(commentArg, 10);
  if (isNaN(commentId) || String(commentId) !== commentArg.trim()) die(`Invalid --comment: ${flags.comment}`);

  const p = needPrUrlOrId(rawUrl, config, flags);
  const thread = requirePrThread(await pr.getComments({ config, ...p }), threadId, p.prId, 'deleted');
  const comment = pr.findThreadComment(thread, commentId);
  if (!comment) {
    die(`Comment ${commentId} is not in thread ${threadId} of PR #${p.prId} (or it was deleted). `
      + 'Get the comment ids with `pr comments --json`. Nothing was deleted.');
  }
  const me = await validatePat(config);
  const author = comment.author || {};
  const authorName = author.displayName || author.uniqueName || author.id || '(unknown)';
  if (!author.id || String(author.id).toLowerCase() !== String(me.id).toLowerCase()) {
    die(`Comment ${commentId} in thread ${threadId} was written by ${authorName}, not by you (${me.user}). `
      + 'delete-thread deletes only your own comments. To resolve the thread, use '
      + `\`pr close-thread ${p.prId} ${threadId} --yes\` or \`pr thread-status\`. Nothing was deleted.`);
  }

  const text = comment.content == null ? '' : String(comment.content);
  const excerpt = text.length > 300 ? `${text.slice(0, 300)}…` : text;
  const others = (thread.comments || []).filter((c) => !c.isDeleted && Number(c.id) !== commentId).length;
  const current = thread.status == null ? null : thread.status;
  const close = !pr.sameThreadStatus(current, 'closed');
  console.log(`PR #${p.prId} · thread ${threadId} (${threadWhere(thread)})`);
  console.log(`  delete comment ${commentId} by ${authorName} (${text.length} chars)`
    + `${others ? ` — ${others} other comment(s) stay` : ''}:`);
  console.log(excerpt.split('\n').map((l) => `    ${l}`).join('\n'));
  console.log(`  status: ${current === null ? '(none)' : current}${close ? ' → closed' : ' (already closed)'}`);

  if (!writeConfirmed(flags)) {
    console.log('\nDRY RUN — nothing was deleted. Re-run with --yes to delete the comment and close the thread.');
    return;
  }
  try {
    await pr.deleteComment({ config, ...p, threadId, commentId });
  } catch (e) {
    die(`Could not delete comment ${commentId} from thread ${threadId}: ${e.message}. The thread was not closed.`);
  }
  console.log(`\nComment ${commentId} deleted from thread ${threadId}.`);
  if (!close) return;
  try {
    await setThreadStatusChecked({ config, p, threadId, status: 'closed' });
  } catch (e) { die(`The comment is deleted, but closing the thread failed: ${e.message}`); }
  console.log(`Thread ${threadId} closed.`);
}

async function cmdPrReply(rawUrl, threadIdStr, text, flags, config) {
  if (flags.batch !== undefined) return cmdPrReplyBatch(rawUrl, threadIdStr, flags, config);
  if (!threadIdStr) die('Missing threadId argument. Get it via `pr comments`.');
  const threadId = parseInt(threadIdStr, 10);
  if (isNaN(threadId)) die(`Invalid threadId: ${threadIdStr}`);
  if (text && text !== true) {
    die('Inline text is not supported for PR replies. Write the body to a Markdown file and use --body-file <path>.');
  }
  if (!flags['body-file']) {
    die('Missing --body-file <path>. PR replies must be provided from a Markdown file.');
  }
  let content;
  try {
    content = fs.readFileSync(flags['body-file'], 'utf8');
  } catch (e) {
    die(`Could not read --body-file "${flags['body-file']}": ${e.message}`);
  }
  if (!content.trim()) die('Reply body file is empty.');
  const p = needPrUrlOrId(rawUrl, config, flags);
  const parentCommentId = flags.comment ? parseInt(flags.comment, 10) : 1;
  const images = await planPrBodyImages({ content, bodyFile: flags['body-file'], flags, config, p });
  // Azure posts a reply to a thread of another PR without a word: the thread must be in
  // this PR's listing. Checked after the local-only refusals and before any upload or post.
  requirePrThread(await pr.getComments({ config, ...p }), threadId, p.prId, 'posted');
  if (flags['dry-run']) {
    console.log(`DRY RUN — nothing posted. Would reply in thread ${threadId} (to comment ${parentCommentId}).`);
    const body = images ? images.preview : content;
    if (images) printImagePlan(images);
    console.log(`Body (${body.length} chars):\n${body}`);
    return;
  }
  if (images) content = await images.commit();
  const result = await postAfterImages(images, () => pr.replyToThread({ config, ...p, threadId, content, parentCommentId }));
  console.log(`Reply posted in thread ${threadId} (comment id ${result.id}).`);
}

async function cmdPrEditComment(rawUrl, threadIdStr, text, flags, config) {
  if (!threadIdStr) die('Missing threadId argument.');
  const threadId = parseInt(threadIdStr, 10);
  if (isNaN(threadId)) die(`Invalid threadId: ${threadIdStr}`);
  if (text && text !== true) {
    die('Inline text is not supported for PR comment edits. Write the body to a Markdown file and use --body-file <path>.');
  }
  if (!flags['body-file']) {
    die('Missing --body-file <path>. PR comment edits must be provided from a Markdown file.');
  }
  let content;
  try {
    content = fs.readFileSync(flags['body-file'], 'utf8');
  } catch (e) {
    die(`Could not read --body-file "${flags['body-file']}": ${e.message}`);
  }
  if (!content.trim()) die('Comment body file is empty.');
  const p = needPrUrlOrId(rawUrl, config, flags);
  const commentId = flags.comment ? parseInt(flags.comment, 10) : 1;
  if (isNaN(commentId)) die(`Invalid --comment: ${flags.comment}`);
  const append = !!flags.append;
  const images = await planPrBodyImages({ content, bodyFile: flags['body-file'], flags, config, p });

  // The thread must be in this PR's listing: Azure edits a thread of another PR without a
  // word. With --append the text is added to the END of the comment as it is now, so the
  // current text is read from that same listing.
  const thread = requirePrThread(await pr.getComments({ config, ...p }), threadId, p.prId, 'updated');
  let existing = null;
  if (append) {
    const comment = pr.findThreadComment(thread, commentId);
    if (!comment) {
      die(`Comment ${commentId} is not in thread ${threadId} of PR #${p.prId} (or it was deleted). `
        + 'Get the comment ids with `pr comments --json`. Nothing was updated.');
    }
    existing = comment.content == null ? '' : String(comment.content);
  }

  const finalBody = (added) => (append ? pr.appendCommentContent(existing, added) : added);
  if (flags['dry-run']) {
    console.log(append
      ? `DRY RUN — nothing updated. Would append to comment ${commentId} in thread ${threadId} (${existing.length} chars kept).`
      : `DRY RUN — nothing updated. Would replace comment ${commentId} in thread ${threadId}.`);
    const body = finalBody(images ? images.preview : content);
    if (images) printImagePlan(images);
    console.log(`Body (${body.length} chars):\n${body}`);
    return;
  }
  if (images) content = await images.commit();
  content = finalBody(content);
  await postAfterImages(images, () => pr.editComment({ config, ...p, threadId, commentId, content }));
  console.log(`Comment ${commentId} in thread ${threadId} ${append ? 'appended to' : 'updated'}.`);
}

/**
 * The thread `threadId` from the listing of PR `prId`, or exit 1. Azure does not check that
 * a thread id in the url belongs to that PR: a write with a thread id of another PR lands
 * on the other PR, silently. `what` completes "Nothing was ___." in the message.
 */
function requirePrThread(threadsResp, threadId, prId, what) {
  const found = pr.findPrThread(threadsResp, threadId);
  if (found.reason === 'not-on-pr') {
    die(`Thread ${threadId} is not on PR #${prId}. Azure would accept the write and apply it to whichever PR `
      + `owns that thread. Take the id from \`pr comments ${prId}\`. Nothing was ${what}.`);
  }
  if (found.reason === 'deleted') die(`Thread ${threadId} on PR #${prId} is deleted. Nothing was ${what}.`);
  return found.thread;
}

function threadWhere(thread) {
  const ctx = thread && thread.threadContext;
  if (!ctx || !ctx.filePath) return 'PR-level';
  const line = (ctx.rightFileStart && ctx.rightFileStart.line) || (ctx.leftFileStart && ctx.leftFileStart.line);
  return `${ctx.filePath}${line ? `:${line}` : ''}`;
}

/**
 * PATCH a thread's status, then read the thread back: a 200 on the PATCH is not proof the
 * PR shows it. Throws when the status Azure kept is not the one sent.
 */
async function setThreadStatusChecked({ config, p, threadId, status }) {
  await pr.updateThread({ config, ...p, threadId, status });
  const after = await pr.getThread({ config, ...p, threadId });
  if (!after || !pr.sameThreadStatus(after.status, status)) {
    throw new Error(`Azure accepted the request but thread ${threadId} on PR #${p.prId} shows status `
      + `"${after && after.status != null ? after.status : '(none)'}", not "${status}". Check it in the web UI.`);
  }
}

/**
 * `pr thread-status <url|id> <threadId> <status>` — set a thread's status.
 *
 * Without --yes it prints the current and new status and exits. The thread must be in the
 * listing of the PR in the url (see requirePrThread); the status is read back after the write.
 * Replaces `raw PATCH .../threads/{id}`, which has neither check.
 */
async function cmdPrThreadStatus(rawUrl, threadIdStr, statusArg, flags, config, { usage: ownUsage, verb = 'written' } = {}) {
  const usage = ownUsage || `Usage: pr thread-status <pr-url|id> <threadId> <${pr.THREAD_STATUSES.join('|')}> [--yes]`;
  if (!threadIdStr || threadIdStr === true) die(`Missing threadId argument. ${usage}`);
  const threadId = parseInt(threadIdStr, 10);
  if (isNaN(threadId) || String(threadId) !== String(threadIdStr).trim()) die(`Invalid threadId: ${threadIdStr}`);
  if (statusArg === undefined || statusArg === true) die(`Missing status. ${usage}`);
  let status;
  try { status = pr.parseThreadStatus(statusArg); } catch (e) { die(e.message); }

  const p = needPrUrlOrId(rawUrl, config, flags);
  const thread = requirePrThread(await pr.getComments({ config, ...p }), threadId, p.prId, verb);
  const current = thread.status == null ? null : thread.status;
  console.log(`PR #${p.prId} · thread ${threadId} (${threadWhere(thread)})`);
  console.log(`  status: ${current === null ? '(none)' : current} → ${status}`);

  if (pr.sameThreadStatus(current, status)) {
    console.log('\nThe thread is already in that status — nothing to change.');
    return;
  }
  if (!writeConfirmed(flags)) {
    console.log('\nDRY RUN — nothing was written. Re-run with --yes to set the status.');
    return;
  }
  try {
    await setThreadStatusChecked({ config, p, threadId, status });
  } catch (e) { die(e.message); }
  console.log(`\nThread ${threadId} on PR #${p.prId} is now ${status}.`);
}

/**
 * `pr reply --batch <manifest.json>` — answer several existing threads in one command.
 *
 * Same contract as `pr comment --batch`: every item is validated — each thread is on THIS
 * PR, each parent comment exists, each body file exists, is not empty and points at no
 * local image, each status is valid — and the head is checked against --expect-head,
 * before the first reply is posted. Replies posted one by one used to cross with a push
 * by the author; the head check holds them all back instead.
 *
 * Manifest: an array, or { expectHead, replies: [...] }.
 * Each item: { thread, bodyFile, status?, comment? } — bodyFile relative to the manifest,
 * comment = parent comment id (default 1), status set after the reply and read back.
 */
async function cmdPrReplyBatch(rawUrl, threadIdStr, flags, config) {
  const manifestPath = flags.batch;
  if (manifestPath === true || !String(manifestPath).trim()) die('--batch needs the path of a manifest file.');
  if (threadIdStr !== undefined && threadIdStr !== true) {
    die('pr reply --batch takes no <threadId>: the manifest names the threads. Nothing was posted.');
  }
  for (const f of ['body-file', 'comment', 'attach-images']) {
    if (flags[f] !== undefined) {
      die(`--${f} does not apply to pr reply --batch (set "bodyFile"/"comment" per item; a batch uploads no images). Nothing was posted.`);
    }
  }
  if (flags['expect-head'] === true) {
    die('--expect-head needs the commit sha the replies were written against, e.g. --expect-head b31b63dc89.');
  }

  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); }
  catch (e) { die(`Could not read --batch "${manifestPath}": ${e.message}`); }
  const items = Array.isArray(manifest) ? manifest : ((manifest && manifest.replies) || []);
  if (!Array.isArray(items) || !items.length) die(`--batch "${manifestPath}" contains no replies.`);
  const expectHead = flags['expect-head'] !== undefined
    ? flags['expect-head'] : (Array.isArray(manifest) ? null : manifest.expectHead);
  if (expectHead && pr.checkExpectedHead('', expectHead).reason === 'malformed') {
    die(`expect-head "${expectHead}" is not a commit sha (expected 7-40 hex characters). Nothing was posted.`);
  }
  const base = path.dirname(path.resolve(manifestPath));

  // ── phase 1: validate everything, post nothing ────────────────────────────
  const problems = [];
  const prepared = [];
  for (const [i, item] of items.entries()) {
    const label = `#${i + 1}`;
    try {
      if (!item || typeof item !== 'object') throw new Error('item is not an object');
      const threadId = Number(item.thread);
      if (!Number.isInteger(threadId) || threadId <= 0) throw new Error(`"thread" must be a thread id, got ${JSON.stringify(item.thread)}`);
      const parentCommentId = item.comment == null ? 1 : Number(item.comment);
      if (!Number.isInteger(parentCommentId) || parentCommentId <= 0) {
        throw new Error(`"comment" must be a comment id, got ${JSON.stringify(item.comment)}`);
      }
      const status = item.status == null ? null : pr.parseThreadStatus(item.status);
      if (!item.bodyFile) throw new Error('missing "bodyFile"');
      const bodyPath = path.isAbsolute(item.bodyFile) ? item.bodyFile : path.join(base, item.bodyFile);
      const content = fs.readFileSync(bodyPath, 'utf8');
      if (!content.trim()) throw new Error(`body file "${item.bodyFile}" is empty`);
      const localImages = pr.findLocalImageRefs(content, { baseDir: path.dirname(bodyPath) });
      if (localImages.length) {
        throw new Error(`body points at local image(s) (${localImages.map((r) => r.ref).join(', ')}), which a batch `
          + 'does not upload; post that reply alone with `pr reply --attach-images`');
      }
      prepared.push({ label, threadId, parentCommentId, status, content });
    } catch (e) {
      problems.push({ label, thread: item && item.thread, message: e.message });
    }
  }

  const p = needPrUrlOrId(rawUrl, config, flags);
  let head = null;
  if (expectHead) {
    head = pr.latestHeadCommit(await pr.getIterations({ config, ...p }));
    const v = pr.checkExpectedHead(head, expectHead);
    if (!v.ok) {
      die(`PR #${p.prId} head has MOVED since the replies were written.\n`
        + `  expected: ${v.expected}\n  current:  ${v.actual || '(unknown)'}\n`
        + `Nothing was posted — all ${items.length} reply(ies) were held back. Read the new commits, `
        + 'check the replies still hold, then re-run against the new head.');
    }
  }
  console.error(`Validating ${items.length} reply(ies) against PR #${p.prId}${head ? ` at head ${String(head).slice(0, 10)}` : ''}…`);

  const threads = await pr.getComments({ config, ...p });
  for (const r of prepared) {
    const found = pr.findPrThread(threads, r.threadId);
    if (!found.ok) {
      problems.push({ label: r.label, thread: r.threadId, message: found.reason === 'deleted'
        ? 'the thread is deleted'
        : `thread ${r.threadId} is not on PR #${p.prId} (Azure would post it on the PR that owns it)` });
      continue;
    }
    if (!pr.findThreadComment(found.thread, r.parentCommentId)) {
      problems.push({ label: r.label, thread: r.threadId, message: `comment ${r.parentCommentId} is not in thread ${r.threadId} (or it was deleted)` });
      continue;
    }
    r.where = threadWhere(found.thread);
    r.currentStatus = found.thread.status == null ? null : found.thread.status;
  }

  if (problems.length) {
    problems.sort((a, b) => Number(a.label.slice(1)) - Number(b.label.slice(1)));
    die(`${problems.length} of ${items.length} reply(ies) failed validation:\n`
      + problems.map((x) => `  ${x.label} thread ${x.thread ?? '?'} — ${x.message}`).join('\n')
      + '\nNothing was posted. Fix the manifest and re-run.');
  }
  console.error(`  ✓ all ${prepared.length} reply(ies) valid.`);

  const statusNote = (r) => {
    if (!r.status) return '';
    return pr.sameThreadStatus(r.currentStatus, r.status)
      ? `, status already ${r.status}`
      : `, then status ${r.currentStatus == null ? '(none)' : r.currentStatus} → ${r.status}`;
  };
  // Several replies and status changes other people are notified of: like `pr vote`, the
  // batch writes only with --yes. --dry-run is kept as a name for the same preview.
  if (!writeConfirmed(flags)) {
    console.log(`DRY RUN — ${prepared.length} reply(ies) would be posted to PR #${p.prId}:`);
    for (const r of prepared) {
      console.log(`  ${r.label} thread ${r.threadId} (${r.where}) to comment ${r.parentCommentId}  (${r.content.length} chars)${statusNote(r)}`);
    }
    console.log(`\nNothing was posted.${flags['dry-run'] ? '' : ' Re-run with --yes to post.'}`);
    return;
  }

  // ── phase 2: post ─────────────────────────────────────────────────────────
  const done = [];
  for (const r of prepared) {
    let step = 'reply';
    try {
      const res = await pr.replyToThread({ config, ...p, threadId: r.threadId, content: r.content, parentCommentId: r.parentCommentId });
      const entry = { label: r.label, threadId: r.threadId, commentId: res && res.id, status: null };
      done.push(entry);
      console.log(`  ${r.label} replied in thread ${r.threadId} — comment ${entry.commentId}`);
      if (r.status && !pr.sameThreadStatus(r.currentStatus, r.status)) {
        step = 'status';
        await setThreadStatusChecked({ config, p, threadId: r.threadId, status: r.status });
        entry.status = r.status;
        console.log(`  ${r.label} thread ${r.threadId}: ${r.currentStatus == null ? '(none)' : r.currentStatus} → ${r.status}`);
      }
    } catch (e) {
      // Validation passed, so this is a transport/permission problem. Say exactly what
      // landed: re-running the whole batch would post those replies a second time.
      console.error(`\n  ${r.label} FAILED ${step === 'reply'
        ? 'posting the reply'
        : `setting status ${r.status} (its reply WAS posted)`}: ${e.message}`);
      console.error('  Already posted (do NOT re-run the whole batch — you would duplicate these):');
      done.forEach((x) => console.error(`    ${x.label} thread ${x.threadId} comment ${x.commentId}${x.status ? ` (status ${x.status})` : ''}`));
      process.exitCode = 1;
      return;
    }
  }
  console.log(`\n${done.length} reply(ies) posted to PR #${p.prId}.`);
}

// `pr close-thread` is `pr thread-status <pr> <thread> closed`: the same preview unless
// --yes, the same check that the thread is on this PR, the same read-back after the write.
async function cmdPrCloseThread(rawUrl, threadIdStr, config, flags = {}) {
  return cmdPrThreadStatus(rawUrl, threadIdStr, 'closed', flags, config, {
    usage: 'Usage: pr close-thread <pr-url|id> <threadId> [--yes]', verb: 'closed',
  });
}

// ── PR attachments ─────────────────────────────────────────────────────────

// Read the PR (for its project/repo GUIDs, title and status) and its attachments.
// The PR lookup comes first so a wrong project fails here, before any byte is read.
async function lookupPrForAttach(config, p, fileName) {
  let data;
  try {
    data = await pr.getPullRequest({ config, ...p });
  } catch (err) {
    die(pr.explainPrAttachmentError(err, { fileName, project: p.project, repo: p.repo, prId: p.prId }) || err.message);
  }
  const projectId = data.repository && data.repository.project && data.repository.project.id;
  const repoId = data.repository && data.repository.id;
  if (!projectId || !repoId) die(`Could not read the repository and project ids of PR !${p.prId}. Nothing was uploaded.`);
  const existing = await pr.listPrAttachments({ config, ...p });
  return {
    data,
    projectId,
    repoId,
    existing,
    project: data.repository.project.name || p.project,
    repo: data.repository.name || p.repo,
  };
}

// The point is only that a reader sees it before the upload; the tool cannot read an image.
const PR_ATTACHMENT_PRIVACY_NOTE = 'A PR attachment is visible to everyone who reads the repo and stays after the PR '
  + 'is completed. Check that the file shows no customer personal data (LGPD).';

async function cmdPrAttachments(rawUrl, config, flags) {
  const p = needPrUrlOrId(rawUrl, config, flags);
  let attachments;
  try {
    attachments = await pr.listPrAttachments({ config, ...p });
  } catch (err) {
    die(pr.explainPrAttachmentError(err, { project: p.project, repo: p.repo, prId: p.prId }) || err.message);
  }
  if (flags.json) {
    console.log(JSON.stringify(attachments.map(fmt.prAttachmentSummary), null, 2));
    return;
  }
  fmt.printPrAttachments(attachments);
}

// Attach a local file to a PR. Previews unless --yes. The url printed is the GUID form
// Azure returns: unlike a work item, that is the form a PR comment renders, so it is
// handed back as is.
async function cmdPrAttach(rawUrl, filePath, flags, config) {
  const p = needPrUrlOrId(rawUrl, config, flags);
  if (!filePath || filePath === true) {
    die('Usage: pr attach <pr-url|id> <file> [--name <n>] [--yes] [--json]');
  }
  if (!fs.existsSync(filePath)) die(`File not found: ${filePath}`);
  const stat = fs.statSync(filePath);
  if (stat.isDirectory()) die(`"${filePath}" is a directory. Attach a single file, or zip it first.`);

  // An explicit --name is taken as typed, and refused if it would break a link; the
  // file's own name is cleaned up quietly, because nobody chose it for a url.
  const explicit = flags.name && flags.name !== true;
  const fileName = explicit ? flags.name : pr.sanitizeAttachmentName(path.basename(filePath));
  if (!fileName) die(`"${path.basename(filePath)}" leaves no usable attachment name. Pass --name "<name.ext>".`);
  // Name, type and size first: they need no network, so a bad one fails before the PR is read.
  const intrinsic = pr.checkPrAttachment({ fileName, size: stat.size });
  if (!intrinsic.ok) die(intrinsic.message);

  const target = await lookupPrForAttach(config, p, fileName);
  const taken = target.existing.some((a) => String(a.displayName || '').toLowerCase() === String(fileName).toLowerCase());
  // The hash is only needed to compare against a file of the same name.
  const buffer = (writeConfirmed(flags) || taken) ? fs.readFileSync(filePath) : null;
  const sha1 = buffer ? pr.sha1Hex(buffer) : undefined;
  const check = pr.checkPrAttachment({ fileName, size: stat.size, sha1, existing: target.existing });
  if (!check.ok) die(check.message);

  const status = target.data.status;
  if (!writeConfirmed(flags)) {
    console.log('DRY RUN — nothing uploaded. Re-run with --yes to attach.\n');
    console.log(JSON.stringify({
      pullRequest: p.prId,
      title: target.data.title,
      status,
      project: target.project,
      repo: target.repo,
      file: filePath,
      attachAs: fileName,
      bytes: stat.size,
      action: check.action === 'reuse' ? 'reuse-existing (same name and content: nothing to upload)' : 'upload',
      existingAttachments: target.existing.map((a) => a.displayName),
      note: PR_ATTACHMENT_PRIVACY_NOTE,
    }, null, 2));
    if (status && status !== 'active') console.error(`note: PR !${p.prId} is ${status}.`);
    return;
  }

  if (status && status !== 'active') console.error(`note: PR !${p.prId} is ${status}.`);
  let result;
  try {
    result = await pr.attachToPullRequest({
      config, org: p.org, project: p.project, repo: p.repo, prId: p.prId,
      projectId: target.projectId, repoId: target.repoId, fileName, buffer, existing: target.existing,
    });
  } catch (err) {
    die(pr.explainPrAttachmentError(err, { fileName, project: p.project, repo: p.repo, prId: p.prId }) || err.message);
  }

  const a = result.attachment;
  const markdown = pr.attachmentMarkdown({ url: a.url, alt: a.displayName || fileName });
  if (flags.json) {
    console.log(JSON.stringify({
      id: a.id, name: a.displayName || fileName, url: a.url, markdown, bytes: stat.size,
      contentHash: a.contentHash || result.sha1, reused: result.reused, recovered: result.recovered,
    }, null, 2));
    return;
  }
  if (result.reused) {
    console.log(`"${fileName}" is already on PR !${p.prId} with the same content — nothing uploaded.`);
  } else {
    console.log(`Attached "${a.displayName || fileName}" to PR !${p.prId} — ${stat.size} bytes.`);
    if (result.recovered) console.error('note: the upload reported an error, but the file is on the PR (same name and hash).');
  }
  console.log(a.url);
  console.log(`\nMarkdown:\n${markdown}`);
}

// What can be checked on this machine about the images a body points at: kind, name, that
// each file exists and its size. Dies with `nothing` appended on the first problem.
function checkLocalImages(refs, nothing) {
  let uploads;
  try {
    uploads = pr.planImageUploads(refs);
  } catch (err) {
    die(`${err.message}\n${nothing}`);
  }
  for (const u of uploads) {
    let st;
    try { st = fs.statSync(u.file); } catch { die(`Image "${u.refs[0]}" not found (resolved to ${u.file}). ${nothing}`); }
    if (st.isDirectory()) die(`Image "${u.refs[0]}" is a directory. ${nothing}`);
    u.bytes = st.size;
  }
  return uploads;
}

// Local images in a PR markdown body (`![alt](./shot.png)`). Azure cannot reach a file
// on this machine, so without this the post would show a broken image and say nothing.
// Refused unless --attach-images; with it, every file is checked (name, size, hash
// against what the PR already holds) BEFORE any upload, and the caller gets:
//   preview  — the body with the urls the uploads will get (real length)
//   commit() — uploads (reusing identical files) and returns the final body
// Returns null when the body has no local image.
async function planPrBodyImages({ content, bodyFile, flags, config, p }) {
  const baseDir = (bodyFile && bodyFile !== true) ? path.dirname(path.resolve(bodyFile)) : process.cwd();
  const refs = pr.findLocalImageRefs(content, { baseDir });
  if (!refs.length) return null;
  if (!flags['attach-images']) {
    die(`The body points at ${refs.length} local image(s):\n${refs.map((r) => `  ${r.ref}`).join('\n')}\n`
      + 'Azure cannot reach a file on this machine, so the post would show a broken image. Nothing was posted.\n'
      + 'Re-run with --attach-images to upload them to the PR and link them, or replace them with urls.');
  }
  const uploads = checkLocalImages(refs, 'Nothing was posted.');

  const target = await lookupPrForAttach(config, p, uploads[0].name);
  const base = `${config.baseUrl}/${p.org || config.org}`;
  for (const u of uploads) {
    u.buffer = fs.readFileSync(u.file);
    const check = pr.checkPrAttachment({ fileName: u.name, size: u.bytes, sha1: pr.sha1Hex(u.buffer), existing: target.existing });
    if (!check.ok) die(`${check.message}\nNothing was posted.`);
    u.action = check.action;
    u.url = check.action === 'reuse'
      ? check.attachment.url
      : pr.predictedAttachmentUrl({ base, projectId: target.projectId, repoId: target.repoId, prId: p.prId, fileName: u.name });
  }

  const byFile = new Map(uploads.map((u) => [u.file, u]));
  const render = () => pr.rewriteImageRefs(content, refs, (r) => byFile.get(path.resolve(r.file)).url);
  return {
    uploads,
    status: target.data.status,
    preview: render(),
    async commit() {
      for (const u of uploads) {
        if (u.action === 'reuse') continue;
        let result;
        try {
          result = await pr.attachToPullRequest({
            config, org: p.org, project: p.project, repo: p.repo, prId: p.prId,
            projectId: target.projectId, repoId: target.repoId, fileName: u.name, buffer: u.buffer, existing: target.existing,
          });
        } catch (err) {
          const done = uploads.filter((x) => x.done).map((x) => x.name);
          die(`${pr.explainPrAttachmentError(err, { fileName: u.name, project: p.project, repo: p.repo, prId: p.prId }) || err.message}\n`
            + 'Nothing was posted.'
            + (done.length ? ` Already attached: ${done.join(', ')}; re-running reuses them.` : ''));
        }
        u.url = result.attachment.url;
        u.done = true;
        console.error(`  attached: ${u.name} (${u.bytes} bytes)${result.recovered ? ' — confirmed after an error' : ''}`);
      }
      return render();
    },
  };
}

function printImagePlan(images) {
  console.log('Images (uploaded only without --dry-run):');
  for (const u of images.uploads) {
    console.log(`  ${u.action === 'reuse' ? 'reuse ' : 'upload'}  ${u.name}  ${u.bytes} bytes  <- ${u.refs[0]}`);
  }
  console.log(`note: ${PR_ATTACHMENT_PRIVACY_NOTE}`);
  if (images.status && images.status !== 'active') console.log(`note: the PR is ${images.status}.`);
}

// Run the post; if it fails after images were uploaded, say they are on the PR and
// that a re-run reuses them, so nobody uploads a second copy under a new name.
async function postAfterImages(images, post) {
  try {
    return await post();
  } catch (err) {
    const done = images ? images.uploads.filter((u) => u.done).map((u) => u.name) : [];
    if (done.length) {
      err.message += `\nThe images are already attached to the PR (${done.join(', ')}). `
        + 'Re-running the same command reuses them instead of uploading again.';
    }
    throw err;
  }
}

async function cmdPrCreate(rawUrl, flags, config) {
  if (!rawUrl) die('Missing repo or pull-request-create URL.');
  const parsed = parseUrl(rawUrl);
  if (!parsed || !parsed.repo) die(`Expected a repo or PR-create URL, got: ${rawUrl}`);
  const { org, project, repo } = parsed;
  const source = (flags.source && flags.source !== true) ? flags.source : parsed.sourceRef;
  const target = (flags.target && flags.target !== true) ? flags.target : parsed.targetRef;
  if (!source) die('Missing source branch. Pass --source <branch> (or use a pullrequestcreate URL).');
  if (!target) die('Missing target branch. Pass --target <branch> (or use a pullrequestcreate URL).');
  if (!flags.title || flags.title === true) die('Missing --title "<text>".');

  let description = (flags.desc && flags.desc !== true) ? unescapeDescription(flags.desc) : '';
  // Accept --desc-file (documented) or --body-file (an alias, so the flag matches every
  // other command) rather than silently ignoring a description passed in a file.
  const descFile = flags['desc-file'] || flags['body-file'];
  if (descFile) {
    try { description = require('fs').readFileSync(descFile, 'utf8'); }
    catch (e) { die(`Could not read description file "${descFile}": ${e.message}`); }
  }

  // A PR attachment needs the PR to exist: with --attach-images every file is checked here,
  // and uploaded after the create (see attachNewPrImages).
  const localImages = pr.findLocalImageRefs(description, {
    baseDir: descFile ? path.dirname(path.resolve(descFile)) : process.cwd(),
  });
  if (localImages.length && !flags['attach-images']) {
    die(`The description points at ${localImages.length} local image(s) (${localImages.map((r) => r.ref).join(', ')}). `
      + 'Azure cannot reach a file on this machine, so the PR would show a broken image. '
      + 'Re-run with --attach-images to create the PR, upload them to it and link them, or replace them with urls. '
      + 'Nothing was created.');
  }
  const images = localImages.length
    ? await planNewPrImages({ content: description, refs: localImages, config, org, project, repo })
    : null;

  // Azure DevOps caps a PR description at 4000 characters (the API answers HTTP 400
  // "A description for a pull request must not be longer than 4000 characters").
  // Validate before the call so the failure is a clear message, not an opaque 400.
  const MAX_PR_DESCRIPTION = 4000;
  const measured = images ? images.preview : description;
  if (measured.length > MAX_PR_DESCRIPTION) {
    die(`PR description has ${measured.length} characters${images ? ' once the image urls are in' : ''}; `
      + `Azure DevOps allows at most ${MAX_PR_DESCRIPTION}. `
      + `Trim it (e.g. keep the summary in the description and move extra detail into a PR comment after creation). `
      + 'Nothing was created.');
  }

  const isDraft = !!flags.draft;
  const ids = (flags['work-items'] && flags['work-items'] !== true)
    ? String(flags['work-items']).split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  const badIds = ids.filter((wid) => !/^\d+$/.test(wid));
  if (badIds.length) die(`--work-items takes numeric ids separated by commas; got ${badIds.join(', ')}. Nothing was created.`);

  // Azure keeps one active PR per source → target and refuses a second one only at the
  // create call. Looking first names the PR that already exists, before any upload, and
  // lets --dry-run say the create would be refused. A failed lookup does not block: the
  // create call is still the final check.
  let existing = null;
  try {
    const found = await pr.findPullRequestsByBranch({ config, org, project, repo, sourceRef: source, targetRef: target, status: 'active' });
    existing = ((found && found.value) || [])[0] || null;
  } catch (e) {
    console.error(`Could not check for an active PR from ${source} to ${target}: ${e.message}`);
  }
  const existingLine = existing
    ? `PR #${existing.pullRequestId}${existing.isDraft ? ' (draft)' : ''} "${existing.title}" is already active from ${source} to ${target}: `
      + `${config.baseUrl}/${org}/${encodeURIComponent(project)}/_git/${encodeURIComponent(repo)}/pullrequest/${existing.pullRequestId}`
    : null;
  const existingFix = existing
    ? `Azure allows one active PR per source and target. Push to ${source} to update PR #${existing.pullRequestId}, `
      + `change its text with pr set-desc ${existing.pullRequestId}, or abandon it first.`
    : null;

  // pr create writes without --yes (callers print it as a ready-to-run line); --dry-run
  // shows what would be created after every check above.
  if (flags['dry-run']) {
    if (existing) {
      console.log(`DRY RUN — the create would be refused. ${existingLine}`);
      console.log(existingFix);
      return;
    }
    console.log(`DRY RUN — nothing was created. Would open in ${project}/${repo}:`);
    console.log(`  ${source} → ${target}${isDraft ? ' (draft)' : ''}`);
    console.log(`  title: ${flags.title}`);
    console.log(`  description: ${measured.length} char(s)${images ? ' with the image urls' : ''}`);
    if (ids.length) console.log(`  link work item(s): ${ids.map((w) => `#${w}`).join(', ')}`);
    if (images) printImagePlan(images);
    return;
  }

  if (existing) die(`${existingLine}\n${existingFix}\nNothing was created.`);

  const created = await pr.createPullRequest({ config, org, project, repo, sourceRef: source, targetRef: target, title: flags.title, description, isDraft });
  const prId = created.pullRequestId;
  const webUrl = `${config.baseUrl}/${org}/${encodeURIComponent(project)}/_git/${encodeURIComponent(repo)}/pullrequest/${prId}`;
  console.log(`PR created: #${prId}${isDraft ? ' (draft)' : ''}`);
  console.log(`URL: ${webUrl}`);

  const projectId = created.repository?.project?.id;
  const repoId = created.repository?.id;
  const failed = [];
  for (const wid of ids) {
    try {
      await wi.linkPullRequest({ config, org, id: parseInt(wid, 10), projectId, repoId, prId });
      console.log(`Linked work item #${wid}.`);
    } catch (e) {
      failed.push(wid);
      console.error(`Could not link work item #${wid}: ${e.message}`);
    }
  }
  let imageError = null;
  if (images) {
    try {
      const final = await attachNewPrImages({ images, config, org, project, repo, prId, projectId, repoId });
      if (final.length > MAX_PR_DESCRIPTION) {
        throw new Error(`with the real urls the description has ${final.length} characters (max ${MAX_PR_DESCRIPTION}); trim it`);
      }
      await pr.updatePullRequest({ config, org, project, repo, prId, description: final });
      console.log(`Attached ${images.uploads.length} image(s) and linked them in the description.`);
    } catch (e) {
      imageError = e.message;
      console.error(`Could not attach the images: ${e.message}`);
    }
  }

  // A link or an image that failed is not a success: the PR exists, so say how to finish instead of exiting 0.
  const unfinished = [];
  if (failed.length) {
    unfinished.push(`${failed.length} work item link(s) failed. Link them with `
      + `${failed.map((w) => `\`wi link-pr ${w} ${prId} --yes\``).join(', ')}`);
  }
  if (imageError) {
    unfinished.push('the images are not in the description. Finish with '
      + `\`pr set-desc ${prId} --body-file ${descFile || '<file with the description>'} --attach-images\` `
      + '(files already uploaded are reused)');
  }
  if (unfinished.length) die(`PR #${prId} was created, but ${unfinished.join('; and ')}.`);
}

// The local checks of `pr create --attach-images`, before the PR exists: every file is read
// and passes the intrinsic checks (kind, name, size). The urls in the preview use the repo's
// real ids and the largest PR id, so the length check never comes out short.
async function planNewPrImages({ content, refs, config, org, project, repo }) {
  const uploads = checkLocalImages(refs, 'Nothing was created.');
  for (const u of uploads) {
    u.buffer = fs.readFileSync(u.file);
    const check = pr.checkPrAttachment({ fileName: u.name, size: u.bytes, sha1: pr.sha1Hex(u.buffer), existing: [] });
    if (!check.ok) die(`${check.message}\nNothing was created.`);
    u.action = 'upload';
  }
  let r;
  try {
    r = await repoLib.getRepo({ config, org, project, repo });
  } catch (e) {
    die(`Could not read repository "${repo}" in project "${project}": ${e.message}\nNothing was created.`);
  }
  const projectId = r && r.project && r.project.id;
  if (!r || !r.id || !projectId) die(`Could not read the ids of repository "${repo}". Nothing was created.`);
  const base = `${config.baseUrl}/${org || config.org}`;
  for (const u of uploads) {
    u.url = pr.predictedAttachmentUrl({ base, projectId, repoId: r.id, prId: 2147483647, fileName: u.name });
  }
  const byFile = new Map(uploads.map((u) => [u.file, u]));
  const render = () => pr.rewriteImageRefs(content, refs, (ref) => byFile.get(path.resolve(ref.file)).url);
  return { uploads, preview: render(), render };
}

// Uploads the planned images to the PR just created and returns the description with their urls.
async function attachNewPrImages({ images, config, org, project, repo, prId, projectId, repoId }) {
  if (!projectId || !repoId) throw new Error('the create response has no repository and project ids');
  for (const u of images.uploads) {
    const result = await pr.attachToPullRequest({
      config, org, project, repo, prId, projectId, repoId, fileName: u.name, buffer: u.buffer, existing: [],
    });
    u.url = result.attachment.url;
    console.error(`  attached: ${u.name} (${u.bytes} bytes)${result.recovered ? ' — confirmed after an error' : ''}`);
  }
  return images.render();
}

// ── Work item commands ─────────────────────────────────────────────────────

async function cmdWiGet(raw, config, flags) {
  const p = needWorkItemUrlOrId(raw, config, flags);
  const data = await wi.getWorkItem({ config, ...p });
  if (flags && flags.json) { console.log(JSON.stringify(data, null, 2)); return; }
  fmt.printWorkItem(data);
}

// Escape a single quote for WIQL (WIQL doubles the quote: O'Brien -> O''Brien).
function wiqlEscape(s) {
  return String(s).replace(/'/g, "''");
}

// `wi search [<term>] --project <p>` — the positional is the title search term,
// the project comes from --project / AZURE_PROJECT / the configured default.
async function cmdWiSearch(term, flags, config) {
  const usage = 'Usage: wi search [<title-term>] --project <p> [--type <t>] [--state <s>] [--wiql "<query>"] [--fields a,b,c] [--json]';

  const project = (flags.project && flags.project !== true)
    ? flags.project
    : (config.project || null);
  if (!project) die(
    `${usage}\n\nNo project. Pass --project "<project>", set AZURE_PROJECT, ` +
    'or run: azure-connector config --project "<project>"'
  );

  // --title-contains stays as an explicit alias for the positional term.
  const titleFlag = (flags['title-contains'] && flags['title-contains'] !== true)
    ? flags['title-contains'] : null;
  const positional = (term && term !== true) ? String(term) : null;
  if (positional && titleFlag && positional !== titleFlag) {
    die(`${usage}\n\nGot both a positional term ("${positional}") and --title-contains ("${titleFlag}"). Pass one.`);
  }
  const title = positional || titleFlag;

  let wiql = (flags.wiql && flags.wiql !== true) ? flags.wiql : null;
  if (!wiql) {
    const conds = [`[System.TeamProject] = '${wiqlEscape(project)}'`];
    if (flags.type && flags.type !== true) conds.push(`[System.WorkItemType] = '${wiqlEscape(flags.type)}'`);
    if (flags.state && flags.state !== true) conds.push(`[System.State] = '${wiqlEscape(flags.state)}'`);
    if (title) conds.push(`[System.Title] CONTAINS '${wiqlEscape(title)}'`);
    wiql = `SELECT [System.Id] FROM WorkItems WHERE ${conds.join(' AND ')} ORDER BY [System.Title] ASC`;
  }

  const fields = (flags.fields && flags.fields !== true)
    ? flags.fields.split(',').map((s) => s.trim()).filter(Boolean)
    : null;

  const items = await wi.searchWorkItems({ config, org: config.org, project, wiql, fields });

  if (flags.json) {
    console.log(JSON.stringify(items.map((w) => ({ id: w.id, ...w.fields })), null, 2));
    return;
  }
  console.log(`${items.length} work item(s) in "${project}":`);
  for (const w of items) {
    const f = w.fields || {};
    console.log(`  ${w.id}  [${f['System.State'] || ''}]  ${f['System.Title'] || ''}`);
  }
}

async function cmdWiFields(rawUrl, flags, config) {
  const p = await withWorkItemProject(needWorkItemUrlOrId(rawUrl, config, flags), config, flags);
  const data = await wi.getWorkItem({ config, ...p });
  const f = data.fields || {};
  const filter = (flags.filter && flags.filter !== true) ? String(flags.filter).toLowerCase() : null;
  const keys = Object.keys(f).sort();
  for (const k of keys) {
    if (filter && !k.toLowerCase().includes(filter)) continue;
    let v = f[k];
    if (v && typeof v === 'object') v = v.displayName || JSON.stringify(v);
    v = String(v).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (!flags.all && v.length > 120) v = v.slice(0, 120) + '…';
    console.log(`${k}  =  ${v}`);
  }
  if (filter) return;
  console.log(`\n(${keys.length} fields. Empty fields are NOT returned by the API — use \`wi layout\` to discover all custom field names.)`);
}

async function cmdWiField(rawUrl, field, config, flags) {
  if (!field) die('Missing field reference name. e.g. "Custom.RootCause", "Microsoft.VSTS.TCM.ReproSteps". Run `wi layout <wi-url|id>` to list them.');
  const p = await withWorkItemProject(needWorkItemUrlOrId(rawUrl, config, flags), config, flags);
  const data = await wi.getWorkItem({ config, ...p });
  const v = (data.fields || {})[field];
  if (v === undefined) { console.error(`(field "${field}" is empty or does not exist on this work item)`); return; }
  console.log(typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v));
}

async function cmdWiSetField(rawUrl, field, value, flags, config) {
  if (!field) die('Missing field reference name. Usage: wi set-field <wi-url|id> <fieldRef> ["<value>"] [--body-file <path>]');
  let content = (value && value !== true) ? value : '';
  if (flags['body-file']) {
    try { content = require('fs').readFileSync(flags['body-file'], 'utf8'); }
    catch (e) { die(`Could not read --body-file "${flags['body-file']}": ${e.message}`); }
  }
  if (content === '' && !flags['allow-empty']) die('Missing value. Provide it inline or via --body-file <path> (use --allow-empty to clear a field).');
  // Author in Markdown, store HTML. The form renders HTML only; markdown written into
  // it is kept literally, with asterisks and pipe rows visible on the board. The
  // 'field' profile drops inline styles and turns tables into lists, which is what
  // survives the form's sanitizer.
  if (flags['from-markdown']) {
    checkFromMarkdownBody(content, flags['body-file'] ? `--body-file "${flags['body-file']}"` : 'The value');
    content = wi.markdownToFieldHtml(content);
  }
  const p = await withWorkItemProject(needWorkItemUrlOrId(rawUrl, config, flags), config, flags);

  // The field must be one the item's form shows. Azure accepts a write to a field the
  // form hides (or does not carry) without any error, and the text is then invisible on
  // the item. Checked before images are planned, so a refusal uploads nothing, and the
  // dry-run previews only a write that would be seen. Clearing a field is never refused.
  const placement = content === '' ? null : await checkFormPlacement({ config, p, field, flags });

  // Local images: checked before anything is written; from here on `content` carries
  // the urls the uploads will get, so --verify, the render guard and the dry-run all
  // judge the body that will actually be stored.
  const images = await planFieldImages({ content, bodyFile: flags['body-file'], flags, config, p });
  if (images) content = images.preview;

  await checkFieldContent({ config, p, field, content, flags });

  if (flags['dry-run']) {
    console.log(`DRY RUN — nothing written to #${p.id}.`);
    console.log(`Would set "${field}" to ${content.length} char(s).`);
    if (images) {
      for (const u of images.uploads) {
        console.log(`  image ${u.action === 'reuse' ? 'reuses attachment' : 'would be attached as'} "${u.name}" (${u.bytes} bytes)`);
      }
    }
    return;
  }
  if (images) content = await images.commit();
  let res;
  try {
    res = await wi.setField({ config, ...p, field, value: content, force: flags.force });
  } catch (err) {
    if (images && images.uploads.some((u) => u.done)) {
      err.message += `\nThe images were already attached to #${p.id}; re-running reuses them.`;
    }
    throw err;
  }
  console.log(`Work item ${p.id} field "${field}" updated (rev ${res.rev}).`);
  reportFieldPlacement(placement, p);
}

function reportFieldPlacement(placement, p) {
  if (placement && placement.status === 'visible') {
    const c = placement.control;
    console.log(`  shown on the form: ${c.page === '(header)' ? 'header' : `"${c.page}"${c.group ? ` › "${c.group}"` : ''}`}${c.label ? ` (label "${c.label}")` : ''}`);
  }
  if (p.org && p.project) console.log(`  ${links.azureUrl({ org: p.org, project: p.project, kind: 'wi', id: p.id })}`);
}

/**
 * The content checks every write into a field runs (`wi set-field`, `wi comment --field`),
 * in this order, each one refusing with exit 1 before anything is written:
 * --verify / --against, the configured generated blocks, personal-data-shaped text, and
 * the render guard. --force overrides each of them.
 */
async function checkFieldContent({ config, p, field, content, flags }) {
  // --verify: refuse a rewrite that silently drops a fact, or that carries markup
  // the work-item form will not render. Compared against the live value by default,
  // or an offline baseline with --against (for a report or wiki page).
  // The live value: baseline for --verify and for the generated-block check.
  const liveValue = ((await wi.getWorkItem({ config, ...p })).fields || {})[field] || '';

  if (flags.verify || flags.against) {
    let baseline = liveValue;
    const fromFile = Boolean(flags.against && flags.against !== true);
    if (fromFile) {
      try { baseline = fs.readFileSync(flags.against, 'utf8'); }
      catch (e) { die(`Could not read --against "${flags.against}": ${e.message}`); }
    }
    const verdict = verify.verifyFieldWrite({ before: baseline, after: content, baselineFromHistory: fromFile });
    reportVerifyVerdict(verdict, field, flags);
    if (!verdict.ok && !flags.force) {
      die('Nothing was written. Fix the draft, or re-run with --force if you have decided the change is right.');
    }
  }

  // Always on: a broken generated block (markers from the config; another tool
  // reads the block back) and text shaped like personal data (a field is a
  // document). Only kinds and counts are printed, never the matched text.
  const blockProblems = verify.findGeneratedBlockProblems(liveValue, content, loadGeneratedBlocks());
  const personal = verify.findPersonalData(content);
  if (blockProblems.length || personal.length) {
    console.error(`content check "${field}":`);
    for (const b of blockProblems) console.error(`  ✗ ${b.name} — ${b.fix}`);
    for (const h of personal) {
      console.error(`  ✗ ${h.count} × ${h.name} — real personal data does not go into a field; describe by criterion or count, or use test data.`);
    }
    if (!flags.force) {
      die('Nothing was written. Fix the draft, or re-run with --force once you have checked it is test data / the block change is intended.');
    }
  }

  // Run the render guard before the dry-run print too, so a preview that says "would
  // set" is a preview of a write that would actually succeed.
  wi.assertRenderableFieldValue(field, content, { force: flags.force });
}

/**
 * Is `field` shown on the form of the item `p` (its own project and type)? Returns the
 * verdict for a visible field, or for an absent one that is not long text (a backlog
 * number, a date: written, with a note). Dies for a hidden field, or an absent long-text
 * one, naming the long-form fields the form does show. --allow-hidden skips the check.
 */
async function checkFormPlacement({ config, p, field, flags }) {
  if (flags['allow-hidden']) return null;
  let item;
  let form;
  try {
    item = await wi.getWorkItem({ config, ...p });
    const type = (item.fields || {})['System.WorkItemType'] || 'Bug';
    form = { type, ...(await wi.getFormLayout({ config, org: p.org, project: p.project, type })) };
  } catch (e) {
    die(`Could not read the form of #${p.id} to check that "${field}" is shown on it (${e.message}).\n`
      + 'Nothing was written. Re-run with --allow-hidden to write without this check.');
  }
  const verdict = wi.checkFieldOnForm({ field, controls: form.controls, values: item.fields || {} });
  if (verdict.status === 'visible') return verdict;
  const formName = `the "${form.type}" form of project "${p.project}"${form.processName ? ` (process "${form.processName}")` : ''}`;
  if (verdict.status === 'absent') {
    let def = null;
    try { def = await wi.getOrgFieldDefinition({ config, org: p.org, field }); } catch { /* unknown type: treat as long text */ }
    if (def && def.type && !wi.isLongFormFieldType(def.type)) {
      console.error(`note: "${field}" has no control on ${formName}; written anyway (a ${def.type} value, not text for a reader).`);
      return verdict;
    }
  }
  const why = verdict.status === 'hidden'
    ? `is on ${formName} but HIDDEN there (label "${verdict.control.label}")`
    : `has no control on ${formName}`;
  const alt = verdict.alternatives.length
    ? `Long-form fields this form shows:\n${verdict.alternatives.map((a) => `  "${a.label}"  ->  ${a.referenceName}  (${a.state})`).join('\n')}\n`
    : '';
  die(`Refusing to write "${field}": it ${why}. Azure would accept the write and nobody would see it on the item.\n`
    + alt
    + 'Nothing was written. Pick a field the form shows, or re-run with --allow-hidden if writing there is intended.');
}

// Local images in a field body (`<img src="./shot.png">`, or `![alt](./shot.png)` with
// --from-markdown). Azure cannot reach a file on this machine, so without this the
// field would show a broken picture and say nothing. Refused unless --attach-images —
// the same contract as `pr comment --attach-images`. With it, every file is checked
// (type, name, size, and the bytes of a same-name attachment) BEFORE any upload, and
// the caller gets:
//   preview  — the body with the urls the uploads will get (real length)
//   commit() — uploads and links the new files, and returns the final body
// Returns null when the body has no local image.
async function planFieldImages({ content, bodyFile, flags, config, p, surface = 'field' }) {
  const baseDir = (bodyFile && bodyFile !== true) ? path.dirname(path.resolve(bodyFile)) : process.cwd();
  const refs = wi.findLocalFieldImages(content, { baseDir });
  if (!refs.length) return null;
  if (!flags['attach-images']) {
    die(`The body points at ${refs.length} local image(s):\n${refs.map((r) => `  ${r.ref}`).join('\n')}\n`
      + `Azure cannot reach a file on this machine, so the ${surface} would show a broken picture. Nothing was written.\n`
      + 'Re-run with --attach-images to attach them to the work item and reference them by url.');
  }
  let uploads;
  try {
    uploads = pr.planImageUploads(refs);
  } catch (err) {
    die(`${err.message}\nNothing was written.`);
  }
  for (const u of uploads) {
    let st;
    try { st = fs.statSync(u.file); } catch { die(`Image "${u.refs[0]}" not found (resolved to ${u.file}). Nothing was written.`); }
    if (st.isDirectory()) die(`Image "${u.refs[0]}" is a directory. Nothing was written.`);
    u.bytes = st.size;
    u.buffer = fs.readFileSync(u.file);
  }

  // The blob is uploaded under the item's project (its Area path root), and the url
  // put in the field names that project — the same reasoning as `wi attach`.
  const item = await wi.getWorkItem({ config, ...p });
  const project = links.projectFromAreaPath((item.fields || {})['System.AreaPath']) || p.project;
  const org = p.org || config.org;
  const existing = wi.listAttachmentsFromRelations(item.relations || []);
  const embed = (url, name) => wi.attachmentEmbedUrl({
    url, org, project, baseUrl: config.baseUrl && org ? `${config.baseUrl}/${org}` : null, fileName: name,
  });
  const newCount = { n: 0 };

  for (const u of uploads) {
    const basic = wi.checkAttachment({ fileName: u.name, size: u.bytes, existingNames: [], allowDuplicate: true });
    if (!basic.ok) die(`${basic.message}\nNothing was written.`);
    const verdict = wi.classifyFieldImage({ name: u.name, size: u.bytes, existing });
    if (verdict.action === 'conflict') die(`${verdict.message}\nNothing was written.`);
    if (verdict.action === 'compare') {
      let match = null;
      for (const c of verdict.candidates) {
        const got = await wi.downloadAttachment({ config, url: c.url });
        if (Buffer.isBuffer(got.buffer) && got.buffer.equals(u.buffer)) { match = c; break; }
      }
      if (!match) {
        die(`The work item already has an attachment named "${u.name}" with different content. `
          + 'Rename the file, or remove the old one with `wi detach`.\nNothing was written.');
      }
      u.action = 'reuse';
      u.url = embed(match.url, u.name);
      continue;
    }
    u.action = 'upload';
    newCount.n += 1;
    // Placeholder of the real shape: the blob id is only known after the upload.
    u.url = embed(`${config.baseUrl}/${org}/_apis/wit/attachments/00000000-0000-0000-0000-000000000000`, u.name);
  }
  if (existing.length + newCount.n > wi.ATTACHMENTS_PER_ITEM) {
    die(`#${p.id} has ${existing.length} attachments and this would add ${newCount.n}; Azure allows `
      + `${wi.ATTACHMENTS_PER_ITEM}. Remove some with \`wi detach\` first.\nNothing was written.`);
  }

  const byFile = new Map(uploads.map((u) => [u.file, u]));
  const render = () => wi.rewriteFieldImageSources(content, refs, (r) => byFile.get(path.resolve(r.file)).url);
  return {
    uploads,
    preview: render(),
    async commit() {
      for (const u of uploads) {
        if (u.action !== 'upload') continue;
        let result;
        try {
          result = await wi.attachFile({ config, org: p.org, project, id: p.id, fileName: u.name, buffer: u.buffer });
        } catch (err) {
          const done = uploads.filter((x) => x.done).map((x) => x.name);
          die(`${err.message}\nThe ${surface} was NOT written.`
            + (done.length ? ` Already attached: ${done.join(', ')}; re-running reuses them.` : ''));
        }
        u.url = embed(result.url, u.name);
        u.done = true;
        console.error(`  attached: ${u.name} (${u.bytes} bytes)`);
      }
      return render();
    },
  };
}

function reportVerifyVerdict(verdict, field, flags) {
  const { lost, forbidden, truncatedBaseline, counts } = verdict;
  console.error(`verify "${field}": ${counts.beforeChars} -> ${counts.afterChars} chars`);
  if (truncatedBaseline) {
    console.error(`  ⚠  The --against baseline is exactly ${verify.HISTORY_TEXT_LIMIT} characters — the length Azure's revision history cuts long values to.`);
    console.error('     It is almost certainly incomplete, so a comparison against it would invent losses.');
    console.error('     Fact-loss checking was SKIPPED. Compare against the live value (drop --against) or a full copy.');
  }
  for (const [kind, items] of Object.entries(lost)) {
    console.error(`  ✗ ${kind} present now and missing from the draft: ${items.join(', ')}`);
  }
  for (const f of forbidden) {
    console.error(`  ✗ ${f.name} — ${f.fix}`);
  }
  if (verdict.ok) console.error('  ✓ no facts lost, no forbidden markup.');
}

async function cmdWiLayout(rawUrl, flags, config) {
  // The form belongs to the item's project (its Area path root): the saved default can
  // be another project, with another process that shows or hides the same field.
  const p = await withWorkItemProject(needWorkItemUrlOrId(rawUrl, config, flags), config, flags);
  const type = (flags.type && flags.type !== true) ? flags.type
    : (await wi.getWorkItem({ config, ...p })).fields?.['System.WorkItemType'] || 'Bug';
  const { witRefName, processName, controls } = await wi.getFormLayout({ config, org: p.org, project: p.project, type });
  console.log(`Form layout for "${type}" (${witRefName}) — project "${p.project}"${processName ? `, process "${processName}"` : ''} — label -> field reference name:\n`);
  for (const c of controls) {
    const where = c.page && c.page !== '(header)' ? `   [${c.page}${c.group ? ` › ${c.group}` : ''}]` : '';
    console.log(`  "${c.label}"  ->  ${c.referenceName}${where}${c.visible ? '' : '   HIDDEN on the form: a write succeeds and nobody sees it'}`);
  }
  if (p.org && p.project && p.id != null) console.log(`\n${links.azureUrl({ org: p.org, project: p.project, kind: 'wi', id: p.id })}`);
}

// A work item's project is the root of its Area path, not whatever project the config
// happens to default to. Posting a comment through the wrong project's endpoint still
// stores it (Azure resolves the item by id, which is org-unique), but every attachment
// url inside the body is then looked up in that wrong project, and the call dies with
// "Sequence contains no elements" — after the comment is already on the item. Seen in
// practice: item in one project, saved default another, image reference unresolvable, two duplicate
// comments left behind. The same mismatch also makes the long-form-field gate read the
// wrong project's Bug definition. An explicit --project still wins.
async function withWorkItemProject(p, config, flags) {
  if (flags && flags.project && flags.project !== true) return p;
  let fromArea = null;
  try {
    const item = await wi.getWorkItem({ config, ...p });
    fromArea = links.projectFromAreaPath((item.fields || {})['System.AreaPath']);
  } catch { /* unreachable item is the caller's problem, not this helper's */ }
  if (!fromArea || fromArea === p.project) return p;
  console.error(`note: work item #${p.id} lives in "${fromArea}" (its Area path), not "${p.project}" — using it.`);
  return { ...p, project: fromArea };
}

async function cmdWiComments(rawUrl, flags, config) {
  const p = await withWorkItemProject(needWorkItemUrlOrId(rawUrl, config, flags), config, flags);
  const data = await wi.getComments({ config, ...p });
  if (flags && (flags.ids || flags.raw)) {
    const comments = (data.comments || []).slice().sort((a, b) => new Date(b.createdDate) - new Date(a.createdDate));
    for (const c of comments) {
      const who = c.createdBy?.displayName || 'unknown';
      const when = c.createdDate ? new Date(c.createdDate).toLocaleString() : '';
      if (flags.raw) {
        console.log(`\n===== id=${c.id}  ${who}  ${when} =====`);
        console.log(c.text);
      } else {
        console.log(`id=${c.id}  ${who}  ${when}`);
      }
    }
    return;
  }
  fmt.printWorkItemComments(data);
}

// A comment body may point at a screenshot next to it on disk. Azure will not serve an
// attachment url from inside a comment, so the picture is inlined as base64 here, and the
// caller is told what that cost — the body is capped and the overflow is silent.
function inlineCommentImages(content, bodyFilePath) {
  const { markdown, embedded } = wi.embedLocalImages(content, { baseDir: path.dirname(path.resolve(bodyFilePath)) });
  for (const img of embedded) {
    console.error(`note: embedded ${img.ref} — ${img.bytes} bytes on disk, ${img.base64} as base64.`);
  }
  return markdown;
}

// What addComment/editComment receive: a Markdown body gets its local images inlined
// first; an HTML body goes as written (its local <img src> was refused in readCommentBody).
function commentText(body, flags) {
  if (body.format === 'html') return { text: body.content, format: 'html' };
  return { text: inlineCommentImages(body.content, flags['body-file']), format: 'markdown' };
}

// --attach-images: each local picture of the body is attached to the item and its src points
// at the attachment — the path `wi set-field --attach-images` takes (planFieldImages: checks
// before any upload, same-bytes reuse, the item's attachment cap). Base64 is the default for
// a Markdown body, and it hits the 65,536-character comment cap after a few screenshots.
// A Markdown body is converted here so its ![alt](./x.png) is an <img> the planner can see;
// from then on it is sent as HTML. Measured on a live item (2026-12-02): an attachment url
// is accepted in a comment with the project name, the project GUID or no project segment.
async function attachCommentImages(body, flags, config, p) {
  if (!flags['attach-images']) return body;
  const html = body.format === 'html' ? body.content : wi.markdownToHtml(body.content, { format: 'markdown' });
  const images = await planFieldImages({ content: html, bodyFile: flags['body-file'], flags, config, p, surface: 'comment' });
  if (!images) return body; // nothing local: sent exactly as without the flag
  return { content: await images.commit(), format: 'html', attached: true };
}

// --dry-run on `wi comment` / `wi edit-comment`. Runs after every check the write runs
// (body format, the field-routing gate, mentions resolved); pictures are planned without
// uploading, and the converted body is held to Azure's comment cap. Nothing is written.
async function previewWiComment({ what, body, flags, config, p, mentions }) {
  let sent = body;
  let images = null;
  if (flags['attach-images']) {
    const html = body.format === 'html' ? body.content : wi.markdownToHtml(body.content, { format: 'markdown' });
    images = await planFieldImages({ content: html, bodyFile: flags['body-file'], flags, config, p, surface: 'comment' });
    if (images) sent = { content: images.preview, format: 'html' };
  }
  const { text, format } = commentText(sent, flags);
  const html = wi.markdownToHtml(text, { format });
  try { wi.assertCommentLength(html); } catch (e) { die(`${e.message}\nNothing was written.`); }
  console.log(`DRY RUN — nothing ${what} on #${p.id}.`);
  console.log(`  body: ${html.length} char(s) of HTML (written as ${body.format})`);
  if (mentions.length) console.log(`  mentions: ${mentions.map((m) => `${m.displayName} (${m.source})`).join(', ')}`);
  if (images) {
    for (const u of images.uploads) {
      console.log(`  image ${u.action === 'reuse' ? 'reuses attachment' : 'would be attached as'} "${u.name}" (${u.bytes} bytes)`);
    }
  }
}

// A write that fails after the pictures were attached leaves them on the item; say so.
function noteAttachedImages(err, sent, p) {
  if (sent.attached) err.message += `\nThe images were already attached to #${p.id}; re-running reuses them.`;
  return err;
}

// A body the converter cannot read safely, refused before any request. `how` lists the
// ways out for the command at hand (--html/--markdown, or dropping --from-markdown).
function refuseBodyFormat(verdict, source, how) {
  const what = verdict === 'page'
    ? 'is a whole HTML page (<!DOCTYPE>, <html> or <head>). Azure drops <!DOCTYPE> and <script> but keeps '
      + '<head> and <style> blocks as written, so what is stored is not the page a browser shows'
    : 'starts with an HTML tag but is not clean HTML (it ends in loose text, or mixes in Markdown such as '
      + '## headings, - lists or **bold**)';
  die(`${source} ${what}. Nothing was written.\n${how}`);
}

// --from-markdown converts; a body that is neither clean HTML nor Markdown would be
// escaped into visible tags, and a whole page would be half-escaped. Refused instead.
function checkFromMarkdownBody(content, source) {
  const verdict = wi.classifyCommentBody(content);
  if (verdict !== 'ambiguous' && verdict !== 'page') return;
  refuseBodyFormat(verdict, source, verdict === 'page'
    ? '  keep only what is inside <body>, or\n  run without --from-markdown to store the page as written'
    : '  without --from-markdown  the body is stored as HTML, exactly as written\n  or rewrite it as plain Markdown');
}

// Read a comment body and decide how it is stored, before anything is written.
//   --html      stored as written (the `wi set-field` contract: HTML in, HTML stored);
//   --markdown  converted, even if it starts with a tag;
//   neither     classified (wi.classifyCommentBody): HTML passes, Markdown converts, and a
//               body that starts with a tag but is not clean HTML is refused — guessing
//               wrong is what stored "&lt;h2&gt;" and said "updated".
function readCommentBody(cmd, text, flags) {
  if (text && text !== true) {
    die(`Inline text is not supported for ${cmd}. Write the body to a file (Markdown, or HTML with --html) and use --body-file <path>.`);
  }
  if (!flags['body-file'] || flags['body-file'] === true) {
    die(`Missing --body-file <path>. ${cmd} takes the body from a file: Markdown, or HTML with --html.`);
  }
  if (flags.html && flags.markdown) die('--html and --markdown are mutually exclusive: pick the one the body file is written in.');
  let content;
  try {
    content = fs.readFileSync(flags['body-file'], 'utf8');
  } catch (e) {
    die(`Could not read --body-file "${flags['body-file']}": ${e.message}`);
  }
  if (!content.trim()) die('Comment body file is empty.');

  const format = flags.html ? 'html' : flags.markdown ? 'markdown' : wi.classifyCommentBody(content);
  if (format === 'ambiguous') {
    refuseBodyFormat(format, `--body-file "${flags['body-file']}"`,
      '  --html      store it as HTML, exactly as written\n'
      + '  --markdown  convert it as Markdown (any tag in it is shown as text)');
  }
  if (format === 'page') {
    refuseBodyFormat(format, `--body-file "${flags['body-file']}"`,
      '  keep only what is inside <body>, or\n'
      + '  --html  store the page anyway, exactly as written');
  }
  if (format === 'html' && !flags['attach-images']) {
    const local = wi.findLocalFieldImages(content, { baseDir: path.dirname(path.resolve(flags['body-file'])) });
    if (local.length) {
      die(`The HTML body points <img src> at local file(s): ${local.map((r) => r.ref).join(', ')}. Azure cannot read your disk, so the picture would be broken. Nothing was written.\n`
        + '  --attach-images  attach each file to the work item and point the src at it\n'
        + '  or attach by hand with `wi attach <wi> <file>` and use the url it prints as the src,\n'
        + '  or write the body in Markdown with ![alt](./file.png), which inlines the picture as base64.');
    }
  }
  return { content, format };
}

// After the write: a body sent as HTML must come back as HTML. If its tags come back
// escaped, the comment shows its own markup, so the command fails instead of reporting
// success. Returns true when the stored text is fine (or could not be read).
async function storedCommentIsHtml({ config, p, commentId, body, stored, verb }) {
  let text = stored;
  if (typeof text !== 'string') {
    const back = await wi.getComment({ config, ...p, commentId }).catch(() => null);
    text = back && back.text;
  }
  const escaped = wi.findEscapedTags(body.content, text);
  if (!escaped.length) return true;
  console.error(`error: comment ${commentId} on #${p.id} was ${verb} with its HTML escaped `
    + `(${escaped.map((t) => `&lt;${t}&gt;`).join(', ')}) — it shows the tags as text.\n`
    + `Fix it in place: azure-connector wi edit-comment ${p.id} ${commentId} --body-file <path> --html`);
  process.exitCode = 1;
  return false;
}

async function cmdWiComment(rawUrl, text, flags, config) {
  if (Array.isArray(flags.field)) die('wi comment takes one --field <ref> (the field the body goes into); it was given more than once.');
  if (flags['attach-images'] && flags.field && flags.field !== true) {
    die('--attach-images works on the comment only. For pictures in a field: wi set-field <wi> <field> --body-file <path> --attach-images');
  }
  const body = readCommentBody('wi comment', text, flags);
  const { content } = body;
  const p = await withWorkItemProject(needWorkItemUrlOrId(rawUrl, config, flags), config, flags);

  // One-shot routing: --field <ref> puts the body into a form field instead of
  // posting a comment (same effect as `wi set-field`, no separate call).
  if (flags.field && flags.field !== true) {
    if (flags.mention) die('--mention works only on a comment; a form field does not notify anyone. Drop --field or --mention.');
    // A comment body is authored in Markdown; a field renders HTML. Routing one into
    // the other without converting is exactly how raw markdown ends up on the board.
    const value = wi.markdownToFieldHtml(content, { format: body.format });
    // The same checks as `wi set-field`: the field must be shown on the item's form, and
    // the content passes the generated-block, personal-data and render guards.
    const placement = await checkFormPlacement({ config, p, field: flags.field, flags });
    await checkFieldContent({ config, p, field: flags.field, content: value, flags });
    if (flags['dry-run']) {
      console.log(`DRY RUN — nothing written to #${p.id}.`);
      console.log(`Would set "${flags.field}" to ${value.length} char(s) (${body.format === 'html' ? 'HTML as written' : 'converted to field HTML'}).`);
      return;
    }
    const res = await wi.setField({ config, ...p, field: flags.field, value, force: flags.force });
    console.log(`Work item ${p.id} field "${flags.field}" updated (rev ${res.rev}) — routed from --body-file, ${body.format === 'html' ? 'stored as HTML' : 'converted to field HTML'}.`);
    reportFieldPlacement(placement, p);
    return;
  }

  // Field-routing gate: if the work item has long-form custom fields (a "Root
  // Cause" / "Implemented Solution" control, say), don't silently post a comment —
  // surface them and force an explicit choice. Agent-agnostic: the decision fires
  // for every caller, not just those who happen to know the field layout.
  const asComment = flags['as-comment'] || flags.force;
  if (!asComment) {
    const type = (await wi.getWorkItem({ config, ...p })).fields?.['System.WorkItemType'];
    const fields = await wi.getContentFields({ config, org: p.org, project: p.project, id: p.id, type });
    if (fields.length) {
      const pad = Math.max(...fields.map((f) => (`"${f.label}"`).length));
      console.error(`Work item #${p.id}${type ? ` (${type})` : ''} has content fields that may be the right home for this text:\n`);
      for (const f of fields) {
        console.error(`  ${(`"${f.label}"`).padEnd(pad)}  ->  ${f.referenceName}  [${f.empty ? 'empty' : 'filled'}]`);
      }
      console.error(`\nRoot-cause / solution / analysis usually belongs in a field, not a comment. Choose one:`);
      console.error(`  --field <ref>    put this body into that field (e.g. --field ${fields[0].referenceName})`);
      console.error(`  --as-comment     post it as a plain comment anyway`);
      process.exit(2);
    }
  }

  const mentions = await commentMentions(flags, p, config);
  if (flags['dry-run']) return previewWiComment({ what: 'posted', body, flags, config, p, mentions });

  const sent = await attachCommentImages(body, flags, config, p);
  let result;
  try {
    result = await wi.addComment({ config, ...p, ...commentText(sent, flags), mentions });
  } catch (err) {
    throw noteAttachedImages(err, sent, p);
  }
  if (sent.format === 'html' && !(await storedCommentIsHtml({ config, p, commentId: result.id, body: sent, stored: result.text, verb: 'stored' }))) return;
  console.log(`Comment added. ID: ${result.id}, created: ${result.createdDate}`);
  await reportMentions(config, p, result.id, mentions);
}

// --mention: resolved BEFORE any write, so a typo or an ambiguous name posts nothing.
async function commentMentions(flags, p, config) {
  let specs;
  try { specs = parseMentionSpecs(flags.mention); } catch (e) { die(e.message); }
  if (!specs.length) return [];
  try {
    return await wi.resolveCommentMentions({ config, ...p, specs });
  } catch (e) {
    die(`${e.message}\nNothing was posted.`);
  }
}

// Read the comment back and confirm Azure kept each mention anchor: the anchor is what
// sends the notification, so a mention that did not survive is reported as a failure.
async function reportMentions(config, p, commentId, mentions) {
  if (!mentions || !mentions.length) return;
  const stored = await wi.getComment({ config, ...p, commentId }).catch(() => null);
  const ids = new Set(mentionedIds(stored && stored.text));
  const missing = mentions.filter((m) => !ids.has(m.id.toLowerCase()));
  console.log(`Mentioned: ${mentions.map((m) => `${m.displayName} (${m.source})`).join(', ')}`);
  if (!stored) {
    console.error('warning: could not read the comment back to confirm the mentions.');
  } else if (missing.length) {
    console.error(`error: Azure did not keep the mention of ${missing.map((m) => m.displayName).join(', ')} — no notification was sent to them.`);
    process.exitCode = 1;
  }
}

async function cmdWiEditComment(rawUrl, commentIdStr, text, flags, config) {
  if (!commentIdStr) die('Missing commentId argument. Run `wi comments --ids <wi-url|id>` to list comment IDs.');
  const commentId = parseInt(commentIdStr, 10);
  if (isNaN(commentId)) die(`Invalid commentId: ${commentIdStr}`);
  const body = readCommentBody('wi edit-comment', text, flags);
  const p = await withWorkItemProject(needWorkItemUrlOrId(rawUrl, config, flags), config, flags);
  const mentions = await commentMentions(flags, p, config);
  if (flags['dry-run']) return previewWiComment({ what: `changed in comment ${commentId}`, body, flags, config, p, mentions });
  const sent = await attachCommentImages(body, flags, config, p);
  let result;
  try {
    result = await wi.editComment({ config, ...p, commentId, ...commentText(sent, flags), mentions });
  } catch (err) {
    throw noteAttachedImages(err, sent, p);
  }
  if (sent.format === 'html' && !(await storedCommentIsHtml({ config, p, commentId, body: sent, stored: result && result.text, verb: 'saved' }))) return;
  console.log(`Work item ${p.id} comment ${commentId} updated.`);
  await reportMentions(config, p, commentId, mentions);
}

async function cmdWiDeleteComment(rawUrl, commentIdStr, config, flags) {
  if (!commentIdStr) die('Missing commentId argument. Run `wi comments --ids <wi-url|id>` to list comment IDs.');
  const commentId = parseInt(commentIdStr, 10);
  if (isNaN(commentId)) die(`Invalid commentId: ${commentIdStr}`);
  const p = await withWorkItemProject(needWorkItemUrlOrId(rawUrl, config, flags), config, flags);

  // Read the comment first: the preview shows what goes, and only the PAT identity's own
  // comment is deleted (Azure soft-deletes it and clears its text, so another person's
  // words would be lost to everyone).
  let comment;
  try {
    comment = await wi.getComment({ config, ...p, commentId });
  } catch (e) {
    die(`Comment ${commentId} is not on work item ${p.id} (${e.message}). `
      + 'List the ids with `wi comments --ids`. Nothing was deleted.');
  }
  if (!comment || comment.isDeleted) die(`Comment ${commentId} on work item ${p.id} is already deleted. Nothing was deleted.`);
  const me = await validatePat(config);
  const author = comment.createdBy || {};
  const authorName = author.displayName || author.uniqueName || author.id || '(unknown)';
  if (!author.id || String(author.id).toLowerCase() !== String(me.id).toLowerCase()) {
    die(`Comment ${commentId} on work item ${p.id} was written by ${authorName}, not by you (${me.user}). `
      + 'wi delete-comment deletes only your own comments. Nothing was deleted.');
  }
  const text = fmt.stripHtml(comment.text || '');
  const excerpt = text.length > 300 ? `${text.slice(0, 300)}…` : text;
  console.log(`Work item ${p.id} · delete comment ${commentId} by ${authorName}${comment.createdDate ? ` (${comment.createdDate})` : ''}:`);
  console.log(excerpt.split('\n').map((l) => `    ${l}`).join('\n'));

  if (!writeConfirmed(flags)) {
    console.log('\nDRY RUN — nothing was deleted. Re-run with --yes to delete the comment.');
    return;
  }
  try {
    await wi.deleteComment({ config, ...p, commentId });
  } catch (e) {
    die(`Could not delete comment ${commentId} from work item ${p.id}: ${e.message}`);
  }
  console.log(`\nWork item ${p.id} comment ${commentId} deleted.`);
}

// A transition can be blocked by a field the item never had to fill before. A bare
// PATCH surfaces that as a raw TF401320 with no hint of which field or which values,
// which makes the fix guesswork. Preflight with validateOnly=true (runs the real rule
// engine, writes nothing), then name the field and print its allowed values.
async function cmdWiSetState(rawUrl, state, config, flags) {
  if (!state) die('Missing state argument. e.g. "To Do", "In Progress", "Done".');
  const p = needWorkItemUrlOrId(rawUrl, config, flags);
  const ops = [{ op: 'add', path: '/fields/System.State', value: state }];
  // Fields the transition requires (a picklist, the assignee) go in the same PATCH, so the move
  // is one revision and the preflight validates the state and the fields together.
  if (flags.field != null) {
    const { fields, errors } = wi.parseFieldAssignments(flags.field);
    if (Object.keys(fields).some((r) => r.toLowerCase() === 'system.state')) errors.push('--field System.State: the state is the positional argument');
    if (errors.length) die(`Nothing was written:\n${errors.map((m) => `  ✗ ${m}`).join('\n')}`);
    for (const [ref, value] of Object.entries(fields)) {
      wi.assertRenderableFieldValue(ref, value, { force: !!flags.force });
      ops.push({ op: 'add', path: `/fields/${ref}`, value });
    }
  }

  if (!flags['no-preflight']) {
    try {
      await wi.validateUpdate({ config, ...p, ops });
    } catch (e) {
      await explainStateRejection({ config, p, state, error: e, flags });
      return;
    }
    if (flags['dry-run']) {
      console.log(`DRY RUN — validated only. #${p.id} would move to "${state}".`);
      return;
    }
  } else if (flags['dry-run']) {
    console.log(`DRY RUN — nothing written (preflight skipped by --no-preflight).`);
    return;
  }

  if (ops.length > 1) await wi.updateWorkItem({ config, ...p, ops });
  else await wi.setState({ config, ...p, state });
  console.log(`Work item ${p.id} set to "${state}"${ops.length > 1 ? ` with ${ops.slice(1).map((o) => o.path.slice(8)).join(', ')}` : ''}.`);
}

// Turn a rule-validation rejection into something actionable: which field, and what
// it will accept. Falls back to the raw error whenever the scrape finds nothing —
// an unexplained error beats a confidently wrong explanation.
async function explainStateRejection({ config, p, state, error, flags }) {
  const msg = String(error && error.message ? error.message : error);
  console.error(`Cannot move #${p.id} to "${state}" — the board rejected it. Nothing was written.\n`);
  const { referenceNames, labels } = wi.parseRuleValidationErrors(msg);

  let type = (flags.type && flags.type !== true) ? flags.type : null;
  if (!type) {
    try { type = (await wi.getWorkItem({ config, ...p })).fields?.['System.WorkItemType']; } catch { /* keep going */ }
  }

  const explained = [];
  for (const ref of referenceNames) {
    if (!type || !p.project) break;
    try {
      const def = await wi.getFieldDefinition({ config, org: p.org, project: p.project, type, field: ref });
      const allowed = def.allowedValues || [];
      explained.push({ ref, name: def.name, required: def.alwaysRequired, allowed });
    } catch { /* not a field on this WIT, or no metadata — skip it */ }
  }

  if (explained.length) {
    for (const f of explained) {
      console.error(`  ${f.name || f.ref}  (${f.ref})`);
      if (f.allowed.length) {
        console.error('    accepts: ' + f.allowed.map((v) => `"${v}"`).join(', '));
        console.error(`    set it with: wi set-state ${p.id} "${state}" --field ${f.ref}="<value>"`);
      } else {
        console.error('    free text — no picklist.');
      }
    }
    console.error('');
  } else if (labels.length) {
    console.error(`  Field(s) named in the rejection: ${labels.join(', ')}`);
    console.error(`  Find the reference name with: wi layout ${p.id}\n`);
  }

  console.error('Azure said:\n' + msg.split('\n').map((l) => '  ' + l).join('\n'));
  process.exitCode = 1;
}

/** Work item id from a work item URL or a bare id; the org comes from the URL when there is one. */
function workItemRef(raw, config, flags) {
  if (!raw) die('Missing work item URL or id.');
  const parsed = parseUrl(raw);
  if (parsed && parsed.type === 'workitem') return { org: parsed.org, id: parsed.id };
  const m = /^#?(\d+)$/.exec(String(raw).trim());
  if (!m) die(`Cannot parse work item URL or id: ${raw}`);
  return { org: (flags.org && flags.org !== true) ? flags.org : config.org, id: Number(m[1]) };
}

/**
 * `wi add-link` — link two work items (Related by default; also parent, child,
 * predecessor, successor, duplicate, duplicate-of). Idempotent: an existing link of the
 * same type to the same target is reported and left alone. Dry-run unless --yes.
 */
async function cmdWiAddLink(rawFrom, rawTo, flags, config) {
  const from = workItemRef(rawFrom, config, flags);
  const to = workItemRef(rawTo, config, flags);
  const type = (flags.type && flags.type !== true) ? flags.type : 'related';
  const comment = (flags.comment && flags.comment !== true) ? flags.comment : undefined;

  let result;
  try {
    result = await relations.addLink({
      config, org: from.org, id: from.id, targetId: to.id, type, comment, dryRun: !writeConfirmed(flags),
      allowSameLevel: !!flags['allow-same-level'], team: flagValue(flags.team),
    });
  } catch (e) {
    die(e.message);
  }

  if (result.status === 'exists') {
    console.log(`#${from.id} already has a ${type} link to #${to.id} — nothing to do.`);
    return;
  }
  if (result.status === 'planned') {
    console.log('DRY RUN — nothing was written. Re-run with --yes to link.\n');
    console.log(`  #${from.id} --${type} (${result.rel})--> #${to.id}${comment ? `  comment: ${comment}` : ''}`);
    return;
  }
  console.log(`Linked #${from.id} --${type}--> #${to.id}.`);
}

/**
 * `wi relink` / `wi unlink` — change or remove ONE link between two work items, in one
 * all-or-nothing PATCH pinned to the revision that was read. `--type` picks the current link
 * when there is more than one; `--to` is the new type (relink only). Dry-run unless --yes.
 */
async function cmdWiReplaceLink(mode, rawFrom, rawTo, flags, config) {
  const usage = mode === 'relink'
    ? 'Usage: wi relink <wi-url|id> <target-url|id> --to <related|parent|child|…> [--type <current>] [--comment "<t>"] [--yes]'
    : 'Usage: wi unlink <wi-url|id> <target-url|id> [--type <current>] [--yes]';
  if (!rawFrom || rawFrom === true || !rawTo || rawTo === true) die(usage);
  const newType = flagValue(flags.to);
  if (mode === 'relink' && !newType) die(`Missing --to. ${usage}`);
  if (mode === 'unlink' && flags.to !== undefined) die(`--to is for wi relink. ${usage}`);
  const from = workItemRef(rawFrom, config, flags);
  const to = workItemRef(rawTo, config, flags);
  const comment = flagValue(flags.comment);

  let result;
  try {
    result = await relations.replaceLink({
      config, org: from.org, id: from.id, targetId: to.id, type: flagValue(flags.type), newType, comment,
      dryRun: !writeConfirmed(flags), allowSameLevel: !!flags['allow-same-level'], team: flagValue(flags.team),
    });
  } catch (e) {
    die(e.message);
  }

  const fromName = relations.linkName(result.from);
  const toName = result.to ? relations.linkName(result.to) : null;
  if (result.status === 'same') {
    console.log(`#${from.id} already has a ${toName} link to #${to.id} — nothing to do.`);
    return;
  }
  const what = toName ? `#${from.id} --${fromName}--> #${to.id}  becomes  --${toName}-->` : `#${from.id} --${fromName}--> #${to.id}  removed`;
  if (result.status === 'planned') {
    console.log(`DRY RUN — nothing was written. Re-run with --yes to ${mode}.\n`);
    console.log(`  ${what}${comment && toName ? `  comment: ${comment}` : ''}`);
    return;
  }
  console.log(toName ? `Relinked #${from.id} --${toName}--> #${to.id} (was ${fromName}).` : `Unlinked #${from.id} from #${to.id} (was ${fromName}).`);
}

async function cmdWiLinkPr(rawWiUrl, rawPrUrl, config, flags) {
  const w = needWorkItemUrlOrId(rawWiUrl, config, flags);
  const pp = needPrUrlOrId(rawPrUrl, config, flags);
  const prData = await pr.getPullRequest({ config, ...pp });
  const projectId = prData.repository?.project?.id;
  const repoId = prData.repository?.id;
  if (!projectId || !repoId) die('Could not resolve PR project/repo ids.');

  const item = await wi.getWorkItem({ config, org: w.org, project: w.project, id: w.id });
  const artifact = `vstfs:///Git/PullRequestId/${projectId}%2F${repoId}%2F${pp.prId}`.toLowerCase();
  const already = (item.relations || []).some((r) => r.rel === 'ArtifactLink' && String(r.url || '').toLowerCase() === artifact);
  console.log(`Work item ${w.id}: ${(item.fields || {})['System.Title'] || '(no title)'}`);
  console.log(`  link PR #${pp.prId}: ${prData.title} (${prData.status})`);
  if (already) {
    console.log('\nThe PR is already linked to that work item — nothing to change.');
    return;
  }
  if (!writeConfirmed(flags)) {
    console.log('\nDRY RUN — nothing was written. Re-run with --yes to link the PR.');
    return;
  }
  await wi.linkPullRequest({ config, org: w.org, project: w.project, id: w.id, projectId, repoId, prId: pp.prId });
  console.log(`\nLinked PR #${pp.prId} to work item ${w.id}.`);
}

/**
 * `wi create` — create a work item of ANY type (PBI, Bug, Feature, Epic, …).
 *
 * `create-task` only makes Tasks, and only under a parent; `raw` cannot help because
 * work-item creation demands `application/json-patch+json` and `raw` sends plain JSON.
 * Without this, opening a PBI from the CLI was impossible.
 *
 * Writes are gated: without --yes this prints the resolved plan and exits, matching
 * `wi attach` and `pr comment --dry-run`.
 */
async function cmdWiCreate(flags, config) {
  const project = (flags.project && flags.project !== true) ? flags.project : config.project;
  const type = (flags.type && flags.type !== true) ? flags.type : null;
  const title = (flags.title && flags.title !== true) ? flags.title : null;

  if (!project) die('Missing --project. Usage: wi create --project <p> --type "<Work Item Type>" --title "<t>" [--body-file <path>]');
  if (!type) die('Missing --type. Example: --type "Product Backlog Item" (see: raw GET "/<project>/_apis/wit/workitemtypes").');
  if (!title) die('Missing --title.');

  const fields = { 'System.Title': title };

  // --body-field: where the body goes. System.Description by default; a Bug in some processes
  // keeps it in Microsoft.VSTS.TCM.ReproSteps instead.
  if (flags['body-field'] === true) die('--body-field needs a field reference name, e.g. --body-field Microsoft.VSTS.TCM.ReproSteps');
  const bodyField = flagValue(flags['body-field']) || 'System.Description';
  if (!wi.isFieldRef(bodyField)) die(`--body-field "${bodyField}" is not a field reference name (e.g. Microsoft.VSTS.TCM.ReproSteps).`);
  if (flags['body-field'] && !flags['body-file'] && !flagValue(flags.desc)) die('--body-field says where the body goes: pass the body with --body-file <path> (or --desc).');

  if (flags['body-file']) {
    let body;
    try { body = require('fs').readFileSync(flags['body-file'], 'utf8'); }
    catch (e) { die(`Could not read --body-file "${flags['body-file']}": ${e.message}`); }
    // Same contract as set-field: the form renders HTML only, so markdown must be
    // converted rather than pasted in raw.
    if (flags['from-markdown']) checkFromMarkdownBody(body, `--body-file "${flags['body-file']}"`);
    fields[bodyField] = flags['from-markdown'] ? wi.markdownToFieldHtml(body) : body;
  } else if (flags.desc && flags.desc !== true) {
    fields[bodyField] = flags.desc;
  }

  if (flags.area && flags.area !== true) fields['System.AreaPath'] = flags.area;
  if (flags.iteration && flags.iteration !== true) fields['System.IterationPath'] = flags.iteration;
  if (flags.assignee && flags.assignee !== true) fields['System.AssignedTo'] = flags.assignee;
  if (flags.activity && flags.activity !== true) fields['Microsoft.VSTS.Common.Activity'] = flags.activity;

  const parentId = (flags.parent && flags.parent !== true) ? String(flags.parent).match(/\d+/)?.[0] : null;
  const org = (flags.org && flags.org !== true) ? flags.org : config.org;

  // --field <Ref>=<value>, repeatable: any other field the type requires (custom fields included).
  const extra = extraFieldsFromFlags(flags, fields);

  // Same order as set-field: the render and personal-data guards run before the dry-run print, so
  // a preview is a preview of a create that would actually succeed — not one the lib then refuses.
  Object.assign(fields, extra);
  assertCreateContent(fields, flags);
  // The hierarchy guard too: a Bug under a Product Backlog Item is created without error and
  // then hides both from the backlog, so it is refused here, preview included.
  const parentInfo = parentId ? await guardParentLink({ config, org, parentId, childType: type, childProject: project, flags }) : null;
  // Picklist values (reads only; --no-validate skips), then Azure's own rule engine on the whole
  // patch with validateOnly (creates nothing; --no-preflight skips).
  const notes = await checkPicklists({ config, org, project, type, fields, refs: Object.keys(extra), flags });
  await preflightCreate({ config, org, project, type, fields, parentId, flags });

  if (!writeConfirmed(flags)) {
    console.log('DRY RUN — nothing was created. Re-run with --yes to create.\n');
    console.log(`  org        : ${org}`);
    console.log(`  project    : ${project}`);
    console.log(`  type       : ${type}`);
    console.log(`  title      : ${title}`);
    for (const [k, v] of Object.entries(fields)) {
      if (k === 'System.Title') continue;
      const shown = typeof v === 'string' && v.length > 120 ? `${v.slice(0, 120)}… (${v.length} chars)` : v;
      console.log(`  ${k.padEnd(11)}: ${String(shown).replace(/\n/g, ' ')}`);
    }
    if (parentId) console.log(`  parent     : #${parentId}${parentInfo && parentInfo.type ? ` (${parentInfo.type})` : ''}`);
    for (const n of notes) console.log(`  note       : ${n}`);
    return;
  }

  let result;
  try {
    result = await wi.createWorkItem({
      config, org, project, type, fields, parentId, force: !!flags.force,
    });
  } catch (e) {
    await explainCreateRejection({ config, org, project, type, error: e, fields });
  }
  const base = (config.baseUrl || 'https://dev.azure.com').replace(/\/$/, '');
  console.log(`Created ${type} #${result.id}: ${title}`);
  console.log(`${base}/${org}/${encodeURIComponent(project)}/_workitems/edit/${result.id}`);
}

// Fields whose value is a person (an e-mail is the expected value, not personal data leaking
// into a document), so the personal-data check skips them.
const IDENTITY_FIELDS = new Set(['System.AssignedTo', 'System.CreatedBy', 'System.ChangedBy',
  'Microsoft.VSTS.Common.ActivatedBy', 'Microsoft.VSTS.Common.ResolvedBy', 'Microsoft.VSTS.Common.ClosedBy',
  'Microsoft.VSTS.Common.ReviewedBy'].map((r) => r.toLowerCase()));

/**
 * The `--field <Ref>=<value>` list of a create command, parsed. Exits listing every problem; a
 * field the command already sets through its own flag (--title, --area, the body…) is refused
 * here, so the two never silently disagree.
 */
function extraFieldsFromFlags(flags, builtFields) {
  if (flags.field == null) return {};
  const { fields, errors } = wi.parseFieldAssignments(flags.field);
  const own = new Map(Object.keys(builtFields).map((k) => [k.toLowerCase(), k]));
  for (const ref of Object.keys(fields)) {
    if (own.has(ref.toLowerCase())) errors.push(`--field ${ref}: already set by its own flag (--title, --body-file/--body-field, --desc, --area, --iteration, --assignee, --activity); pass it once`);
  }
  if (errors.length) die(`Nothing was created:\n${errors.map((m) => `  ✗ ${m}`).join('\n')}`);
  return fields;
}

/**
 * Render guard and personal-data check over every field of a create (title, body, --field
 * values). Only kinds and counts are printed, never the matched text. --force overrides the
 * personal-data check once you have checked it is test data, same as `wi set-field`.
 */
function assertCreateContent(fields, flags) {
  for (const [ref, value] of Object.entries(fields)) wi.assertRenderableFieldValue(ref, value, { force: !!flags.force });
  const hits = [];
  for (const [ref, value] of Object.entries(fields)) {
    if (IDENTITY_FIELDS.has(ref.toLowerCase()) || typeof value !== 'string') continue;
    for (const h of verify.findPersonalData(value)) hits.push({ ref, ...h });
  }
  if (!hits.length) return;
  console.error('content check:');
  for (const h of hits) console.error(`  ✗ ${h.ref}: ${h.count} × ${h.name} — real personal data does not go into a work item; describe by criterion or count, or use test data.`);
  if (!flags.force) die('Nothing was created. Fix the text, or re-run with --force once you have checked it is test data.');
}

/** Definitions (display name, picklist) of some fields of a type; a field it cannot read is left out. */
async function describeFields({ config, org, project, type, refs }) {
  const out = [];
  for (const ref of refs) {
    try {
      const def = await wi.getFieldDefinition({ config, org, project, type, field: ref });
      out.push({ ref, name: def.name || ref, allowed: def.allowedValues || [] });
    } catch { /* not a field of this type, or no metadata */ }
  }
  return out;
}

/**
 * Picklist check for the `--field` values: a value outside the field's allowed values is
 * refused before anything is written, listing what it accepts; a case-only difference is
 * corrected to the list's spelling (returned as notes for the preview). A field the type does
 * not have is refused too. --no-validate skips these reads.
 */
async function checkPicklists({ config, org, project, type, fields, refs, flags }) {
  if (!refs.length || flags['no-validate']) return [];
  const notes = [];
  const errors = [];
  for (const ref of refs) {
    let def;
    try {
      def = await wi.getFieldDefinition({ config, org, project, type, field: ref });
    } catch (e) {
      const code = e && e.statusCode;
      if (code === 404 || code === 400) { errors.push(`${ref}: not a field of "${type}" in ${project}`); continue; }
      die(`Could not read the definition of ${ref} to check its value (${String(e.message || e).split('\n')[0]}). Nothing was created; --no-validate skips this check.`);
    }
    const m = wi.matchAllowedValue(fields[ref], def.allowedValues || []);
    if (!m.ok) {
      errors.push(`${def.name || ref} (${ref}): "${fields[ref]}" is not an allowed value\n      accepts: ${def.allowedValues.map((v) => `"${v}"`).join(', ')}`);
    } else if (m.normalized) {
      notes.push(`${ref}: "${fields[ref]}" → "${m.value}" (spelling of the allowed value)`);
      fields[ref] = m.value;
    }
  }
  if (errors.length) die(`Nothing was created:\n${errors.map((m) => `  ✗ ${m}`).join('\n')}`);
  return notes;
}

/**
 * Azure's rule engine on the exact patch, with validateOnly=true: nothing is created. A rule
 * rejection (a required field missing, a value refused) stops here with the fields named; a
 * transport failure only warns, because the preview is still worth showing.
 */
async function preflightCreate({ config, org, project, type, fields, parentId, flags }) {
  if (flags['no-preflight']) return;
  try {
    await wi.createWorkItem({ config, org, project, type, fields, parentId, force: !!flags.force, validateOnly: true });
  } catch (e) {
    const code = e && e.statusCode;
    if (code && code >= 400 && code < 500) await explainCreateRejection({ config, org, project, type, error: e, fields });
    console.error(`warning: Azure's rule check did not run (${String(e.message || e).split('\n')[0]}); the create may still be refused.`);
  }
}

/**
 * Turn a refused create into the flags that fix it, then exit 1. Every field Azure named is
 * listed — missing ones first — with its accepted values when it has a picklist. Falls back to
 * the raw error when nothing is recognisable: an unexplained error beats a wrong explanation.
 */
async function explainCreateRejection({ config, org, project, type, error, fields }) {
  const msg = String(error && error.message ? error.message : error);
  const details = wi.parseRuleValidationDetails(msg);
  if (!details.length) die(`Azure refused the ${type} — nothing was created.\n${msg}`);
  const defs = new Map((await describeFields({ config, org, project, type, refs: details.map((d) => d.ref) })).map((d) => [d.ref, d]));
  const sent = new Set(Object.keys(fields || {}).map((k) => k.toLowerCase()));
  const missing = details.filter((d) => wi.ruleErrorIsMissing(d) || !sent.has(d.ref.toLowerCase()));
  const refused = details.filter((d) => !missing.includes(d));
  console.error(`Azure refuses this ${type} — nothing was created.\n`);
  const show = (d, what) => {
    const def = defs.get(d.ref);
    console.error(`  ${what}: ${def ? `${def.name} (${d.ref})` : d.ref}`);
    if (def && def.allowed.length) {
      console.error(`    accepts: ${def.allowed.map((v) => `"${v}"`).join(', ')}`);
      console.error(`    add: --field ${d.ref}="<one of the values above>"`);
    } else {
      console.error(`    add: --field ${d.ref}="<value>"   (long text: --body-file <md> --from-markdown --body-field ${d.ref})`);
    }
  };
  for (const d of missing) show(d, 'missing');
  for (const d of refused) show(d, 'value refused');
  die(`${missing.length} field(s) missing, ${refused.length} refused — re-run with the flags above.`);
}

const flagValue = v => (v != null && v !== true ? v : undefined);

/** --area, --iteration and --unassigned of `wi create-task(s)`; a path flag without a value exits. */
function taskPlacementFlags(flags) {
  for (const f of ['area', 'iteration']) if (flags[f] === true) die(`--${f} needs a value (the path).`);
  if (flags.unassigned != null && flags.unassigned !== true) die('--unassigned takes no value.');
  return { area: flagValue(flags.area), iteration: flagValue(flags.iteration), unassigned: flags.unassigned === true };
}

/** Pure: { id, type, project } of a parent work item already read with its fields. */
function taskParent(id, parentWi, project) {
  const f = (parentWi && parentWi.fields) || {};
  return { id: Number(id), type: f['System.WorkItemType'], project: f['System.TeamProject'] || project };
}

/**
 * Refuses (exit 1) a new child whose type sits on the same backlog level as its parent —
 * see lib/hierarchy.js. `parent` may be passed when the caller already read it.
 * Returns the parent's { id, type, project }; skipped (no read) with --allow-same-level.
 */
async function guardParentLink({ config, org, parentId, parent, childType, childProject, flags }) {
  if (flags['allow-same-level']) return parent || null;
  try {
    const p = parent || await hierarchy.getTypeAndProject({ config, org, id: parentId });
    await hierarchy.assertHierarchyAllowed({
      config, org, parent: p, child: { type: childType, project: childProject || p.project }, team: flagValue(flags.team),
    });
    return p;
  } catch (e) {
    die(e.message);
  }
}

function printTaskPreview(parentId, list, project, extra = {}, notes = []) {
  for (const { title, fields } of list) {
    const est = fields['Microsoft.VSTS.Scheduling.OriginalEstimate'];
    const who = fields['System.AssignedTo'] || '(nobody)';
    console.log(`  · ${title}  —  ${est != null ? `${est}h` : 'no estimate'} · ${fields['Microsoft.VSTS.Common.Activity']} · ${who}`);
  }
  console.log(`  parent     : #${parentId}`);
  if (project) console.log(`  project    : ${project}`);
  const [first] = list;
  if (first && first.fields['System.AreaPath']) console.log(`  area       : ${first.fields['System.AreaPath']}`);
  if (first && first.fields['System.IterationPath']) console.log(`  iteration  : ${first.fields['System.IterationPath']}`);
  for (const [k, v] of Object.entries(extra)) console.log(`  ${k.padEnd(11)}: ${String(v).replace(/\n/g, ' ')}${list.length > 1 ? '  (every task)' : ''}`);
  for (const n of notes) console.log(`  note       : ${n}`);
}

/**
 * `wi create-task` — one Task under a parent. Previews unless --yes, like `wi create`: a Task
 * is a write that no dry-run used to guard, and an agent that "just checked" created it.
 */
async function cmdWiCreateTask(rawParentUrl, title, flags, config) {
  if (!title) die('Missing task title. Usage: wi create-task <parent-url|id> "<title>" [--estimate <hours>] [--desc "<text>"] [--assignee <email>|--unassigned] [--area "<path>"] [--iteration "<path>"] [--activity <name>] [--yes]');
  const parent = needWorkItemUrlOrId(rawParentUrl, config, flags);

  // Inherit Area/Iteration (and assignee, unless overridden) from the parent work item.
  const parentWi = await wi.getWorkItem({ config, ...parent });
  // The Task goes in the parent's project, not the default a bare id resolved against.
  const project = tasks.taskProject(parent.project, parentWi.fields);
  let fields;
  try {
    fields = tasks.taskFields({
      title, hours: flagValue(flags.estimate), desc: flagValue(flags.desc),
      activity: flagValue(flags.activity), assignee: flagValue(flags.assignee),
      ...taskPlacementFlags(flags),
    }, parentWi.fields || {});
  } catch (e) { die(e.message); }
  const extra = extraFieldsFromFlags(flags, fields);
  Object.assign(fields, extra);
  assertCreateContent(fields, flags);
  // A Task under a Task-level item (Bug Task, another Task) is a same-level hierarchy.
  await guardParentLink({
    config, org: parent.org, parent: taskParent(parent.id, parentWi, project), childType: 'Task', childProject: project, flags,
  });
  const notes = await checkPicklists({ config, org: parent.org, project, type: 'Task', fields: extra, refs: Object.keys(extra), flags });
  Object.assign(fields, extra); // picklist spelling corrected in `extra`

  if (!writeConfirmed(flags)) {
    console.log('DRY RUN — nothing was created. Re-run with --yes to create.\n');
    printTaskPreview(parent.id, [{ title: fields['System.Title'], fields }], project, extra, notes);
    return;
  }

  const result = await wi.createWorkItem({
    config, org: parent.org, project, type: 'Task', fields, parentId: parent.id,
  });
  const est = fields['Microsoft.VSTS.Scheduling.OriginalEstimate'];
  console.log(`Created Task #${result.id}: ${fields['System.Title']}${est != null ? ` (${est}h)` : ''} — child of #${parent.id}`);
}

/**
 * `wi create-tasks` — the Tasks of a plan file under one parent (how a refinement breaks a PBI
 * into estimated Tasks). The whole plan is validated before the first create; with --yes the
 * Tasks go in order and the run stops at the first failure, saying which were already created.
 */
async function cmdWiCreateTasks(rawParentUrl, flags, config) {
  const planFile = flagValue(flags.plan);
  if (!planFile) die('Missing --plan. Usage: wi create-tasks <parent-url|id> --plan <file.json> [--assignee <email>|--unassigned] [--area "<path>"] [--iteration "<path>"] [--activity <name>] [--yes]');
  const parent = needWorkItemUrlOrId(rawParentUrl, config, flags);

  let list;
  try {
    const plan = JSON.parse(require('fs').readFileSync(planFile, 'utf8'));
    list = tasks.parsePlan(plan, parent.id);
  } catch (e) { die(`--plan "${planFile}": ${e.message}`); }

  const parentWi = await wi.getWorkItem({ config, ...parent });
  const pf = parentWi.fields || {};
  // The Tasks go in the parent's project, not the default a bare id resolved against.
  const project = tasks.taskProject(parent.project, pf);
  let resolved;
  try {
    resolved = list.map(t => ({
      title: t.title,
      fields: tasks.taskFields({
        ...t,
        activity: t.activity || flagValue(flags.activity),
        assignee: t.assignee || flagValue(flags.assignee),
        ...taskPlacementFlags(flags),
      }, pf),
    }));
  } catch (e) { die(e.message); }
  // --field applies to every Task of the plan; it may not repeat a field a Task already sets.
  const builtKeys = Object.fromEntries(resolved.flatMap((t) => Object.keys(t.fields)).map((k) => [k, true]));
  const extra = extraFieldsFromFlags(flags, builtKeys);
  for (const t of resolved) { Object.assign(t.fields, extra); assertCreateContent(t.fields, flags); }
  await guardParentLink({
    config, org: parent.org, parent: taskParent(parent.id, parentWi, project), childType: 'Task', childProject: project, flags,
  });
  const notes = await checkPicklists({ config, org: parent.org, project, type: 'Task', fields: extra, refs: Object.keys(extra), flags });
  for (const t of resolved) Object.assign(t.fields, extra); // picklist spelling corrected in `extra`

  console.log(`${resolved.length} task(s), ${tasks.totalHours(list)}h, under #${parent.id} — ${pf['System.Title'] || ''}`);
  if (!writeConfirmed(flags)) {
    console.log('DRY RUN — nothing was created. Re-run with --yes to create.\n');
    printTaskPreview(parent.id, resolved, project, extra, notes);
    return;
  }

  const created = [];
  for (const { title, fields } of resolved) {
    try {
      const result = await wi.createWorkItem({
        config, org: parent.org, project, type: 'Task', fields, parentId: parent.id,
      });
      created.push(result.id);
      const est = fields['Microsoft.VSTS.Scheduling.OriginalEstimate'];
      console.log(`Created Task #${result.id}: ${title}${est != null ? ` (${est}h)` : ''} — child of #${parent.id}`);
    } catch (e) {
      die(`stopped at "${title}": ${e.message}\n  already created: ${created.length ? created.map(id => `#${id}`).join(', ') : 'none'} — fix the plan and re-run only the remaining tasks`);
    }
  }
}

// The hours commands (`wi set-estimate`, `wi complete`) share this guard. It reads the item's type
// and its project (Area path root), lists the type's fields in one call and holds the PATCH against
// them: a type with no field for the hours is refused here (exit 1, nothing written) instead of
// failing on the write with Azure's raw error, and a RemainingWork the type lacks is left out.
// Some processes log hours only on a child Task (a Bug with Effort and no CompletedWork).
// A field listing that cannot be read is not fatal: the board's validateOnly preflight still runs.
async function holdHoursToType({ config, p, ops, primary, hours, state }) {
  const item = await wi.getWorkItem({ config, ...p });
  const f = item.fields || {};
  const type = f['System.WorkItemType'];
  const project = links.projectFromAreaPath(f['System.AreaPath']) || f['System.TeamProject'] || p.project;
  let fields = null;
  if (type && project) {
    try {
      fields = await wi.getTypeFields({ config, org: p.org, project, type });
    } catch (e) {
      const why = String(e && e.message ? e.message : e).split('\n')[0];
      console.error(`note: could not read the fields of type "${type}" (${why}); the board's preflight still runs.`);
    }
  }
  const held = tasks.checkHoursFields({ ops, fields, primary });
  if (held.missing) die(tasks.missingHoursFieldMessage({ id: p.id, type, project, field: held.missing, hours, state }));
  const notes = held.dropped.map((ref) => {
    const name = ref.split('.').pop();
    return `${name} not written (type "${type}" has no ${name})`;
  });
  return { ops: held.ops, notes };
}

// A preflight rejection of an hours PATCH with no state in it: `explainStateRejection` speaks of
// a transition, so this one names the update instead. Falls back to the raw error, like it.
function explainHoursRejection({ p, what, error }) {
  const msg = String(error && error.message ? error.message : error);
  console.error(`Cannot ${what} on #${p.id} — the board rejected the update. Nothing was written.\n`);
  const { referenceNames, labels } = wi.parseRuleValidationErrors(msg);
  const named = referenceNames.length ? referenceNames : labels;
  if (named.length) {
    console.error(`  Field(s) named in the rejection: ${named.join(', ')}`);
    console.error(`  Find the reference name with: wi layout ${p.id}\n`);
  }
  console.error('Azure said:\n' + msg.split('\n').map((l) => '  ' + l).join('\n'));
  process.exitCode = 1;
}

const preflightNote = (flags) => (flags['no-preflight'] ? ' (preflight skipped by --no-preflight)' : ' (validated by the board)');

async function cmdWiSetEstimate(rawUrl, hoursStr, config, flags) {
  if (!hoursStr) die('Missing hours. Usage: wi set-estimate <wi-url|id> <hours>');
  const hours = parseFloat(hoursStr);
  if (isNaN(hours)) die(`Invalid hours: ${hoursStr}`);
  const p = needWorkItemUrlOrId(rawUrl, config, flags);
  let ops = [
    { op: 'add', path: '/fields/Microsoft.VSTS.Scheduling.OriginalEstimate', value: hours },
    { op: 'add', path: '/fields/Microsoft.VSTS.Scheduling.RemainingWork', value: hours },
  ];
  let notes = [];
  // Type fields, then the board's rules on the exact PATCH (validateOnly) — the dry run included,
  // so it never promises a write the board would refuse. --no-preflight skips both.
  if (!flags['no-preflight']) {
    ({ ops, notes } = await holdHoursToType({ config, p, ops, primary: tasks.HOURS_FIELDS.original, hours }));
    try {
      await wi.validateUpdate({ config, ...p, ops });
    } catch (e) {
      explainHoursRejection({ p, what: 'set the estimate', error: e });
      return;
    }
  }
  const what = [...ops.map((o) => `${o.path.split('.').pop()} = ${o.value}`), ...notes].join(', ');
  // `--dry-run` is a known flag globally, so without this check it passed the strict-flag
  // gate and the estimate was written anyway (2026-10-30, Task #69736).
  if (flags['dry-run']) {
    console.log(`DRY RUN — nothing written to #${p.id}${preflightNote(flags)}.`);
    console.log(`Would set ${what}.`);
    return;
  }
  await wi.updateWorkItem({ config, ...p, ops });
  console.log(`Work item #${p.id} estimate set to ${hours}h${notes.length ? ` — ${notes.join(', ')}` : ''}.`);
}

// `wi complete` — the closing move that `set-estimate` is not. set-estimate opens a
// task (OriginalEstimate + RemainingWork) and never writes CompletedWork. A board that
// gates `Done` on CompletedWork rejects the transition until this runs.
// Without --state it records the hours only and the state is left as it was: on
// 2026-11-05 a run read as "closed" (the usage line said so) and the task stayed open.
// With --state the hours, the assignee and the state go in one PATCH. With or without it, the
// type's fields are checked and the PATCH is preflighted (validateOnly) unless --no-preflight:
// before 2026-12-02 the preflight ran only with --state, so on a type without CompletedWork the
// dry run promised the write and the real one failed with Azure's raw error.
async function cmdWiComplete(rawUrl, flags, config) {
  const raw = (flags.hours != null && flags.hours !== true) ? flags.hours : null;
  if (raw == null) {
    die('Missing --hours. Usage: wi complete <wi-url|id> --hours <n> [--state "Done"] [--assignee <email>]\n'
      + 'Use --hours 0 when the task was closed without delivery — the record should not claim work that did not happen.');
  }
  if (flags.state === true) die('--state needs a value, e.g. --state "Done".');
  if (flags.assignee === true) die('--assignee needs a value (the e-mail of the person).');
  const state = flagValue(flags.state);
  const assignee = flagValue(flags.assignee);
  let ops;
  try { ops = tasks.completeOps({ hours: parseFloat(raw), state, assignee }); }
  catch { die(`Invalid --hours: ${raw}`); }
  const hours = ops[0].value;
  const p = needWorkItemUrlOrId(rawUrl, config, flags);
  let remaining = 'RemainingWork = 0';
  const isRemaining = (o) => o.path.endsWith('/Microsoft.VSTS.Scheduling.RemainingWork');

  if (!flags['no-preflight']) {
    const held = await holdHoursToType({ config, p, ops, primary: tasks.HOURS_FIELDS.completed, hours, state });
    ops = held.ops;
    if (held.notes.length) remaining = held.notes.join(', ');
    try {
      await wi.validateUpdate({ config, ...p, ops });
    } catch (first) {
      let e = first;
      // Task already in a state where the process keeps RemainingWork empty: send no value.
      if (ops.some(isRemaining) && tasks.onlyRemainingWorkMustBeEmpty(first && first.message)) {
        ops = ops.filter((o) => !isRemaining(o));
        remaining = state
          ? `RemainingWork left empty (the board keeps it empty in "${state}")`
          : 'RemainingWork left empty (the board keeps it empty in the current state)';
        try { await wi.validateUpdate({ config, ...p, ops }); e = null; } catch (again) { e = again; }
      }
      if (e) {
        if (!state) {
          explainHoursRejection({ p, what: 'record the hours', error: e });
          return;
        }
        await explainStateRejection({ config, p, state, error: e, flags });
        if (!assignee && tasks.rejectsMissingAssignee(e && e.message)) {
          console.error(`\nThis board needs someone on the task to reach "${state}": add --assignee <email>.`);
        }
        return;
      }
    }
  }
  const what = `CompletedWork = ${hours}h, ${remaining}`
    + (assignee ? `, AssignedTo = ${assignee}` : '')
    + (state ? `, State = "${state}"` : '');
  if (flags['dry-run']) {
    console.log(`DRY RUN — nothing written to #${p.id}${preflightNote(flags)}.`);
    console.log(`Would set ${what}.`);
    if (!state) console.log('State would stay as it is — add --state "Done" to close the task.');
    return;
  }
  await wi.updateWorkItem({ config, ...p, ops });
  console.log(`Work item #${p.id}: ${what}.`);
  if (!state) console.error('note: state unchanged — this recorded the hours only. Add --state "Done" (or run wi set-state) to close the task.');
}

// `wi missing` — which fields the form declares but the item does not answer.
// The API omits empty fields entirely, so `wi fields` alone cannot tell you: the
// answer needs the form layout joined to the values. Placeholders ('.', '-', 'n/a')
// are reported separately because they read as filled everywhere else.
async function cmdWiMissing(rawUrl, flags, config) {
  const p = needWorkItemUrlOrId(rawUrl, config, flags);
  const item = await wi.getWorkItem({ config, ...p });
  const type = (flags.type && flags.type !== true) ? flags.type : item.fields?.['System.WorkItemType'];
  const fields = await wi.getContentFields({
    config,
    ...p,
    type,
    onlyCustom: !flags.all,
    longFormOnly: !flags.all,
  });
  if (flags.json) { console.log(JSON.stringify(fields, null, 2)); return; }
  if (!fields.length) {
    console.log(`No ${flags.all ? '' : 'custom long-form '}fields on the "${type}" form (or the layout could not be read).`);
    return;
  }
  const missing = fields.filter((f) => f.state === 'empty');
  const placeholder = fields.filter((f) => f.state === 'placeholder');
  const filled = fields.filter((f) => f.state === 'filled');
  console.log(`#${p.id} (${type}) — ${filled.length} answered, ${missing.length} empty, ${placeholder.length} placeholder.\n`);
  if (missing.length) {
    console.log('EMPTY:');
    for (const f of missing) console.log(`  "${f.label}"  ->  ${f.referenceName}`);
  }
  if (placeholder.length) {
    console.log(`${missing.length ? '\n' : ''}PLACEHOLDER (counts as filled on the board, says nothing):`);
    for (const f of placeholder) console.log(`  "${f.label}"  ->  ${f.referenceName}`);
  }
  if (!missing.length && !placeholder.length) console.log('Nothing missing.');
  if (!flags.all) console.error('\n(Custom long-form fields only. Use --all for every control on the form.)');
}

async function cmdWiAttachments(rawUrl, config, flags) {
  const p = needWorkItemUrlOrId(rawUrl, config, flags);
  const attachments = await wi.listAttachments({ config, ...p });
  fmt.printAttachments(attachments);
}

// Attach a local file to a work item. Previews unless --yes: an upload is a write
// that everyone watching the item sees, and the blob survives removing the link.
async function cmdWiAttach(rawUrl, filePath, flags, config) {
  const p = needWorkItemUrlOrId(rawUrl, config, flags);
  if (!filePath || filePath === true) {
    die('Usage: wi attach <wi-url|id> <file> [--name <n>] [--comment "<text>"] [--allow-duplicate] [--yes]');
  }
  if (!fs.existsSync(filePath)) die(`File not found: ${filePath}`);

  const stat = fs.statSync(filePath);
  if (stat.isDirectory()) die(`"${filePath}" is a directory. Attach a single file, or zip it first.`);

  const fileName = (flags.name && flags.name !== true) ? flags.name : path.basename(filePath);
  const comment = (flags.comment && flags.comment !== true) ? flags.comment : '';

  // Read the item itself rather than trusting the configured default project: a bare
  // id resolves to whatever `config --project` was last set to, and uploading the blob
  // under one project while the item lives in another is a confusing 404. The area
  // path's root IS the project name, and this call is needed for the existing
  // attachments anyway.
  const item = await wi.getWorkItem({ config, ...p });
  const fromArea = links.projectFromAreaPath((item.fields || {})['System.AreaPath']);
  const project = fromArea || p.project;
  const existing = (item.relations || [])
    .filter((r) => r.rel === 'AttachedFile')
    .map((r) => (r.attributes && r.attributes.name) || 'unknown');

  // Same warning cmdWiLink gives: with --yes there is no preview to read, so a
  // disagreement has to reach stderr or it is never reported at all.
  if (fromArea && p.project && fromArea !== p.project) {
    console.error(`note: uploading under "${fromArea}" (the item's Area path), not "${p.project}".`);
  }

  const check = wi.checkAttachment({
    fileName,
    size: stat.size,
    existingNames: existing,
    allowDuplicate: Boolean(flags['allow-duplicate']),
  });
  if (!check.ok) die(check.message);

  const preview = {
    workItem: p.id,
    project,
    projectSource: fromArea ? "the item's Area path" : 'argument/config (the item has no Area path)',
    file: filePath,
    attachAs: fileName,
    bytes: stat.size,
    comment: comment || null,
    existingAttachments: existing,
  };

  if (!writeConfirmed(flags)) {
    console.log('DRY RUN — nothing uploaded. Re-run with --yes to attach.\n');
    console.log(JSON.stringify(preview, null, 2));
    return;
  }

  // Read the bytes only once the upload is actually going to happen — a dry run of
  // a 100 MB attachment should not pull it into memory.
  const buffer = fs.readFileSync(filePath);
  const result = await wi.attachFile({ config, org: p.org, project, id: p.id, fileName, buffer, comment });

  // Azure answers with the project as a GUID, and that is the one form a comment body
  // rejects. Hand back the form that works on both surfaces so nobody has to know.
  const embedUrl = wi.attachmentEmbedUrl({
    url: result.url,
    org: p.org || config.org,
    project,
    baseUrl: config.baseUrl && config.org ? `${config.baseUrl}/${config.org}` : null,
    fileName: result.name,
  });

  if (flags.json) {
    console.log(JSON.stringify({ ...result, embedUrl }, null, 2));
    return;
  }
  const count = result.relations === null ? '' : `, ${result.relations} relation(s) on the item now`;
  console.log(`Attached "${result.name}" to #${p.id} — ${stat.size} bytes${count}.`);
  console.log(result.url);
  if (embedUrl !== result.url) {
    console.log(`\nTo show it inside a comment or a field, use this url (the one above carries the`);
    console.log(`project guid, which a comment body refuses):\n${embedUrl}`);
  }
}

// Remove an attachment from a work item. Previews unless --yes, like wi attach: the
// removal is visible to everyone on the item, and the selector is easy to get wrong.
async function cmdWiDetach(rawUrl, selector, flags, config) {
  // Same trap as wi download: --name is a global flag, so `wi detach <id> --name x`
  // would pass the strict-flag check with the selector left undefined.
  if (flags.name !== undefined) {
    die('wi detach takes the attachment as a positional, not --name:\n'
      + `  azure-connector wi detach ${rawUrl || '<wi-url|id>'} "${flags.name !== true ? flags.name : '<name>'}"`);
  }
  const p = needWorkItemUrlOrId(rawUrl, config, flags);
  const item = await wi.getWorkItem({ config, ...p });
  const relations = item.relations || [];

  const found = wi.findAttachmentRelation({ relations, selector });
  if (!found.ok) {
    if (found.reason === 'ambiguous' || found.reason === 'out-of-range' || found.reason === 'no-selector') {
      fmt.printAttachments(wi.listAttachmentsFromRelations(relations));
    }
    die(found.message);
  }

  const referencedBy = wi.fieldsReferencingAttachment({ fields: item.fields, url: found.attachment.url });
  const total = relations.filter((r) => r.rel === 'AttachedFile').length;
  const preview = {
    workItem: p.id,
    rev: item.rev,
    attachment: found.index,
    name: found.attachment.name,
    comment: found.attachment.comment || null,
    url: found.attachment.url,
    referencedByFields: referencedBy,
    attachmentsAfter: total - 1,
    purge: !!flags.purge,
  };

  // With --yes there is no preview to read, so the warning has to reach stderr.
  if (referencedBy.length) {
    console.error(`warning: ${referencedBy.join(', ')} point(s) at this attachment; `
      + 'what is shown there may stop showing once the link is gone.');
  }

  if (!writeConfirmed(flags)) {
    console.log('DRY RUN — nothing removed. Re-run with --yes to detach.\n');
    console.log(JSON.stringify(preview, null, 2));
    return;
  }

  // Org-level endpoint: the item is addressed by id, which is org-unique, so a stale
  // --project/config default cannot point the write at the wrong project.
  const result = await wi.detachAttachment({
    config, org: p.org, id: p.id, rev: item.rev, relationIndex: found.relationIndex,
  });

  // --purge: the link alone leaves the file served at its url (and in the history), which
  // does not retract a file that should never have been published (personal data, say).
  let purged = null;
  if (flags.purge) {
    try {
      purged = await wi.purgeAttachment({
        config, org: p.org, project: (item.fields || {})['System.TeamProject'], url: found.attachment.url,
      });
    } catch (err) {
      die(`Removed "${found.attachment.name}" from #${p.id} (rev ${result.rev}), but the file was NOT deleted `
        + `and is still served at its url:\n${err.message}`);
    }
    if (purged.served) {
      die(`Removed "${found.attachment.name}" from #${p.id} (rev ${result.rev}); Azure accepted the delete, `
        + 'but the file is still served at its url.');
    }
  }

  if (flags.json) {
    console.log(JSON.stringify({ ...preview, rev: result.rev, attachmentsAfter: result.remaining,
      purged: purged ? !purged.served : false }, null, 2));
    return;
  }
  const left = result.remaining === null ? '' : ` ${result.remaining} attachment(s) left.`;
  console.log(`Removed "${found.attachment.name}" from #${p.id} (rev ${result.rev}).${left}`);
  console.log(purged
    ? 'The file was deleted for good: its url no longer serves it, history included.'
    : 'The file itself stays in the item\'s history and at its url (--purge deletes it).');
}

async function cmdWiDownload(rawUrl, selector, flags, config) {
  // `name` is a valid flag globally (wi attach takes it), so the strict-flag check no
  // longer catches `wi download <id> --name "x.pdf"` — and that spelling is the obvious
  // wrong guess here, because the selector is positional. Left alone, --name would
  // swallow the file name, `selector` would be undefined, and an item with exactly one
  // attachment would silently download a DIFFERENT file and exit 0.
  if (flags.name !== undefined) {
    die('wi download takes the attachment as a positional, not --name:\n'
      + `  azure-connector wi download ${rawUrl || '<wi-url|id>'} "${flags.name !== true ? flags.name : '<name>'}"`);
  }
  const p = needWorkItemUrlOrId(rawUrl, config, flags);
  const attachments = await wi.listAttachments({ config, ...p });
  if (!attachments.length) die('No attachments on this work item.');

  let attachment;
  if (!selector) {
    if (attachments.length === 1) {
      attachment = attachments[0];
    } else {
      fmt.printAttachments(attachments);
      die('Multiple attachments — specify index (1-based) or name as 3rd argument.');
    }
  } else if (/^\d+$/.test(selector)) {
    const idx = parseInt(selector, 10) - 1;
    if (idx < 0 || idx >= attachments.length) die(`Index out of range. Valid: 1–${attachments.length}`);
    attachment = attachments[idx];
  } else {
    attachment = attachments.find((a) => a.name === selector);
    if (!attachment) die(`Attachment "${selector}" not found.`);
  }

  const outDir = flags.out || '.';
  const { buffer, fileName } = await wi.downloadAttachment({ config, url: attachment.url });
  const outPath = path.join(outDir, fileName !== 'attachment' ? fileName : attachment.name);
  fs.writeFileSync(outPath, buffer);
  console.log(`Downloaded: ${outPath} (${buffer.length} bytes)`);
}

// ── Wiki commands ──────────────────────────────────────────────────────────

async function cmdWikiList(flags, config) {
  const project = flags.project;
  if (!project) die('Missing --project <project> argument.');
  const org = flags.org || config.org;
  const data = await request(`${config.baseUrl}/${org}/${encodeURIComponent(project)}/_apis/wiki/wikis?api-version=7.1`, { pat: config.pat });
  const wikis = (data && data.value) || [];
  if (!wikis.length) {
    console.log(`No wikis found in project ${project}.`);
    return;
  }
  wikis.forEach((w) => {
    console.log(`${w.name} (id=${w.id}, type=${w.type})`);
    console.log(`  url: ${w.url}`);
    if (w.remoteUrl) console.log(`  remoteUrl: ${w.remoteUrl}`);
    if (w.versions && w.versions.length) console.log(`  versions: ${w.versions.map((v) => v.version).join(', ')}`);
  });
}

async function cmdWikiPages(flags, config) {
  const project = flags.project;
  const wiki = flags.wiki;
  if (!project) die('Missing --project <project> argument.');
  if (!wiki) die('Missing --wiki <wikiIdOrName> argument.');
  const org = flags.org || config.org;
  const data = await request(`${config.baseUrl}/${org}/${encodeURIComponent(project)}/_apis/wiki/wikis/${encodeURIComponent(wiki)}/pages?api-version=7.1&recursionLevel=full`, { pat: config.pat });
  const pages = (data && data.subPages) || [];
  if (!pages.length) {
    console.log(`No pages found in wiki ${wiki}.`);
    return;
  }
  function print(page, indent = '') {
    console.log(`${indent}- ${page.path} (id=${page.id}, order=${page.order || 0})`);
    (page.subPages || []).forEach((p) => print(p, indent + '  '));
  }
  pages.forEach((p) => print(p));
}

async function cmdWikiGet(flags, config) {
  const project = flags.project;
  const wiki = flags.wiki;
  if (!project) die('Missing --project <project> argument.');
  if (!wiki) die('Missing --wiki <wikiIdOrName> argument.');
  if (!flags.page) die('Missing --page <pagePath> argument.');
  let page;
  try { page = demangleMsysArg(flags.page, '--page'); } catch (e) { die(e.message); }
  const org = flags.org || config.org;
  const data = await request(`${config.baseUrl}/${org}/${encodeURIComponent(project)}/_apis/wiki/wikis/${encodeURIComponent(wiki)}/pages?path=${encodeURIComponent(page)}&api-version=7.1&includeContent=true`, { pat: config.pat });
  console.log(`# ${data.path}`);
  console.log(`url: ${data.remoteUrl || data.url}`);
  console.log('---');
  console.log(data.content || '(no content)');
}

// ── build / pipeline commands ────────────────────────────────────────────────

// Resolve the project from --project, AZURE_PROJECT, or the configured default.
function needProject(flags, config) {
  const project = (flags.project && flags.project !== true)
    ? flags.project
    : (config.project || null);
  if (!project) die(
    'This command requires a project. Pass --project "<project>" (e.g. Platform), ' +
    'set AZURE_PROJECT, or run: azure-connector config --project "<project>"'
  );
  return project;
}

// Shared filter resolution for build list/last/rerun.
async function resolveBuildFilters(flags, config, project, org) {
  const definitionId = await build.resolveDefinitionId(config, project, flags.definition, org);
  const branch = flags.branch;
  const repo = (flags.repo && flags.repo !== true) ? flags.repo : null;
  const top = (flags.top && flags.top !== true) ? parseInt(flags.top, 10) : 10;
  let builds = await build.listBuilds(config, project, { branch, definitionId, top: repo ? Math.max(top, 50) : top, org });
  // The Build API has no repo filter, so narrow client-side by repository name.
  if (repo) builds = builds.filter((b) => b.repository && b.repository.name && b.repository.name.toLowerCase() === repo.toLowerCase());
  return builds.slice(0, top);
}

async function cmdBuildList(flags, config) {
  const org = flags.org || config.org;
  const project = needProject(flags, config);
  const webBase = `${config.baseUrl}/${org}/${encodeURIComponent(project)}`;
  const builds = await resolveBuildFilters(flags, config, project, org);
  if (!builds.length) { console.log('No builds found for the given filters.'); return; }
  if (flags.json) { console.log(JSON.stringify(builds.map((b) => build.summarizeBuild(b, webBase)), null, 2)); return; }
  builds.forEach((b) => {
    const s = build.summarizeBuild(b, webBase);
    console.log(`#${s.id}  ${s.buildNumber}  [${s.definition}]  ${s.status}/${s.result || '-'}  ${s.branch}  @${s.sourceVersion}  ${s.queueTime}`);
  });
}

async function cmdBuildLast(flags, config) {
  const org = flags.org || config.org;
  const project = needProject(flags, config);
  const webBase = `${config.baseUrl}/${org}/${encodeURIComponent(project)}`;
  const builds = await resolveBuildFilters(flags, config, project, org);
  if (!builds.length) { console.log('No builds found for the given filters.'); return; }
  console.log(JSON.stringify(build.summarizeBuild(builds[0], webBase), null, 2));
}

// Re-run a build with the SAME config/variables. Accepts an explicit <buildId>,
// or resolves the latest build matching --branch/--definition/--repo filters.
// Write op: previews by default; pass --yes to actually queue.
async function cmdBuildRerun(buildIdArg, flags, config) {
  const org = flags.org || config.org;
  const project = needProject(flags, config);
  const webBase = `${config.baseUrl}/${org}/${encodeURIComponent(project)}`;

  let source;
  if (buildIdArg && /^\d+$/.test(buildIdArg)) {
    source = await build.getBuild(config, project, parseInt(buildIdArg, 10), org);
  } else {
    const builds = await resolveBuildFilters(flags, config, project, org);
    if (!builds.length) die('No build found to re-run for the given filters. Pass a <buildId> or adjust --branch/--definition/--repo.');
    source = await build.getBuild(config, project, builds[0].id, org); // full object (parameters/templateParameters)
  }

  const payload = build.buildRerunPayload(source, { branch: flags.branch });
  const preview = {
    reRunningFrom: { id: source.id, buildNumber: source.buildNumber, definition: source.definition && source.definition.name },
    willQueue: payload,
  };

  if (!writeConfirmed(flags)) {
    console.log('DRY RUN — no build queued. Re-run with --yes to queue.\n');
    console.log(JSON.stringify(preview, null, 2));
    return;
  }

  const res = await build.queueBuild(config, project, payload, org);
  console.log('Build queued.\n');
  console.log(JSON.stringify(build.summarizeBuild(res, webBase), null, 2));
  if (flags.wait) await waitAndReport(res.id, flags, config, project, org, webBase);
}

// Queue a FRESH run of a pipeline on a branch (the "Run pipeline" button), with the
// pipeline's own defaults. Needs no earlier build on the branch, unlike `build rerun`.
// Write op: previews by default; pass --yes to queue; --wait then follows it to the end.
async function cmdBuildQueue(flags, config) {
  const org = flags.org || config.org;
  const project = needProject(flags, config);
  const webBase = `${config.baseUrl}/${org}/${encodeURIComponent(project)}`;
  if (!flags.definition || flags.definition === true) die('build queue needs --definition <id|name>.');
  if (!flags.branch || flags.branch === true) die('build queue needs --branch <name> (e.g. main, releases/rc/2026_1).');
  const definitionId = await build.resolveDefinitionId(config, project, flags.definition, org);
  const payload = build.buildQueuePayload({ definitionId, branch: flags.branch });

  if (!writeConfirmed(flags)) {
    console.log('DRY RUN — no build queued. Re-run with --yes to queue.\n');
    console.log(JSON.stringify({ project, willQueue: payload }, null, 2));
    return;
  }

  const res = await build.queueBuild(config, project, payload, org);
  console.log('Build queued.\n');
  console.log(JSON.stringify(build.summarizeBuild(res, webBase), null, 2));
  if (flags.wait) await waitAndReport(res.id, flags, config, project, org, webBase);
}

// Follow a build until it completes. Exit 0 only on result "succeeded".
async function cmdBuildWait(buildIdArg, flags, config) {
  const org = flags.org || config.org;
  const project = needProject(flags, config);
  const webBase = `${config.baseUrl}/${org}/${encodeURIComponent(project)}`;
  if (!buildIdArg || !/^\d+$/.test(buildIdArg)) die('build wait needs a numeric <buildId>.');
  await waitAndReport(parseInt(buildIdArg, 10), flags, config, project, org, webBase);
}

// Cancel one or more builds. Write op: previews by default; --yes cancels.
// --stages also cancels every stage that has not completed — even on a build that is
// already "completed". A stage or job with a custom `condition:` that has no status
// function (succeeded(), not(canceled()), always()...) is not cancelled with its build:
// its jobs already in the pool queue keep being handed to agents, sometimes hours later.
// Cancelling the stage itself is what stops them.
async function cmdBuildCancel(idArgs, flags, config) {
  const org = flags.org || config.org;
  const project = needProject(flags, config);
  let ids;
  try { ids = build.parseBuildIds(idArgs); } catch (e) { die(`build cancel: ${e.message}`); }
  if (!ids.length) die('Usage: build cancel <buildId>[,<buildId>...] --project <p> [--stages] [--yes]');
  const withStages = !!flags.stages;

  const plan = [];
  for (const id of ids) {
    const b = await build.getBuild(config, project, id, org);
    const stages = withStages ? build.openStages(await build.getTimeline(config, project, id, org)) : [];
    plan.push({ id, b, stages });
  }

  const line = ({ id, b, stages }) => {
    const st = withStages ? `  open stages: ${stages.length ? stages.map((s) => `${s.identifier}(${s.state})`).join(', ') : '—'}` : '';
    return `#${id}  ${b.buildNumber}  [${b.definition && b.definition.name}]  ${b.status}/${b.result || '-'}${st}`;
  };

  if (!writeConfirmed(flags)) {
    console.log(`DRY RUN — nothing cancelled. Re-run with --yes to cancel${withStages ? ' the builds and their open stages' : ''}.\n`);
    plan.forEach((p) => console.log(line(p)));
    if (!withStages) console.log('\nTip: add --stages when a cancelled build keeps running jobs (stage with a custom condition).');
    return;
  }

  let failed = 0;
  for (const p of plan) {
    console.log(line(p));
    if (p.b.status !== 'completed') {
      try {
        const res = await build.cancelBuild(config, project, p.id, org);
        console.log(`  build: ${res && res.status ? res.status : 'cancel requested'}`);
      } catch (e) { failed++; console.log(`  build: FAILED ${String(e.message).split('\n')[0]}`); }
    } else {
      console.log('  build: already completed');
    }
    for (const s of p.stages) {
      try {
        await build.cancelStage(config, project, p.id, s.identifier, org);
        console.log(`  stage ${s.identifier}: cancel requested`);
      } catch (e) { failed++; console.log(`  stage ${s.identifier}: FAILED ${String(e.message).split('\n')[0]}`); }
    }
  }
  if (failed) { process.stderr.write(`build cancel: ${failed} request(s) failed\n`); process.exitCode = 1; }
}

// Read-only view of an agent pool: jobs running (agent, since when) and the queue in
// the order the pool hands jobs out, with position, pipeline and owning build. A job
// whose build is already completed or cancelling is flagged "ghost".
async function cmdPoolQueue(flags, config) {
  const org = flags.org || config.org;
  if (!org) die('No org configured. Pass --org, set AZURE_ORG, or configure a profile.');
  let highlight = new Set();
  if (flags.builds && flags.builds !== true) {
    try { highlight = new Set(build.parseBuildIds([flags.builds])); } catch (e) { die(`pool queue --builds: ${e.message}`); }
  }
  const p = await pool.resolvePool(config, flagValue(flags.pool), org);
  const jobs = await pool.listJobRequests(config, p.id, org);
  const ownerStatus = await pool.ownerStatuses(config, jobs, org);
  const { running, queued } = pool.summarizeQueue(jobs, { ownerStatus, highlight });

  if (flags.json) {
    console.log(JSON.stringify({ pool: { id: p.id, name: p.name, size: p.size }, running, queued }, null, 2));
    return;
  }
  const tag = (r) => `${r.ghost ? '  GHOST (build ' + r.ownerStatus + ')' : ''}${r.mine ? '  <== yours' : ''}`;
  console.log(`Pool "${p.name}" (id ${p.id}, ${p.size != null ? p.size + ' agents' : 'size ?'})`);
  console.log(`\nRunning (${running.length}):`);
  running.forEach((r) => console.log(`  ${r.agent || '?'}  since ${r.assignTime}  [${r.definition}]  build ${r.buildId}${tag(r)}`));
  console.log(`\nQueued (${queued.length}), in the order the pool hands them out:`);
  queued.forEach((r) => console.log(`  ${String(r.position).padStart(3)}  ${r.queueTime}  [${r.definition}]  build ${r.buildId}${tag(r)}`));
  const ghosts = [...running, ...queued].filter((r) => r.ghost).length;
  if (ghosts) console.log(`\n${ghosts} ghost job(s): their builds are already completed/cancelling. Stop them with: build cancel <ids> --project <p> --stages --yes`);
  if (highlight.size) {
    const mine = queued.filter((r) => r.mine);
    console.log(mine.length ? `\nYour builds in the queue: ${mine.map((r) => `${r.buildId}@${r.position}`).join(', ')}` : '\nNone of --builds is waiting in this queue.');
  }
}

async function waitAndReport(id, flags, config, project, org, webBase) {
  const minutes = flagValue(flags.timeout) != null ? Number(flags.timeout) : 60;
  if (!Number.isFinite(minutes) || minutes <= 0) die('--timeout takes a number of minutes greater than 0.');
  let last = '';
  const { build: b, timedOut } = await build.waitForBuild(id, {
    get: (bid) => build.getBuild(config, project, bid, org),
    timeoutMs: minutes * 60000,
    onTick: (cur) => {
      const s = `${cur.status}${cur.result ? '/' + cur.result : ''}`;
      if (s !== last) { process.stderr.write(`build ${id} (${cur.buildNumber}): ${s}\n`); last = s; }
    },
  });
  console.log(`\nBuild ${timedOut ? 'still running after ' + minutes + ' min' : 'finished'}.\n`);
  console.log(JSON.stringify(build.summarizeBuild(b, webBase), null, 2));
  if (timedOut || !build.buildSucceeded(b)) {
    process.stderr.write(`build ${id}: ${timedOut ? 'timed out waiting' : 'result ' + b.result}\n`);
    process.exitCode = 1;
  }
}

// ── misc / generic commands ──────────────────────────────────────────────────

// Verify auth and reachability: list the projects the PAT can see in the org.
async function cmdWhoami(config) {
  if (!config.org) die('No org configured. Pass --org, set AZURE_ORG, or configure a profile.');
  const data = await request(`${config.baseUrl}/${config.org}/_apis/projects?api-version=7.1`, { pat: config.pat });
  const names = ((data && data.value) || []).map((p) => p.name);
  console.log(`auth OK  org=${config.org}  profile=${config.profileName}  project=${config.project || '(none)'}`);
  console.log(`projects: ${names.join(', ') || '—'}`);
}

// Raw REST passthrough. A path (e.g. "/Platform/_apis/git/repositories") is appended
// to the org base; a full https:// URL is used as-is. api-version=7.1 is added
// unless the URL already carries one. Body: inline JSON or @file.
/**
 * Pure: the Content-Type `raw` sends. `--content-type` wins; otherwise a work item create or
 * update (POST /_apis/wit/workitems/$Type or %24Type, PATCH /_apis/wit/workitems/<id>) gets
 * application/json-patch+json, which Azure demands there and refuses plain JSON for.
 * Everything else — sub-resources like /workitems/<id>/comments included — stays application/json.
 */
function rawContentType(method, url, override) {
  if (override && override !== true) return String(override);
  const m = String(method || '').toUpperCase();
  const pathOnly = String(url || '').split('?')[0];
  if ((m === 'PATCH' || m === 'POST') && /\/_apis\/wit\/workitems\/(\d+|(?:\$|%24)[^/]+)\/?$/i.test(pathOnly)) {
    return 'application/json-patch+json';
  }
  return 'application/json';
}

// A response `raw` may print. Anything else (image/*, application/octet-stream, zip,
// pdf…) is bytes: decoded as UTF-8 for printing, every invalid byte becomes U+FFFD and the
// file is corrupt (a PNG starts ef bf bd 50 4e 47 instead of 89 50 4e 47). With no
// content-type at all, the bytes decide: text only if they are valid UTF-8.
function isTextContentType(contentType, buffer) {
  const t = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (!t) return !buffer || Buffer.from(buffer.toString('utf8'), 'utf8').equals(buffer);
  return /^text\//.test(t)
    || /^application\/(json|xml|javascript|x-www-form-urlencoded|x-yaml|yaml)$/.test(t)
    || /\+(json|xml)$/.test(t);
}

// POSTs that only read: Azure takes the query in the body. Matched on the url path, any case.
// Everything else that is not GET/HEAD/OPTIONS writes and needs --yes.
const RAW_READ_POSTS = [
  /\/_apis\/wit\/wiql\/?$/i,                                         // WIQL query
  /\/_apis\/wit\/workitemsbatch\/?$/i,                               // work items by id
  /\/_apis\/git\/repositories\/[^/]+\/(commitsbatch|itemsbatch|pullrequestquery)\/?$/i,
  /\/_apis\/search\/(code|workitem|wiki|package)searchresults\/?$/i, // almsearch.dev.azure.com
];

/** Pure: does `raw <method> <url>` only read? GET/HEAD/OPTIONS, or a POST in RAW_READ_POSTS. */
function rawIsRead(method, url) {
  const m = String(method || '').toUpperCase();
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return true;
  if (m !== 'POST') return false;
  let pathname;
  try { pathname = new URL(url).pathname; } catch { pathname = String(url).split(/[?#]/)[0]; }
  return RAW_READ_POSTS.some((re) => re.test(pathname));
}

async function cmdRaw(method, apiPath, body, config, flags = {}) {
  if (!method || method === true) die('Usage: raw <METHOD> <path|url> [json|@file] [--out <file>]');
  if (!apiPath || apiPath === true) die('Usage: raw <METHOD> <path|url> [json|@file] [--out <file>]');
  if (flags.out === true) die('--out needs a file path: raw GET <path|url> --out <file>');
  const outFile = flags.out ? String(flags.out) : null;
  if (outFile && String(method).toUpperCase() !== 'GET') {
    die(`--out works only with GET (it saves the response bytes to a file); got raw ${String(method).toUpperCase()}.`);
  }
  if (!/^https?:\/\//i.test(apiPath)) {
    try { apiPath = demangleMsysArg(apiPath, 'raw path'); } catch (e) { die(e.message); }
  }
  const m = String(method).toUpperCase();
  let url = /^https?:\/\//i.test(apiPath)
    ? apiPath
    : `${config.baseUrl}/${config.org}${apiPath.startsWith('/') ? '' : '/'}${apiPath}`;
  if (!/[?&]api-version=/i.test(url)) url += (url.includes('?') ? '&' : '?') + 'api-version=7.1';

  let payload;
  if (body && body !== true) {
    let raw = String(body);
    if (raw.startsWith('@')) {
      try { raw = fs.readFileSync(raw.slice(1), 'utf8'); }
      catch (e) { die(`Could not read body file "${raw.slice(1)}": ${e.message}`); }
    }
    try { payload = JSON.parse(raw); }
    catch (e) { die(`Body is not valid JSON: ${e.message}`); }
  }

  // --out: the bytes go to the file untouched, through the same binary path `wi download`
  // uses (retries, 401/203 and the api-version above all still apply).
  if (outFile) {
    const { buffer, headers } = await requestBinary(url, { pat: config.pat });
    fs.writeFileSync(outFile, buffer);
    console.log(`Saved ${outFile} (${buffer.length} bytes, ${headers['content-type'] || 'no content-type'})`);
    return;
  }

  const contentType = rawContentType(m, url, flags['content-type']);
  if (!rawIsRead(m, url) && !writeConfirmed(flags)) {
    const text = payload === undefined ? '' : JSON.stringify(payload, null, 2);
    if (flags.json) {
      console.log(JSON.stringify({ dryRun: true, method: m, url, contentType, body: payload === undefined ? null : payload }, null, 2));
      return;
    }
    console.log(`DRY RUN — nothing was sent. raw ${m} ${url}`);
    console.log(`  content-type: ${contentType}`);
    if (text) {
      const lines = text.split('\n');
      console.log(`  body: ${Buffer.byteLength(text)} bytes`);
      for (const l of lines.slice(0, 10)) console.log(`    ${l}`);
      if (lines.length > 10) console.log(`    … ${lines.length - 10} more line(s)`);
    } else {
      console.log('  body: none');
    }
    console.log('Re-run with --yes to send it. A wrapped command (pr …, wi …) previews and guards the same write.');
    return;
  }
  const { data, headers, buffer } = await request(url, {
    method: m, pat: config.pat, body: payload, headers: { 'Content-Type': contentType }, returnResponse: true,
  });
  if (!isTextContentType(headers['content-type'], buffer)) {
    die(`raw ${m}: the response is ${headers['content-type'] || 'binary (no content-type)'}, ${buffer.length} bytes — `
      + 'printing it as text would corrupt it, so nothing was printed.\n'
      + `  Save it with: azure-connector raw GET "${apiPath}" --out <file>\n`
      + '  For a work item attachment: azure-connector wi download <wi-url|id> <n|name>');
  }
  console.log(typeof data === 'string' ? data : JSON.stringify(data, null, 2));
}

// Create a new empty git repository in the configured (or --project) project.
async function cmdCreateRepo(name, flags, config) {
  const repoName = (name && name !== true) ? name : ((flags.repo && flags.repo !== true) ? flags.repo : null);
  const project = (flags.project && flags.project !== true) ? flags.project : config.project;
  if (!repoName) die('Usage: create-repo <name> [--project <p>]');
  if (!project) die('create-repo needs a project. Pass --project "<p>" or configure a default project.');
  if (!writeConfirmed(flags)) {
    if (flags.json) {
      console.log(JSON.stringify({ dryRun: true, name: repoName, project, org: config.org }, null, 2));
      return;
    }
    console.log(`DRY RUN — nothing was created. Would create repo "${repoName}" in project "${project}" (org ${config.org}).`);
    console.log('Re-run with --yes to create it.');
    return;
  }
  const created = await request(
    `${config.baseUrl}/${config.org}/${encodeURIComponent(project)}/_apis/git/repositories?api-version=7.1`,
    { method: 'POST', pat: config.pat, body: { name: repoName } }
  );
  // --json prints the created repository alone, so the output parses.
  if (flags.json) { console.log(JSON.stringify(created, null, 2)); return; }
  console.log(`Created repo "${created.name}"  id=${created.id}`);
  console.log(`Remote: ${created.remoteUrl || created.webUrl || '—'}`);
}

// ── router ─────────────────────────────────────────────────────────────────

// ── measurement commands (read-only) ─────────────────────────────────────────

// Resolve --ids: a comma list, or @file containing ids separated by any whitespace
// or commas (so a WIQL dump, one id per line, can be piped straight in).
function readIdList(raw) {
  if (!raw || raw === true) return [];
  let text = String(raw);
  if (text.startsWith('@')) {
    const file = text.slice(1);
    try { text = fs.readFileSync(file, 'utf8'); }
    catch (e) { die(`Could not read ids file "${file}": ${e.message}`); }
  }
  return text.split(/[\s,]+/).map((s) => s.trim()).filter((s) => /^\d+$/.test(s));
}

async function cmdWiUpdates(rawUrl, flags, config) {
  if (Array.isArray(flags.field)) die('wi updates takes one --field <ref>; it was given more than once.');
  const field = (flags.field && flags.field !== true) ? flags.field : 'System.State';
  const now = new Date();
  const bulkIds = readIdList(flags.ids);

  // Bulk mode: one row per transition across many items. This is the shape the
  // board-level questions need ("how many items entered state X, and when").
  if (bulkIds.length) {
    const project = (flags.project && flags.project !== true) ? flags.project : config.project;
    if (!project) die('--ids needs a project. Pass --project "<p>" or configure a default project.');

    const rows = [];
    for (const id of bulkIds) {
      let updates;
      try {
        updates = await wi.getWorkItemUpdates({ config, org: config.org, project, id });
      } catch (e) {
        process.stderr.write(`azure-connector: work item ${id} failed: ${e.message}\n`);
        continue;
      }
      for (const c of wi.extractFieldChanges(updates, field)) rows.push({ id: Number(id), ...c });
    }

    if (flags.json) { console.log(JSON.stringify(rows, null, 2)); return; }
    console.log(['id', 'at', 'from', 'to', 'by'].join('\t'));
    for (const r of rows) console.log([r.id, r.at || '', r.from, r.to, r.by].join('\t'));
    process.stderr.write(`\n${rows.length} transition(s) of ${field} across ${bulkIds.length} work item(s).\n`);
    return;
  }

  const p = needWorkItemUrlOrId(rawUrl, config, flags);
  const updates = await wi.getWorkItemUpdates({ config, ...p });

  if (flags['all-fields']) {
    // Every field every revision touched — the discovery mode, for finding which
    // field actually carries the signal before measuring it.
    const rows = [];
    for (const u of updates) {
      for (const [ref, ch] of Object.entries(u.fields || {})) {
        if (!ch || ch.oldValue === ch.newValue) continue;
        rows.push({ rev: u.rev, field: ref, from: ch.oldValue, to: ch.newValue, by: (u.revisedBy || {}).displayName || '' });
      }
    }
    // Long text in the history comes back cut at 8192 characters; say so instead of
    // letting a cut value pass for the whole one.
    const cut = (v) => verify.looksHistoryCut(v);
    for (const r of rows) if (cut(r.from) || cut(r.to)) r.historyCut = true;
    if (flags.json) { console.log(JSON.stringify(rows, null, 2)); return; }
    const mark = (v) => `${String(v ?? '')}${cut(v) ? ' [cut at 8192 chars by the history]' : ''}`;
    for (const r of rows) console.log(`r${r.rev}\t${r.field}\t${mark(r.from)} → ${mark(r.to)}\t${r.by}`);
    if (rows.some((r) => r.historyCut)) {
      process.stderr.write(`\nSome values are cut at ${verify.HISTORY_TEXT_LIMIT} characters: the revision history keeps no more. The current value is whole (wi field).\n`);
    }
    return;
  }

  const changes = wi.extractFieldChanges(updates, field);

  if (flags.entered && flags.entered !== true) {
    const state = flags.entered;
    const out = { id: p.id, state, first: wi.firstEntry(changes, state), last: wi.lastEntry(changes, state) };
    if (flags.json) { console.log(JSON.stringify(out, null, 2)); return; }
    console.log(`#${out.id}  entered "${state}"  first=${out.first || '(never)'}  last=${out.last || '(never)'}`);
    return;
  }

  if (flags['time-in-state']) {
    const spans = wi.timeInState(changes, now);
    if (flags.json) { console.log(JSON.stringify(spans, null, 2)); return; }
    console.log(`Time in each ${field} value for #${p.id}:`);
    for (const s of spans) {
      console.log(`  ${String(s.state).padEnd(28)} ${String(s.days).padStart(8)} d  ${s.enteredAt.slice(0, 16)} → ${s.open ? '(still open)' : s.leftAt.slice(0, 16)}`);
    }
    return;
  }

  if (flags.json) { console.log(JSON.stringify(changes, null, 2)); return; }
  if (!changes.length) { console.log(`No ${field} transitions on #${p.id}.`); return; }
  console.log(`${changes.length} ${field} transition(s) on #${p.id}:`);
  for (const c of changes) {
    console.log(`  ${(c.at || '(undated)').slice(0, 16)}  ${String(c.from || '(new)').padEnd(24)} → ${String(c.to).padEnd(24)} ${c.by}`);
  }
}

async function cmdWiRelations(rawUrl, flags, config) {
  const wanted = (flags.type && flags.type !== true)
    ? String(flags.type).toLowerCase().split(',').map((s) => s.trim()).filter(Boolean)
    : null;
  const keep = (rels) => (wanted ? rels.filter((r) => wanted.includes(r.kind)) : rels);

  const bulkIds = readIdList(flags.ids);

  // Bulk mode: one row per relation across many items — the first step of any
  // ticket→code measurement (work item → linked PRs → files).
  if (bulkIds.length) {
    const project = (flags.project && flags.project !== true) ? flags.project : config.project;
    if (!project) die('--ids needs a project. Pass --project "<p>" or configure a default project.');

    const items = await wi.getWorkItemsRelationsBatch({ config, org: config.org, project, ids: bulkIds });
    const returned = new Set(items.map((it) => it.id));
    for (const id of bulkIds) {
      if (!returned.has(Number(id))) {
        process.stderr.write(`azure-connector: work item ${id} not returned (deleted, or in another project).\n`);
      }
    }
    const rows = [];
    for (const it of items) {
      for (const r of keep(wi.normalizeRelations(it))) rows.push({ id: it.id, ...r });
    }

    if (flags.json) { console.log(JSON.stringify(rows, null, 2)); return; }
    console.log(['id', 'kind', 'target', 'repoId', 'name'].join('\t'));
    for (const r of rows) console.log([r.id, r.kind, r.target, r.repoId || '', r.name || ''].join('\t'));
    process.stderr.write(`\n${rows.length} relation(s) across ${items.length} work item(s).\n`);
    return;
  }

  const p = needWorkItemUrlOrId(rawUrl, config, flags);
  const item = await wi.getWorkItem({ config, ...p });
  const rels = keep(wi.normalizeRelations(item));
  if (flags.json) { console.log(JSON.stringify(rels, null, 2)); return; }
  if (!rels.length) { console.log(`No ${wanted ? wanted.join(',') + ' ' : ''}relation(s) on #${p.id}.`); return; }
  console.log(`${rels.length} relation(s) on #${p.id}:`);
  const names = await resolveRepoNames(rels, config, p, flags);
  for (const r of rels) {
    const repo = r.repoId ? (names.get(r.repoId) || r.repoId) : null;
    const extra = (repo ? `  repo=${repo}` : '') + (r.name ? `  (${r.name})` : '');
    console.log(`  ${String(r.kind).padEnd(12)} ${r.target}${extra}`);
  }
}

// An artifact link carries the repository GUID, not its name, so unpicking a PR
// family means mapping GUIDs first — and a guessed --project turns into a misleading
// TF401019 ("does not exist") on the next call. getRepo() takes a name OR an id, and
// an id needs no project, which is the point: the project is what is being asked.
// Results are cached on disk because these mappings never change.
async function resolveRepoNames(rels, config, p, flags = {}) {
  const out = new Map();
  const ids = [...new Set(rels.map((r) => r.repoId).filter((id) => id && /^[0-9a-f-]{36}$/i.test(id)))];
  if (!ids.length || flags['no-resolve']) return out;
  const cache = loadRepoCache();
  let dirty = false;
  for (const id of ids) {
    if (cache[id]) { out.set(id, cache[id]); continue; }
    try {
      const repo = await repoLib.getRepo({ config, org: p.org, project: p.project, repo: id });
      const label = repo.project?.name ? `${repo.project.name}/${repo.name}` : repo.name;
      if (label) { out.set(id, label); cache[id] = label; dirty = true; }
    } catch { /* foreign org, deleted repo, or no permission — show the GUID */ }
  }
  if (dirty) saveRepoCache(cache);
  return out;
}

// os.homedir() knows each OS's home (USERPROFILE, HOME, the passwd entry); never the cwd.
function repoCachePath() {
  return path.join(os.homedir(), '.azure-connector-repos.json');
}

function loadRepoCache() {
  try { return JSON.parse(fs.readFileSync(repoCachePath(), 'utf8')); } catch { return {}; }
}

function saveRepoCache(cache) {
  try { fs.writeFileSync(repoCachePath(), JSON.stringify(cache, null, 2)); } catch { /* cache is an optimisation */ }
}

async function cmdSprints(project, flags, config) {
  const proj = (project && project !== true) ? project
    : ((flags.project && flags.project !== true) ? flags.project : config.project);
  if (!proj) die('Usage: sprints <project> [--team <t>] [--filter <pattern>] [--depth <n>] [--current] [--json]');

  const team = (flags.team && flags.team !== true) ? flags.team : null;
  let rows;
  if (team) {
    rows = iterationLib.flattenTeamIterations(
      await iterationLib.getTeamIterations({ config, org: config.org, project: proj, team })
    );
  } else {
    const depth = (flags.depth && flags.depth !== true) ? parseInt(flags.depth, 10) : 4;
    rows = iterationLib.flattenIterationTree(
      await iterationLib.getIterationTree({ config, org: config.org, project: proj, depth })
    );
  }

  if (flags.filter) rows = iterationLib.filterIterations(rows, flags.filter);
  if (flags.current) rows = iterationLib.currentIteration(rows, new Date());

  if (flags.json) { console.log(JSON.stringify(rows, null, 2)); return; }
  console.log(`${rows.length} iteration(s) in "${proj}"${team ? ` for team "${team}"` : ''}:`);
  for (const r of rows) {
    console.log(`  ${r.path.padEnd(48)} ${(r.start || '(undated)').padEnd(12)} ${r.finish || ''}`);
  }
}

async function cmdPrTimeline(rawUrl, flags, config) {
  const now = new Date();
  const repoFlag = (flags.repo && flags.repo !== true) ? flags.repo : null;

  // Repo mode: review health across many PRs. The per-PR view cannot show that a
  // PR was completed with nobody voting on it — only the population can.
  if (repoFlag) {
    const org = (flags.org && flags.org !== true) ? flags.org : config.org;
    const project = (flags.project && flags.project !== true) ? flags.project : config.project;
    if (!org || !project) die('pr timeline --repo needs --project "<p>" (or a configured default project).');

    const status = (flags.status && flags.status !== true) ? flags.status : 'all';
    const top = (flags.top && flags.top !== true) ? parseInt(flags.top, 10) : 50;
    const listed = await pr.listPullRequests({ config, org, project, repo: repoFlag, status, top });
    const prs = (listed && listed.value) || [];

    const summaries = [];
    for (const p of prs) {
      const threads = await pr.getComments({ config, org, project, repo: repoFlag, prId: p.pullRequestId });
      summaries.push(pr.summarizePrTimeline(p, threads, now));
    }
    const health = pr.reviewHealth(summaries);

    if (flags.json) { console.log(JSON.stringify({ health, prs: summaries }, null, 2)); return; }

    console.log(`${summaries.length} PR(s) [${status}] in ${project}/${repoFlag}\n`);
    console.log(['PR', 'AUTHOR', 'CREATED', 'AGE d', '1st VOTE d', 'STATUS', 'VOTES'].join('\t'));
    for (const s of summaries.sort((a, b) => (a.created < b.created ? 1 : -1))) {
      const votes = s.votes.length ? s.votes.map((v) => `${v.who.split(' ')[0]}:${v.vote}`).join(' ') : '— none —';
      console.log([
        `#${s.id}`, s.author.slice(0, 18), String(s.created).slice(0, 10),
        s.ageDays, s.daysToFirstVote === null ? '—' : s.daysToFirstVote,
        s.open ? 'active' : s.status, votes,
      ].join('\t'));
    }
    console.log(`\nmedian age ${health.medianAgeDays} d   max ${health.maxAgeDays} d   median days-to-first-vote ${health.medianDaysToFirstVote === null ? '—' : health.medianDaysToFirstVote}`);
    console.log(`merged/closed with NO vote: ${health.noVote.length} of ${health.total} (${Math.round(health.noVoteRatio * 100)}%)  ${health.noVote.map((id) => '#' + id).join(' ')}`);
    console.log('\nby author:');
    for (const [who, a] of Object.entries(health.byAuthor)) {
      console.log(`  ${who.padEnd(24)} n=${String(a.n).padStart(3)}  median ${String(a.medianAgeDays).padStart(6)} d  max ${String(a.maxAgeDays).padStart(6)} d  no-vote ${a.noVote}`);
    }
    return;
  }

  const p = needPrUrlOrId(rawUrl, config, flags);
  const data = await pr.getPullRequest({ config, ...p });
  const threads = await pr.getComments({ config, ...p });
  const s = pr.summarizePrTimeline(data, threads, now);

  if (flags.json) { console.log(JSON.stringify(s, null, 2)); return; }
  console.log(`PR #${s.id} — ${s.title}`);
  console.log(`author ${s.author}   status ${s.status}${s.isDraft ? ' (draft)' : ''}   age ${s.ageDays} d\n`);
  console.log(`  ${String(s.created).slice(0, 16)}  created`);
  if (s.publishedAt) console.log(`  ${String(s.publishedAt).slice(0, 16)}  published (left draft)`);
  for (const v of s.votes) {
    console.log(`  ${String(v.at).slice(0, 16)}  ${v.who} → ${v.vote} (${pr.voteLabel(v.vote)})`);
  }
  if (s.closed) console.log(`  ${String(s.closed).slice(0, 16)}  ${s.status}`);
  console.log('');
  if (s.noVote) console.log('  ⚠ no reviewer ever voted on this PR.');
  else console.log(`  first vote after ${s.daysToFirstVote} d (${s.firstVote.who})`);
}

async function cmdRepoList(flags, config) {
  const project = (flags.project && flags.project !== true) ? flags.project : config.project;
  const data = await repoLib.listRepos({ config, org: config.org, project });
  const rows = ((data && data.value) || []).map(repoLib.summarizeRepo);
  if (flags.json) { console.log(JSON.stringify(rows, null, 2)); return; }
  console.log(`${rows.length} repo(s)${project ? ` in "${project}"` : ` in org "${config.org}"`}:`);
  for (const r of rows.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    console.log(`  ${r.name.padEnd(34)} ${String(r.defaultBranch || '—').padEnd(20)} ${r.isDisabled ? '(disabled) ' : ''}${r.id}`);
  }
}

async function cmdRepoGet(rawRepo, flags, config) {
  const parsed = rawRepo && rawRepo !== true ? parseUrl(rawRepo) : null;
  const org = parsed ? parsed.org : config.org;
  const project = parsed ? parsed.project
    : ((flags.project && flags.project !== true) ? flags.project : config.project);
  const name = parsed ? parsed.repo
    : ((rawRepo && rawRepo !== true) ? rawRepo : (flags.repo && flags.repo !== true ? flags.repo : null));
  if (!project || !name) die('Usage: repo get <name|repo-url> [--project <p>]');

  const r = repoLib.summarizeRepo(await repoLib.getRepo({ config, org, project, repo: name }));
  if (flags.json) { console.log(JSON.stringify(r, null, 2)); return; }
  console.log(`${r.name}  (${r.project})`);
  console.log(`  id             ${r.id}`);
  console.log(`  defaultBranch  ${r.defaultBranch || '—'}`);
  console.log(`  size           ${r.size === null ? '—' : r.size} bytes`);
  console.log(`  disabled       ${r.isDisabled}`);
  console.log(`  remoteUrl      ${r.remoteUrl || '—'}`);
  console.log(`  webUrl         ${r.webUrl || '—'}`);
}

async function cmdRepoRefs(rawRepo, flags, config) {
  const parsed = rawRepo && rawRepo !== true ? parseUrl(rawRepo) : null;
  const org = parsed ? parsed.org : config.org;
  const project = parsed ? parsed.project
    : ((flags.project && flags.project !== true) ? flags.project : config.project);
  const name = parsed ? parsed.repo
    : ((rawRepo && rawRepo !== true) ? rawRepo : (flags.repo && flags.repo !== true ? flags.repo : null));
  if (!project || !name) die('Usage: repo refs <name|repo-url> [--filter heads/<branch>] [--project <p>]');

  const filter = (flags.filter && flags.filter !== true) ? flags.filter : undefined;
  const data = await repoLib.listRefs({ config, org, project, repo: name, filter });
  const refs = (data && data.value) || [];
  if (flags.json) { console.log(JSON.stringify(refs, null, 2)); return; }
  console.log(`${refs.length} ref(s) in ${project}/${name}${filter ? ` matching "${filter}"` : ''}:`);
  for (const r of refs) {
    console.log(`  ${repoLib.shortBranch(r.name).padEnd(48)} ${String(r.objectId || '').slice(0, 8)}  ${(r.creator || {}).displayName || ''}`);
  }
}

function printHelp() {
  console.log(`
azure-connector — Azure DevOps CLI

Usage:
  azure-connector config [--pat <token>] [--org <org>] [--project <p>] [--repo <r>] [--base-url <url>] [--pat-valid-to <YYYY-MM-DD>] [--pat-name "<name>"] [--pat-warn-days <n>]
  azure-connector pat check        # validate the PAT (connectionData) + show name/expiry/days-left
  azure-connector whoami [--profile <name>]                       # verify auth; print the org + visible projects
  azure-connector raw <METHOD> <path|url> [<json>|@<file>] [--content-type <t>] [--out <file>] [--yes] [--dry-run] [--json]   # raw REST call (path appended to the org base; api-version added; work item create/PATCH sent as json-patch+json)
                                   # GET/HEAD/OPTIONS and read-only POSTs (wiql, workitemsbatch, commitsbatch, itemsbatch, pullrequestquery,
                                   # *searchresults) run at once; any other method previews unless --yes (--json: the preview as JSON)
                                   # --out (GET only) saves the response bytes to <file> and prints path, size and type;
                                   # without it a binary response (image/*, octet-stream, zip, pdf...) exits 1 and prints nothing
  azure-connector create-repo <name> [--project <p>] [--yes] [--json]   # create an empty git repository; previews unless --yes
  azure-connector sprints <project> [--team <t>] [--filter <pattern>] [--depth <n>] [--current] [--json]   # iterations + their start/finish dates (alias: iterations)

  azure-connector repo list [--project <p>] [--json]                          # every repo, with id + default branch
  azure-connector repo get  <name|repo-url> [--project <p>] [--json]          # id, defaultBranch, size, clone urls
  azure-connector repo refs <name|repo-url> [--filter heads/<b>] [--json]     # list refs; empty result = branch does not exist

  azure-connector pr get           <pr-url|pr-id> [--project <p>] [--repo <r>] [--full] [--json]   # always lists linked work items; --full adds votes + thread counts
  azure-connector pr link          <pr-url|pr-id> [--wi <id> | --no-wi]          # print the canonical Markdown reference line (project read from the PR, never assumed)
  azure-connector pr list          <repo-url> | --project <p> --repo <r> [--status active|completed|abandoned|all] [--target <branch>] [--top <n>] [--since <YYYY-MM-DD>] [--json]
  azure-connector pr create        <repo-url|pr-create-url> --title "<t>" [--source <branch>] [--target <branch>] [--desc "<text>"|--desc-file <path>|--body-file <path>] [--work-items 65019,123] [--draft] [--attach-images] [--dry-run]
                                   # writes without --yes; --dry-run previews. Description max 4000 chars; a work-item link that fails exits 1 (the PR exists)
                                   # an active PR for the same source → target is named and nothing is created (Azure allows one)
                                   # --attach-images: a description with ![alt](./local.png) is checked before the create, then each image
                                   # is uploaded to the new PR and linked; without the flag such a description is refused
  azure-connector pr diff          <pr-url|pr-id> [--full]               # unified diff of every changed file; --full (alias --content) dumps whole file contents instead; --patch is accepted (the default)
  azure-connector pr comments      <pr-url|pr-id> [--json]                          # threads + replies; --json = thread id, status, file:line, comments (author name only, no e-mail)
  azure-connector pr comment       <pr-url> --body-file <path> [--file <path> --line <n>] [--dry-run] [--no-validate] [--attach-images]   # Markdown file; inline text is not supported
                                   # inline anchor is validated against the PR's latest iteration (path casing auto-corrected, phantom lines rejected); --dry-run previews without posting
  azure-connector pr reply         <pr-url> <threadId> --body-file <path> [--comment <n>] [--attach-images] [--dry-run]  # Markdown file; inline text is not supported
  azure-connector pr reply         <pr-url> --batch <manifest.json> [--expect-head <sha>] [--yes]   # previews unless --yes (--dry-run = the same preview)
                                   # answer several threads: every thread checked to be on THIS PR, every body file read, the head checked,
                                   # before the first post; manifest = [{ thread, bodyFile, status?, comment? }] or { expectHead, replies: [...] }
  azure-connector pr edit-comment  <pr-url> <threadId> --body-file <path> [--comment <n>] [--append] [--attach-images] [--dry-run]  # Markdown file; inline text is not supported
                                   # --append adds the file to the END of the current text (one blank line between) instead of replacing it; default comment 1
  azure-connector pr set-desc      <pr-url> [--body-file <path>] [--base-file <path>] [--title "<text>"] [--target <branch>] [--attach-images] [--dry-run]   # update PR description/title/target branch in place (target must exist; --base-file = the description you edited, refused if the live one moved)
                                   # --attach-images: a body with ![alt](./local.png) uploads each image to the PR and links it;
                                   # without the flag such a body is refused (Azure would show a broken image)
  azure-connector pr attachments   <pr-url|pr-id> [--json]                          # list PR attachments (name, date, author, url)
  azure-connector pr attach        <pr-url|pr-id> <file> [--name <n>] [--yes] [--json]   # attach a file to the PR; previews unless --yes;
                                   # prints the url + a ready ![name](url) line; same name + same content is reused, different content refused
  azure-connector pr abandon       <pr-url|pr-id> [--yes]                            # set PR status to abandoned (branches remain); previews unless --yes;
                                   # a completed PR is refused; read back after the write
  azure-connector pr complete      <pr-url|pr-id> [--strategy noFastForward|squash|rebase|rebaseMerge] [--delete-source-branch] [--transition-work-items]
                                   [--message-file <path>] [--bypass "<reason>" [--force] | --auto] [--expect-head <sha>] [--yes]
                                   # previews votes + pending policies without --yes; --bypass skips policies (needs permission), --auto arms auto-complete
                                   # --bypass over a rejection or "waiting for author" vote is refused unless --force
  azure-connector pr vote          <pr-url|pr-id> <10|5|0|-5|-10|approve|approve-with-suggestions|reset|wait-for-author|reject> [--expect-head <sha>] [--yes]
                                   # sets YOUR vote (the PAT's identity); previews unless --yes; read back after the write; 0 clears the vote
  azure-connector pr delete-thread <pr-url|pr-id> <threadId> [--comment <n>] [--yes]   # delete one of YOUR comments (default 1), then close the thread
                                   # previews the comment unless --yes; refuses another person's comment and a failed delete stops before the close
  azure-connector pr close-thread  <pr-url|pr-id> <threadId> [--yes]                # = thread-status <thread> closed: previews unless --yes, read back after the write
                                   # reply, edit-comment, close-thread, thread-status and delete-thread refuse a thread that is not on this PR
  azure-connector pr thread-status <pr-url|pr-id> <threadId> <active|fixed|wontFix|closed|byDesign|pending> [--yes]
                                   # previews unless --yes; refuses a thread that is not on this PR; read back after the write
  azure-connector pr timeline     <pr-url> [--json]                                    # created → published → each vote → completed, with day deltas
  azure-connector pr timeline      --repo <r> [--project <p>] [--status all|active|completed] [--top <n>] [--json]
                                   # review health for a whole repo: age, days-to-first-vote, and PRs merged with NO vote

  azure-connector wi get         <wi-url>
  azure-connector wi link        <wi-url|id> [--no-type]                   # print the canonical Markdown reference line (project read from the Area path)
  azure-connector wi missing     <wi-url|id> [--type <wit>] [--all] [--json]   # form fields the item leaves empty (placeholders like "." or "n/a" listed apart)
  azure-connector wi search      [<title-term>|--title-contains <t>] --project <p> [--type <t>] [--state <s>] [--wiql "<q>"] [--fields a,b] [--json]   # WIQL search; auto-paginates batch fetch
  azure-connector wi layout      <wi-url> [--type <wit>]                   # map form labels -> field reference names, in the item's own project; marks HIDDEN controls
  azure-connector wi fields      <wi-url> [--all] [--filter <substr>]      # list field reference names + values (empty fields are omitted by the API)
  azure-connector wi field       <wi-url> <fieldRef>                       # print one field's raw value (e.g. for an edit round-trip)
  azure-connector wi set-field   <wi-url> <fieldRef> [--body-file <path>] [--attach-images] [--allow-empty] [--allow-hidden] [--verify | --against <file>] [--force] [--dry-run]
                                   # set a field the item's form shows (hidden/absent long text refused); --verify refuses a rewrite that drops a fact of the
                                   # live value (--against: of a baseline file); a broken generated block or text shaped like personal data is refused; --force overrides
  azure-connector wi comments    <wi-url> [--ids] [--raw]                  # --ids lists comment IDs (newest first); --raw dumps raw HTML
  azure-connector wi comment     <wi-url> --body-file <path> [--html|--markdown] [--attach-images] [--field <ref>] [--as-comment] [--mention creator,assignee,<email>] [--dry-run]   # Markdown or HTML (--html) file; --mention adds real @mentions (notifies); if the WI has long-form custom fields (a "Root Cause" control, etc.) it lists them and stops; --field <ref> routes the body into that field (with every wi set-field check: form placement, generated blocks, personal data, render), --as-comment posts anyway
  azure-connector wi edit-comment <wi-url> <commentId> --body-file <path> [--html|--markdown] [--attach-images] [--mention ...] [--dry-run]   # Markdown or HTML (--html) file; inline text is not supported
                                   # --dry-run (comment and edit-comment): every check, the comment cap, pictures planned but not uploaded; nothing written
                                   # --attach-images: each local picture (<img src="./x.png"> or ![](./x.png)) is attached to
                                   # the item and the src points at it (a same-bytes attachment is reused); without it a Markdown
                                   # picture is inlined as base64 and an HTML one is refused
                                   # --html stores the file as written; --markdown converts it; neither: a body that starts AND ends
                                   # with a tag (closing, void like <img>, or self-closing) is HTML, one that does not start with a tag
                                   # is Markdown, and one that starts with a tag but is not clean HTML is refused (pick a flag).
                                   # A body sent as HTML that comes back with its tags escaped exits 1 (the write happened; fix with --html).
  azure-connector wi delete-comment <wi-url> <commentId> [--yes]   # delete one of YOUR comments (id via wi comments --ids); previews unless --yes
  azure-connector wi set-state   <wi-url> "<state>" [--field <Ref>=<value>]... [--dry-run]   # e.g. "In Progress", "Done"; --field fills what the transition requires in the same PATCH
  azure-connector wi set-estimate <wi-url> <hours> [--no-preflight] [--dry-run]   # opens a task: OriginalEstimate + RemainingWork (never CompletedWork); type fields checked, preflighted
  azure-connector wi complete    <wi-url> --hours <n> [--state "Done"] [--assignee <email>] [--no-preflight] [--dry-run] # CompletedWork = n, RemainingWork = 0 (left empty when the board rejects a value there, e.g. a Done that keeps it empty); the state changes only with --state; always one PATCH, preflighted (a type without CompletedWork is refused)
  azure-connector wi link-pr    <wi-url> <pr-url|pr-id> [--yes]   # link an existing PR to the work item; previews unless --yes; an existing link is left alone
  azure-connector wi add-link    <wi-url|id> <target-url|id> [--type related|parent|child|predecessor|successor|duplicate|duplicate-of] [--comment "<t>"] [--yes]
                                 # link two work items (default: related); skips an existing identical link; dry-run unless --yes
                                 # parent/child inside one backlog level (Bug under a PBI…) is refused: --allow-same-level, --team <t>
  azure-connector wi relink      <wi-url|id> <target-url|id> --to <related|parent|child|…> [--type <current>] [--comment "<t>"] [--yes]
                                 # turn one link into another type (e.g. parent → related), one PATCH pinned to the revision read; dry-run unless --yes
  azure-connector wi unlink      <wi-url|id> <target-url|id> [--type <current>] [--yes]
                                 # remove one link between two work items; --type picks it when there are several; dry-run unless --yes
  azure-connector wi create      --project <p> --type "<Work Item Type>" --title "<t>" [--body-file <path>] [--from-markdown] [--activity <name>]
                                 [--area "<path>"] [--iteration "<path>"] [--assignee <email>] [--parent <id>] [--yes]
                                 [--body-field <Ref>] [--field <Ref>=<value>]... [--no-validate] [--no-preflight]
                                 # creates ANY type (Product Backlog Item, Bug, Feature…); dry-run unless --yes
                                 # --field (repeatable) sets any other field, picklist values checked; --body-field picks the field of --body-file
                                 # the preview runs Azure's rules with validateOnly (creates nothing) and names any required field missing
                                 # --parent on the same backlog level (Bug under a PBI…) is refused: --allow-same-level, --team <t>; same on create-task(s)
  azure-connector wi create-task <parent-url> "<title>" [--estimate <hours>] [--desc "<text>"] [--assignee <email>|--unassigned] [--area "<path>"] [--iteration "<path>"] [--activity <name>] [--field <Ref>=<v>]... [--yes]   # previews unless --yes
  azure-connector wi create-tasks <parent-url> --plan <file.json> [--assignee <email>|--unassigned] [--area "<path>"] [--iteration "<path>"] [--activity <name>] [--field <Ref>=<v>]... [--yes]   # every Task of the plan; previews unless --yes
  azure-connector wi attachments <wi-url>
  azure-connector wi attach      <wi-url> <file> [--name <n>] [--comment "<text>"] [--allow-duplicate] [--yes] [--json]
                                   # upload a local file and link it; DRY RUN unless --yes. --name renames it on the item; a name already on the item is refused (Azure would keep both)
  azure-connector wi detach      <wi-url> <index|name> [--purge] [--yes] [--json]
                                   # remove an attachment from the item; DRY RUN unless --yes. The file stays in the item's history
  azure-connector wi download    <wi-url> [<index|name>] [--out <dir>]
  azure-connector wi updates     <wi-url> [--field <ref>] [--all-fields] [--time-in-state] [--entered "<State>"] [--json]   # alias: wi history
                                   # how the item MOVED (default field: System.State). The work item itself only carries its current state.
  azure-connector wi updates     --ids <a,b,c|@file> --project <p> [--field <ref>] [--json]   # bulk: one TSV row per transition, across many items
  azure-connector wi relations   <wi-url|id> [--type pr,commit,parent,child,related,attachment,hyperlink,branch,build] [--no-resolve] [--json]   # typed links, vstfs URLs decoded (pr/commit ids usable directly); --no-resolve keeps repo GUIDs
  azure-connector wi relations   --ids <a,b,c|@file> --project <p> [--type pr] [--json]   # bulk: one TSV row per relation (200 ids per API call) — step 1 of ticket→code

  azure-connector wiki list --project <project> [--org <org>]          # list wikis in a project
  azure-connector wiki pages --project <project> --wiki <wikiIdOrName> [--org <org>]  # list wiki pages
  azure-connector wiki get --project <project> --wiki <wikiIdOrName> --page <path> [--org <org>]  # get page content (markdown)

  azure-connector build list  --project <p> [--branch <b>] [--definition <id|name>] [--repo <r>] [--top <n>] [--json]  # recent builds, newest first
  azure-connector build last  --project <p> [--branch <b>] [--definition <id|name>] [--repo <r>]                       # most-recent build (full detail + variables)
  azure-connector build rerun [<buildId>] --project <p> [--branch <b>] [--definition <id|name>] [--repo <r>] [--yes] [--wait] [--timeout <min>]   # re-queue a build with the SAME config/variables
                                   # generic across pipelines: replays the build's parameters + templateParameters (empty for pipelines without variables)
                                   # without <buildId>, re-runs the latest build matching the filters; previews by default, --yes to queue; --branch re-runs the same config on another ref
                                   # --wait follows the new build to the end (exit 1 unless it succeeds)
  azure-connector build queue --project <p> --definition <id|name> --branch <b> [--yes] [--wait] [--timeout <min>]  # queue a FRESH run of a pipeline on a branch (pipeline defaults)
                                   # needs no earlier build on the branch; previews by default, --yes to queue
  azure-connector build wait <buildId> --project <p> [--timeout <min>]   # wait until the build completes; exit 0 only on "succeeded" (default timeout 60 min)
  azure-connector build cancel <buildId>[,<buildId>...] --project <p> [--stages] [--yes]   # cancel builds; previews by default, --yes to cancel
                                   # --stages also cancels every stage not yet completed, even on a build already "completed":
                                   # a stage/job whose custom condition has no status function (succeeded(), not(canceled()), always())
                                   # is NOT cancelled with its build, and its jobs already queued in the pool keep running on agents
  azure-connector pool queue [--pool <id|name>] [--builds <id,id>] [--json]   # read-only: jobs running (agent, since) and the queue in hand-out order
                                   # default pool: "Azure Pipelines"; --builds marks the position of your builds; a job whose build is
                                   # already completed/cancelling is flagged GHOST (stop it with build cancel --stages)


Flags on every command:
  --profile <name> / --org <org> / --project <p> / --repo <r>   pick the org, and the project/repo a bare id belongs to
  An unknown or misspelled flag exits 1 before anything runs (with a "did you mean" hint); --no-strict-flags
  turns that into a warning, for unattended pipelines only. A command marked "previews unless --yes" writes nothing
  without --yes, and --dry-run wins over --yes; one that lists [--dry-run] writes unless you pass it.
  --yes is accepted by every command. With AZURE_CONNECTOR_REQUIRE_YES=1 (or "requireYes": true in the config)
  the [--dry-run] writes preview too unless --yes.

Configuration (in priority order):
  1. Env vars: AZURE_PAT, AZURE_ORG, AZURE_PROJECT, AZURE_REPO, AZURE_BASE_URL, AZURE_PROFILE, AZURE_PAT_VALID_TO, AZURE_PAT_NAME, AZURE_PAT_WARN_DAYS, AZURE_PREFLIGHT
     AZURE_MAX_RETRIES (default 3) retries 408/409/429/5xx and transient network errors; 0 turns retries off
     AZURE_CONNECTOR_REQUIRE_YES=1 every write previews unless --yes (wins over "requireYes" in the config file)
  2. Config file: ~/.azure-connector.json  (override path with AZURE_CONFIG_FILE)
  3. Default baseUrl=https://dev.azure.com

Profiles (multi-org — a PAT is scoped to one Azure DevOps org):
  Add a "profiles" map + optional "defaultProfile" to ~/.azure-connector.json:
    { "defaultProfile": "contoso",
      "profiles": {
        "contoso":  { "org": "contoso", "project": "Platform", "pat": "..." },
        "other":    { "org": "other-org", "patEnv": "AZURE_PAT_OTHER" } } }
  A single top-level { pat, org, ... } (no "profiles") behaves exactly as one profile.
  Selection: --profile <name>  >  a URL's org  >  AZURE_PROFILE  >  defaultProfile  >  the top-level config.
  "patEnv" names an env var to read the PAT from at runtime, so no secret sits on disk.

PAT expiry:
  A warning is printed (stderr) on every run within --pat-warn-days (default 30) of expiry.
  A PAT without token-management scope can't read its own expiry via the API, so the date is
  tracked locally; when you rotate the PAT, update it:
    azure-connector config --pat <new> --pat-valid-to <YYYY-MM-DD>
  Set AZURE_PREFLIGHT=1 to network-validate the PAT before each command.

Examples:
  azure-connector config --pat <token> --org <org> --pat-valid-to <YYYY-MM-DD>
  azure-connector whoami
  azure-connector pr get https://dev.azure.com/contoso/Platform/_git/Platform/pullrequest/123
  azure-connector pr comment https://dev.azure.com/.../pullrequest/123 --body-file ./review.md
  azure-connector pr reply https://dev.azure.com/.../pullrequest/123 42 --body-file ./reply.md
  azure-connector pr edit-comment https://dev.azure.com/.../pullrequest/123 42 --body-file ./review.md
  azure-connector wi get https://dev.azure.com/contoso/Platform/_workitems/edit/62576
  azure-connector wi comment https://dev.azure.com/.../edit/62576 --body-file ./comment.md
  azure-connector wi attachments https://dev.azure.com/.../edit/62576
  azure-connector wi download https://dev.azure.com/.../edit/62576 1 --out /tmp
  azure-connector build last  --project Platform --branch features/1234-new-widget --definition web-ui
  azure-connector build rerun --project Platform --branch features/1234-new-widget --definition web-ui          # preview
  azure-connector build rerun --project Platform --branch features/1234-new-widget --definition web-ui --yes    # queue it
  azure-connector build rerun 40587 --project Platform --yes                                                          # re-run a specific build id

Comment file formats:
  PR comments  — Markdown file (headers, lists, bold, code blocks work).
  WI comments  — Markdown or HTML file: --markdown converts it, --html stores it as written; neither: detected (see wi comment).
`);
}

async function main() {
  const { args, flags } = parseArgs(process.argv.slice(2));

  if (!args.length || flags.help || flags.h) {
    printHelp();
    process.exit(0);
  }

  const [group, sub, arg1, arg2, arg3] = args;
  checkUnknownFlags(flags, knownFlagsFor(group, sub));
  checkJsonSupported(flags, group, sub);

  if (group === 'config') {
    await cmdConfig(args.slice(1), flags);
    return;
  }

  // Resolve the active profile: an explicit --profile wins, else the org parsed
  // from the command's URL argument (so any org's URL auto-selects its PAT), else
  // AZURE_PROFILE / defaultProfile / the top-level config. A single-PAT setup has
  // no `profiles` block and falls through to the top-level config.
  const urlOrg = (() => {
    for (const a of [arg1, arg2]) {
      if (a && a !== true) {
        const u = parseUrl(a);
        if (u && u.org) return u.org;
      }
    }
    return undefined;
  })();
  const flagProfile = (flags.profile && flags.profile !== true) ? flags.profile : undefined;
  const config = loadConfig({ urlOrg, flagProfile });
  requirePat(config);

  // Zero-network, always-on heads-up when the PAT is near (or past) its expiry.
  // Goes to stderr so it never pollutes JSON/stdout consumed by other tools.
  warnIfExpiring(config);

  if (group === 'pat') {
    if (sub === 'check' || !sub) return cmdPatCheck(config);
    die(`Unknown pat subcommand: ${sub}. Try: pat check`);
  }

  // Strict mode (AZURE_CONNECTOR_REQUIRE_YES / "requireYes"): the writes that otherwise run at
  // once preview unless --yes. The rest already need --yes; outside strict mode --yes is accepted
  // by every command and changes nothing here, so a caller can always pass it.
  if (config.requireYes && DRY_RUN_WRITES.has(`${group} ${sub}`) && !flags.yes && !flags['dry-run']) {
    flags['dry-run'] = true;
    console.error('-- requireYes is on (AZURE_CONNECTOR_REQUIRE_YES or "requireYes" in the config): preview only. Re-run with --yes to write.');
  }

  if (group === 'whoami') return cmdWhoami(config);
  if (group === 'raw') return cmdRaw(sub, arg1, arg2, config, flags);
  if (group === 'create-repo') return cmdCreateRepo(sub, flags, config);
  if (group === 'sprints' || group === 'iterations') return cmdSprints(sub, flags, config);

  if (group === 'repo') {
    if (!sub) { printHelp(); die('Missing repo subcommand.'); }
    if (sub === 'list') return cmdRepoList(flags, config);
    if (sub === 'get')  return cmdRepoGet(arg1, flags, config);
    if (sub === 'refs') return cmdRepoRefs(arg1, flags, config);
    printHelp();
    die(`Unknown repo subcommand: ${sub}`);
  }

  // Opt-in network pre-flight: validate the PAT before running the real command.
  // Off by default (adds a round-trip); a failed real call already reports auth
  // errors clearly. Enable with AZURE_PREFLIGHT=1.
  if (process.env.AZURE_PREFLIGHT && !['config'].includes(group)) {
    try {
      await validatePat(config);
    } catch (err) {
      die(err.message);
    }
  }

  if (group === 'pr') {
    if (!sub) { printHelp(); die('Missing pr subcommand.'); }
    if (sub === 'get')           return cmdPrGet(arg1, config, flags);
    if (sub === 'list')          return cmdPrList(arg1, flags, config);
    if (sub === 'create')        return cmdPrCreate(arg1, flags, config);
    if (sub === 'diff')          return cmdPrDiff(arg1, config, flags);
    if (sub === 'comments')      return cmdPrComments(arg1, config, flags);
    if (sub === 'link')          return cmdPrLink(arg1, flags, config);
    if (sub === 'comment')       return cmdPrComment(arg1, arg2, flags, config);
    if (sub === 'reply')         return cmdPrReply(arg1, arg2, arg3, flags, config);
    if (sub === 'edit-comment')  return cmdPrEditComment(arg1, arg2, arg3, flags, config);
    if (sub === 'set-desc')      return cmdPrSetDesc(arg1, arg2, flags, config);
    if (sub === 'abandon')       return cmdPrAbandon(arg1, config, flags);
    if (sub === 'complete')      return cmdPrComplete(arg1, flags, config);
    if (sub === 'vote')          return cmdPrVote(arg1, arg2, flags, config);
    if (sub === 'delete-thread') return cmdPrDeleteThread(arg1, arg2, flags, config);
    if (sub === 'close-thread')  return cmdPrCloseThread(arg1, arg2, config, flags);
    if (sub === 'thread-status') return cmdPrThreadStatus(arg1, arg2, arg3, flags, config);
    if (sub === 'attachments')   return cmdPrAttachments(arg1, config, flags);
    if (sub === 'attach')        return cmdPrAttach(arg1, arg2, flags, config);
    if (sub === 'timeline')      return cmdPrTimeline(arg1, flags, config);
    die(`Unknown pr subcommand: ${sub}`);
  }

  if (group === 'wi') {
    if (!sub) { printHelp(); die('Missing wi subcommand.'); }
    if (sub === 'get')         return cmdWiGet(arg1, config, flags);
    if (sub === 'search')      return cmdWiSearch(arg1, flags, config);
    if (sub === 'fields')      return cmdWiFields(arg1, flags, config);
    if (sub === 'field')       return cmdWiField(arg1, arg2, config, flags);
    if (sub === 'set-field')   return cmdWiSetField(arg1, arg2, arg3, flags, config);
    if (sub === 'layout')      return cmdWiLayout(arg1, flags, config);
    if (sub === 'comments')    return cmdWiComments(arg1, flags, config);
    if (sub === 'comment')     return cmdWiComment(arg1, arg2, flags, config);
    if (sub === 'edit-comment') return cmdWiEditComment(arg1, arg2, arg3, flags, config);
    if (sub === 'delete-comment') return cmdWiDeleteComment(arg1, arg2, config, flags);
    if (sub === 'set-state')   return cmdWiSetState(arg1, arg2, config, flags);
    if (sub === 'link-pr')     return cmdWiLinkPr(arg1, arg2, config, flags);
    if (sub === 'add-link')    return cmdWiAddLink(arg1, arg2, flags, config);
    if (sub === 'relink')      return cmdWiReplaceLink('relink', arg1, arg2, flags, config);
    if (sub === 'unlink')      return cmdWiReplaceLink('unlink', arg1, arg2, flags, config);
    if (sub === 'create') return cmdWiCreate(flags, config);
    if (sub === 'create-task') return cmdWiCreateTask(arg1, arg2, flags, config);
    if (sub === 'create-tasks') return cmdWiCreateTasks(arg1, flags, config);
    if (sub === 'set-estimate') return cmdWiSetEstimate(arg1, arg2, config, flags);
    if (sub === 'attachments') return cmdWiAttachments(arg1, config, flags);
    if (sub === 'attach')      return cmdWiAttach(arg1, arg2, flags, config);
    if (sub === 'detach')      return cmdWiDetach(arg1, arg2, flags, config);
    if (sub === 'download')    return cmdWiDownload(arg1, arg2, flags, config);
    if (sub === 'updates' || sub === 'history') return cmdWiUpdates(arg1, flags, config);
    if (sub === 'relations') return cmdWiRelations(arg1, flags, config);
    if (sub === 'link')        return cmdWiLink(arg1, flags, config);
    if (sub === 'missing')     return cmdWiMissing(arg1, flags, config);
    if (sub === 'complete')    return cmdWiComplete(arg1, flags, config);
    die(`Unknown wi subcommand: ${sub}`);
  }

  if (group === 'wiki') {
    if (!sub) { printHelp(); die('Missing wiki subcommand.'); }
    if (sub === 'list') return cmdWikiList(flags, config);
    if (sub === 'pages') return cmdWikiPages(flags, config);
    if (sub === 'get') return cmdWikiGet(flags, config);
    die(`Unknown wiki subcommand: ${sub}`);
  }

  if (group === 'build') {
    if (!sub) { printHelp(); die('Missing build subcommand.'); }
    if (sub === 'list')  return cmdBuildList(flags, config);
    if (sub === 'last')  return cmdBuildLast(flags, config);
    if (sub === 'rerun') return cmdBuildRerun(arg1, flags, config);
    if (sub === 'queue') return cmdBuildQueue(flags, config);
    if (sub === 'wait')  return cmdBuildWait(arg1, flags, config);
    if (sub === 'cancel') return cmdBuildCancel(args.slice(2), flags, config);
    die(`Unknown build subcommand: ${sub}. Try: build list | build last | build rerun | build queue | build wait | build cancel`);
  }

  if (group === 'pool') {
    if (!sub) { printHelp(); die('Missing pool subcommand.'); }
    if (sub === 'queue') return cmdPoolQueue(flags, config);
    die(`Unknown pool subcommand: ${sub}. Try: pool queue`);
  }

  die(`Unknown command: ${group}. Run azure-connector --help for usage.`);
}

// Run the CLI only when invoked directly; when required by tests, just expose the
// pure helpers below.
if (require.main === module) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}

module.exports = { parseArgs, writeConfirmed, rawIsRead, RAW_READ_POSTS, DRY_RUN_WRITES, knownFlagsFor, withWorkItemProject, normalizeAzureRepoPath, demangleMsysArg, unescapeDescription, needPrUrlOrId, needWorkItemUrlOrId, supportsJson, JSON_COMMANDS, rawContentType, isTextContentType };
