'use strict';

// Unit tests for azure-connector's pure helpers. No Azure, no PAT.
// Two transport tests drive request() against a throwaway 127.0.0.1 server on an
// ephemeral port — the only way to assert that a Buffer body leaves as bytes.
// Run: node --test   (from the azure-connector dir)

const { test } = require('node:test');
const assert = require('node:assert');

const { parseArgs, normalizeAzureRepoPath, demangleMsysArg } = require('../index.js');
const { parseUrl } = require('../lib/config');
const { buildThreadBody } = require('../lib/pr');
const { normalizeBranchRef, buildRerunPayload, summarizeBuild } = require('../lib/build');
const {
  markdownToHtml, markdownToFieldHtml, assertRenderableFieldValue,
  attachmentUploadUrl, attachmentRelation, checkAttachment, attachFile, ATTACHMENT_MAX_BYTES,
  listAttachmentsFromRelations, findAttachmentRelation, fieldsReferencingAttachment, detachOps, detachAttachment, purgeAttachment,
  commentFingerprint, assertCommentLength, COMMENT_MAX_CHARS, embedLocalImages, attachmentEmbedUrl,
  addComment, editComment,
} = require('../lib/workitem');
const { request } = require('../lib/api');
const http = require('node:http');

// ── parseArgs ────────────────────────────────────────────────────────────────
test('parseArgs: separates positionals, valued flags, and boolean flags', () => {
  const { args, flags } = parseArgs(['pr', 'comment', 'url', '--body-file', 'x.md', '--line', '42', '--dry-run']);
  assert.deepStrictEqual(args, ['pr', 'comment', 'url']);
  assert.strictEqual(flags['body-file'], 'x.md');
  assert.strictEqual(flags.line, '42');
  assert.strictEqual(flags['dry-run'], true); // trailing boolean flag
});

test('parseArgs: a flag followed by another flag is boolean', () => {
  const { flags } = parseArgs(['--json', '--top', '5']);
  assert.strictEqual(flags.json, true);
  assert.strictEqual(flags.top, '5');
});

// ── normalizeAzureRepoPath (MSYS de-mangling) ─────────────────────────────────
test('normalizeAzureRepoPath: clean repo path passes through', () => {
  assert.strictEqual(normalizeAzureRepoPath('/SCH/Path/File.cs'), '/SCH/Path/File.cs');
});

test('normalizeAzureRepoPath: slash-less path gets a leading slash', () => {
  assert.strictEqual(normalizeAzureRepoPath('SCH/File.cs'), '/SCH/File.cs');
});

test('normalizeAzureRepoPath: backslashes become forward slashes', () => {
  assert.strictEqual(normalizeAzureRepoPath('\\SCH\\File.cs'), '/SCH/File.cs');
});

test('normalizeAzureRepoPath: strips the MSYS-prepended Git root', () => {
  const saved = process.env.EXEPATH;
  process.env.EXEPATH = 'C:/Program Files/Git/usr/bin';
  try {
    assert.strictEqual(
      normalizeAzureRepoPath('C:/Program Files/Git/SCH/File.cs'),
      '/SCH/File.cs'
    );
  } finally {
    if (saved === undefined) delete process.env.EXEPATH; else process.env.EXEPATH = saved;
  }
});

// ── demangleMsysArg (raw path, wiki --page) ───────────────────────────────────
function withExePath(value, fn) {
  const saved = process.env.EXEPATH;
  if (value === undefined) delete process.env.EXEPATH; else process.env.EXEPATH = value;
  try { return fn(); } finally {
    if (saved === undefined) delete process.env.EXEPATH; else process.env.EXEPATH = saved;
  }
}

test('demangleMsysArg: a clean API path and a slash-less one pass untouched', () => {
  assert.strictEqual(demangleMsysArg('/Proj/_apis/git/repositories?$top=1', 'raw path'), '/Proj/_apis/git/repositories?$top=1');
  assert.strictEqual(demangleMsysArg('Proj/_apis/projects', 'raw path'), 'Proj/_apis/projects');
});

test('demangleMsysArg: the Git root MSYS prepended is stripped, query string kept', () => {
  withExePath('C:\\Program Files\\Git\\bin', () => {
    assert.strictEqual(
      demangleMsysArg('C:/Program Files/Git/Proj/_apis/git/pullrequests/7?api-version=7.1', 'raw path'),
      '/Proj/_apis/git/pullrequests/7?api-version=7.1'
    );
  });
});

test('demangleMsysArg: an unrecoverable drive path is refused with the fix, not sent', () => {
  withExePath(undefined, () => {
    assert.throws(
      () => demangleMsysArg('C:/Program Files/Git/Wiki/Page', '--page'),
      /--page "C:\/Program Files\/Git\/Wiki\/Page" looks like a path Git Bash rewrote.*MSYS_NO_PATHCONV=1/
    );
  });
});

test('demangleMsysArg: a valueless flag and an empty value pass through', () => {
  assert.strictEqual(demangleMsysArg(true, '--page'), true);
  assert.strictEqual(demangleMsysArg(undefined, '--page'), undefined);
});

test('normalizeAzureRepoPath: null/true short-circuit', () => {
  assert.strictEqual(normalizeAzureRepoPath(null), null);
  assert.strictEqual(normalizeAzureRepoPath(true), null);
});

// ── parseUrl ──────────────────────────────────────────────────────────────────
test('parseUrl: pull request', () => {
  const p = parseUrl('https://dev.azure.com/contoso/Fabrikam/_git/Fabrikam-SVC-BILLING/pullrequest/21371');
  assert.strictEqual(p.type, 'pr');
  assert.strictEqual(p.project, 'Fabrikam');
  assert.strictEqual(p.repo, 'Fabrikam-SVC-BILLING');
  assert.strictEqual(p.prId, 21371);
});

test('parseUrl: work item', () => {
  const p = parseUrl('https://dev.azure.com/contoso/Fabrikam/_workitems/edit/65239');
  assert.strictEqual(p.type, 'workitem');
  assert.strictEqual(p.id, 65239);
});

test('parseUrl: repo url and project with encoded spaces', () => {
  const p = parseUrl('https://dev.azure.com/contoso/Contoso%20Labs/_git/Web');
  assert.strictEqual(p.type, 'repo');
  assert.strictEqual(p.project, 'Contoso Labs');
  assert.strictEqual(p.repo, 'Web');
});

test('parseUrl: garbage returns null', () => {
  assert.strictEqual(parseUrl('not a url'), null);
});

// ── buildThreadBody (inline anchor threadContext) ────────────────────────────
test('buildThreadBody: PR-level comment has no threadContext', () => {
  const t = buildThreadBody({ content: 'hi' });
  assert.strictEqual(t.threadContext, undefined);
  assert.strictEqual(t.comments[0].content, 'hi');
});

test('buildThreadBody: right side anchors on rightFileStart/End', () => {
  const t = buildThreadBody({ content: 'x', filePath: '/a.cs', lineNumber: 42, side: 'right' });
  assert.strictEqual(t.threadContext.filePath, '/a.cs');
  assert.deepStrictEqual(t.threadContext.rightFileStart, { line: 42, offset: 1 });
  assert.deepStrictEqual(t.threadContext.rightFileEnd, { line: 42, offset: 1 });
  assert.strictEqual(t.threadContext.leftFileStart, undefined);
});

test('buildThreadBody: left side (deleted line) anchors on leftFileStart/End', () => {
  const t = buildThreadBody({ content: 'x', filePath: '/a.cs', lineNumber: 7, side: 'left' });
  assert.deepStrictEqual(t.threadContext.leftFileStart, { line: 7, offset: 1 });
  assert.strictEqual(t.threadContext.rightFileStart, undefined);
});

test('buildThreadBody: file-level comment (no line) keeps filePath, no anchors', () => {
  const t = buildThreadBody({ content: 'x', filePath: '/a.cs' });
  assert.strictEqual(t.threadContext.filePath, '/a.cs');
  assert.strictEqual(t.threadContext.rightFileStart, undefined);
});

// ── build: normalizeBranchRef ────────────────────────────────────────────────
test('normalizeBranchRef: short branch becomes a heads ref', () => {
  assert.strictEqual(normalizeBranchRef('features/1234-new-widget'), 'refs/heads/features/1234-new-widget');
  assert.strictEqual(normalizeBranchRef('main'), 'refs/heads/main');
});

test('normalizeBranchRef: an existing ref passes through unchanged', () => {
  assert.strictEqual(normalizeBranchRef('refs/heads/main'), 'refs/heads/main');
  assert.strictEqual(normalizeBranchRef('refs/tags/v1'), 'refs/tags/v1');
});

test('normalizeBranchRef: no branch (undefined/true) yields undefined', () => {
  assert.strictEqual(normalizeBranchRef(undefined), undefined);
  assert.strictEqual(normalizeBranchRef(''), undefined);
  assert.strictEqual(normalizeBranchRef(true), undefined);
});

// ── build: buildRerunPayload (generic replay) ────────────────────────────────
test('buildRerunPayload: replays definition, branch, parameters, templateParameters', () => {
  const src = {
    id: 40587,
    definition: { id: 369, name: 'APP-UI-WEB' },
    sourceBranch: 'refs/heads/features/1234-new-widget',
    parameters: '{"clientName":"acme-retail","platformName":"android"}',
    templateParameters: { groupName: 'acme-app' },
  };
  const p = buildRerunPayload(src);
  assert.deepStrictEqual(p, {
    definition: { id: 369 },
    sourceBranch: 'refs/heads/features/1234-new-widget',
    reason: 'manual',
    parameters: '{"clientName":"acme-retail","platformName":"android"}',
    templateParameters: { groupName: 'acme-app' },
  });
});

test('buildRerunPayload: pipeline WITHOUT variables omits parameters/templateParameters', () => {
  const src = {
    id: 100,
    definition: { id: 5, name: 'Some-SVC' },
    sourceBranch: 'refs/heads/main',
    templateParameters: {}, // empty → omitted
  };
  const p = buildRerunPayload(src);
  assert.deepStrictEqual(p, {
    definition: { id: 5 },
    sourceBranch: 'refs/heads/main',
    reason: 'manual',
  });
  assert.ok(!('parameters' in p));
  assert.ok(!('templateParameters' in p));
});

test('buildRerunPayload: --branch override re-runs the same config on another ref', () => {
  const src = { definition: { id: 7 }, sourceBranch: 'refs/heads/main', parameters: '{"a":1}' };
  const p = buildRerunPayload(src, { branch: 'releases/rc/202606_1' });
  assert.strictEqual(p.sourceBranch, 'refs/heads/releases/rc/202606_1');
  assert.strictEqual(p.parameters, '{"a":1}');
});

test('buildRerunPayload: throws when the source build has no definition id', () => {
  assert.throws(() => buildRerunPayload({ sourceBranch: 'refs/heads/main' }), /definition id/);
});

// ── build: summarizeBuild ─────────────────────────────────────────────────────
test('summarizeBuild: flattens key fields, parses parameters, builds web url', () => {
  const s = summarizeBuild({
    id: 40658,
    buildNumber: '20260713.1 APP-UI-WEB',
    definition: { id: 369, name: 'APP-UI-WEB' },
    status: 'notStarted',
    sourceBranch: 'refs/heads/features/1234-new-widget',
    sourceVersion: 'eb51ec9e5e54b0f3d516ac88b71db0035b206ee2',
    parameters: '{"clientName":"acme-retail"}',
  }, 'https://dev.azure.com/contoso/Fabrikam');
  assert.strictEqual(s.id, 40658);
  assert.strictEqual(s.definition, 'APP-UI-WEB');
  assert.strictEqual(s.sourceVersion, 'eb51ec9e'); // truncated to 8
  assert.deepStrictEqual(s.parameters, { clientName: 'acme-retail' });
  assert.strictEqual(s.url, 'https://dev.azure.com/contoso/Fabrikam/_build/results?buildId=40658');
});

// ── markdownToHtml (WI comments) ─────────────────────────────────────────────
test('markdownToHtml: bold, inline code and lists', () => {
  const html = markdownToHtml('**Bold** and `code`\n\n- a\n- b');
  assert.ok(html.includes('<strong>Bold</strong>'));
  assert.ok(html.includes('<code>code</code>'));
  assert.ok(html.includes('<li>a</li>'));
  assert.ok(html.includes('<li>b</li>'));
});

test('markdownToHtml: fenced code block renders once, not double-escaped', () => {
  const html = markdownToHtml('```ts\nconst a = x > 1 && y < 2;\nline2;\n```');
  assert.ok(html.includes('<pre><code>'), 'emits real <pre><code>');
  assert.ok(!/&lt;pre/.test(html), 'does not double-escape the <pre> tag');
  assert.ok(html.includes('x &gt; 1 &amp;&amp; y &lt; 2'), 'inner code escaped exactly once');
  assert.ok(!/<p><pre>/.test(html), 'code block is not wrapped in <p>');
  assert.ok(!/CODEBLOCK/.test(html), 'no leftover placeholder marker');
  assert.ok(!/<pre>[\s\S]*<br\/>[\s\S]*<\/pre>/.test(html), 'no <br/> injected inside the block');
});

test('markdownToHtml: drops the opening-fence info string', () => {
  const html = markdownToHtml('```js\nfoo();\n```');
  assert.ok(!/>js/.test(html) && !html.includes('>js\n'), 'language token is not emitted');
  assert.ok(html.includes('foo();'));
});

// ── links ─────────────────────────────────────────────────────────────────────
const SETUP = 'https://setup.example.com/?route=releases%3Aedit-d2b4';

test('markdownToFieldHtml: a markdown link becomes an anchor, in a list item too', () => {
  const html = markdownToFieldHtml(`- **REGION-A:** [6.1.48-prod-a](${SETUP})\n- ver [o PR](https://x/pr/1).`);
  assert.ok(html.includes(`<a href="${SETUP}">6.1.48-prod-a</a>`), html);
  assert.ok(html.includes('<a href="https://x/pr/1">o PR</a>.'));
  assert.ok(!/LINK\d/.test(html), 'no leftover placeholder');
  assert.doesNotThrow(() => assertRenderableFieldValue(html), 'the write guard accepts it');
});

test('markdownToFieldHtml: inline code inside the link text renders as code', () => {
  const html = markdownToFieldHtml(`[\`6.1.48-prod-a\`](${SETUP})`);
  assert.ok(html.includes(`<a href="${SETUP}"><code>6.1.48-prod-a</code></a>`), html);
});

test('markdownToFieldHtml: an inline <a href> is kept as a tag, not escaped', () => {
  const html = markdownToFieldHtml(`- veja <a href="${SETUP}">a versão</a> antes`);
  assert.ok(html.includes(`<a href="${SETUP}">a versão</a> antes`), html);
  assert.ok(!html.includes('&lt;a'), 'the tag is not escaped into visible text');
});

test('markdownToHtml: only http(s)/mailto links; a code span example stays literal', () => {
  const js = markdownToHtml('[x](javascript:alert(1))');
  assert.ok(!js.includes('<a '), 'no anchor for a javascript: target');
  const ex = markdownToHtml('use `[texto](url)` no corpo');
  assert.ok(ex.includes('<code>[texto](url)</code>'), ex);
  assert.ok(!ex.includes('<a '));
  const label = markdownToHtml('[a <b>x</b>](https://x/1)');
  assert.ok(label.includes('<a href="https://x/1">a &lt;b&gt;x&lt;/b&gt;</a>'), 'link text is escaped');
});

// ── loadConfig profile resolution ─────────────────────────────────────────────
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../lib/config');

// Run loadConfig against a temp config file, with the AZURE_* env vars controlled.
function withConfig(fileObj, env, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azc-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(fileObj));
  const keys = ['AZURE_CONFIG_FILE', 'AZURE_PAT', 'AZURE_ORG', 'AZURE_PROJECT', 'AZURE_PROFILE', 'AZURE_PAT_OTHER'];
  const saved = {};
  for (const k of keys) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.AZURE_CONFIG_FILE = file;
  Object.assign(process.env, env || {});
  try { return fn((opts) => loadConfig(opts)); }
  finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const MULTI = {
  defaultProfile: 'work',
  profiles: {
    work: { org: 'work-org', project: 'Platform', pat: 'work-pat' },
    home: { org: 'home-org', patEnv: 'AZURE_PAT_OTHER' },
  },
};

test('loadConfig: top-level single profile is the fallback', () => {
  withConfig({ pat: 'top-pat', org: 'solo-org', project: 'P' }, {}, (load) => {
    const c = load();
    assert.strictEqual(c.pat, 'top-pat');
    assert.strictEqual(c.org, 'solo-org');
    assert.strictEqual(c.profileName, '(default)');
    assert.strictEqual(c.patSource, 'config');
  });
});

test('loadConfig: defaultProfile selected when nothing else does', () => {
  withConfig(MULTI, {}, (load) => {
    const c = load();
    assert.strictEqual(c.profileName, 'work');
    assert.strictEqual(c.pat, 'work-pat');
    assert.strictEqual(c.org, 'work-org');
  });
});

test('loadConfig: --profile wins over the default', () => {
  withConfig(MULTI, { AZURE_PAT_OTHER: 'injected' }, (load) => {
    const c = load({ flagProfile: 'home' });
    assert.strictEqual(c.profileName, 'home');
    assert.strictEqual(c.pat, 'injected'); // resolved from patEnv
    assert.strictEqual(c.org, 'home-org');
  });
});

test('loadConfig: a URL org auto-selects its profile', () => {
  withConfig(MULTI, { AZURE_PAT_OTHER: 'injected' }, (load) => {
    const c = load({ urlOrg: 'home-org' });
    assert.strictEqual(c.profileName, 'home');
    assert.strictEqual(c.pat, 'injected');
  });
});

test('loadConfig: AZURE_PROFILE selects a profile', () => {
  withConfig(MULTI, { AZURE_PROFILE: 'work' }, (load) => {
    assert.strictEqual(load().profileName, 'work');
  });
});

test('loadConfig: AZURE_PAT env overrides the resolved profile', () => {
  withConfig(MULTI, { AZURE_PAT: 'env-pat' }, (load) => {
    const c = load();
    assert.strictEqual(c.pat, 'env-pat');
    assert.strictEqual(c.patSource, 'env');
  });
});

test('loadConfig: patEnv yields empty PAT when the env var is unset', () => {
  withConfig(MULTI, {}, (load) => {
    const c = load({ flagProfile: 'home' });
    assert.strictEqual(c.pat, ''); // AZURE_PAT_OTHER not set → no secret on disk, none injected
  });
});

// ── markdownToHtml: tables, ordered lists, quotes ─────────────────────────────
test('markdownToHtml: pipe table becomes a real <table> with styled cells', () => {
  const html = markdownToHtml('| # | Scenario |\n|---|---|\n| 1 | One condition |\n| 2 | Two conditions |');
  assert.ok(html.includes('<table'), 'emits a table element');
  assert.ok(html.includes('<th style="border:1px solid #ccc;padding:6px;text-align:left">#</th>'), 'header cell is styled');
  assert.ok(html.includes('>One condition</td>'), 'body cell content preserved');
  assert.strictEqual((html.match(/<tr/g) || []).length, 3, 'one header row + two body rows');
  assert.ok(!html.includes('|---|'), 'delimiter row is consumed, not printed');
  assert.ok(!/<p>\s*\|/.test(html), 'rows are not left as literal paragraphs');
});

test('markdownToHtml: table honours column alignment and inline formatting', () => {
  const html = markdownToHtml('| a | b | c |\n|:---|:--:|---:|\n| **x** | `y` | z |');
  assert.ok(html.includes('text-align:left">a</th>'));
  assert.ok(html.includes('text-align:center">b</th>'));
  assert.ok(html.includes('text-align:right">c</th>'));
  assert.ok(html.includes('<strong>x</strong>'), 'bold works inside a cell');
  assert.ok(html.includes('<code>y</code>'), 'inline code works inside a cell');
});

test('markdownToHtml: header-only table is not torn apart by the paragraph pass', () => {
  const html = markdownToHtml('| a | b |\n|---|---|');
  assert.ok(html.startsWith('<table'), 'stays one block');
  assert.ok(!html.includes('<p>'), 'no paragraph wrapping inside the table');
  assert.ok(html.includes('</table>'));
});

test('markdownToHtml: a pipe inside inline code is not a cell separator', () => {
  const html = markdownToHtml('Text with `a|b` in the middle.');
  assert.ok(html.includes('<code>a|b</code>'), 'pipe restored inside the code span');
  assert.ok(!html.includes('[[[PIPE]]]'), 'no leftover placeholder marker');
  assert.ok(!html.includes('<table'), 'prose with a pipe is not read as a table');
});

test('markdownToHtml: asterisks inside inline code stay literal', () => {
  const html = markdownToFieldHtml('`**texto**` e `snake_case` ficam como estão.');
  assert.ok(html.includes('<code>**texto**</code>'), 'no bold inside the code span');
  assert.ok(!html.includes('<b>'), 'nothing bolded');
});

test('markdownToHtml: bold around inline code still works', () => {
  const html = markdownToFieldHtml('**veja `a*b*c` aqui** e `x`');
  assert.ok(html.includes('<b>veja <code>a*b*c</code> aqui</b>'));
  assert.ok(html.includes('<code>x</code>'));
  assert.ok(!html.includes('[[[ICODE'), 'no leftover placeholder marker');
});

test('markdownToHtml: prose containing a pipe is not read as a table', () => {
  const html = markdownToHtml('Rodar A | B para comparar.\n\nOutra linha.');
  assert.ok(!html.includes('<table'));
});

test('markdownToHtml: numbered list becomes <ol>, separate from an adjacent <ul>', () => {
  const html = markdownToHtml('1. um\n2. dois\n\n- a\n- b');
  assert.ok(html.includes('<ol>'), 'ordered list');
  assert.ok(html.includes('<li>um</li>'));
  assert.ok(html.includes('<ul>'), 'unordered list still works');
  assert.ok(html.includes('<li>a</li>'));
  assert.ok(!/<ol>[\s\S]*<li>a<\/li>[\s\S]*<\/ol>/.test(html), 'bullets do not leak into the <ol>');
});

test('markdownToHtml: block quote becomes <blockquote> without stray breaks', () => {
  const html = markdownToHtml('> Mind case 3.');
  assert.ok(html.includes('<blockquote>'));
  assert.ok(html.includes('<p>Mind case 3.</p>'));
  assert.ok(!html.includes('&gt; Mind'), 'the marker is consumed, not escaped into the text');
  assert.ok(!/<br\/>\s*<\/blockquote>/.test(html), 'no trailing <br/> inside the quote');
});

test('markdownToHtml: full HTML input is still passed through untouched', () => {
  const src = '<h2>T</h2>\n<table><tbody><tr><td>a</td></tr></tbody></table>';
  assert.strictEqual(markdownToHtml(src), src);
});

// ── markdownToFieldHtml: the 'field' profile ─────────────────────────────────
// Long-form form fields sanitize differently from comments: `style=` is dropped and
// tables render inconsistently. So the field profile must emit neither.
test('markdownToFieldHtml: emits no inline style attribute anywhere', () => {
  const html = markdownToFieldHtml('## T\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- x');
  assert.ok(!/style\s*=/.test(html), 'no style attribute survives the form, so none is written');
});

test('markdownToFieldHtml: a table becomes a list, losing no cell', () => {
  const html = markdownToFieldHtml('| | Polling | Real event |\n|---|---|---|\n| Quem dispara | timer | Service Bus |');
  assert.ok(!html.includes('<table'), 'no table element');
  assert.ok(html.includes('<ul>') && html.includes('</ul>'));
  assert.ok(html.includes('<b>Quem dispara</b>'), 'first cell is the row label');
  assert.ok(html.includes('<b>Polling</b>: timer'), 'column header labels its value');
  assert.ok(html.includes('<b>Real event</b>: Service Bus'));
});

test('markdownToFieldHtml: a non-empty first header prefixes the row label', () => {
  const html = markdownToFieldHtml('| # | Scenario |\n|---|---|\n| 1 | One condition |');
  assert.ok(html.includes('<b>#: 1</b>'), 'the first column header is not dropped');
  assert.ok(html.includes('One condition'));
});

test('markdownToFieldHtml: header-only table degrades to a line, not a torn block', () => {
  const html = markdownToFieldHtml('| a | b |\n|---|---|');
  assert.ok(html.includes('<b>a · b</b>'));
  assert.ok(!html.includes('|---|'), 'delimiter row is consumed');
});

test('markdownToFieldHtml: bold uses <b>, the tag verified to survive the form', () => {
  const html = markdownToFieldHtml('**forte**');
  assert.ok(html.includes('<b>forte</b>'));
  assert.ok(!html.includes('<strong>'));
});

test('markdownToFieldHtml: comment profile is untouched by the field profile', () => {
  const md = '| a | b |\n|---|---|\n| 1 | 2 |';
  assert.ok(markdownToHtml(md).includes('<table'), 'comments still get a real table');
  assert.ok(markdownToHtml(md).includes('style='), 'comments still get the inline styles');
});

// ── markdownToHtml: nested lists ─────────────────────────────────────────────
test('markdownToFieldHtml: an indented bullet nests under its parent instead of flattening into it', () => {
  const html = markdownToFieldHtml('- **Pai:**\n  - filho um;\n  - filho dois.\n- irmão');
  assert.ok(html.includes('<li><b>Pai:</b><ul>\n<li>filho um;</li>\n<li>filho dois.</li>\n</ul></li>'), html);
  assert.ok(html.includes('<li>irmão</li>'), 'the next top-level item is back at the top');
  assert.ok(!html.includes('- filho'), 'no marker leaks into the text');
});

test('markdownToFieldHtml: bullets nest under a numbered item, three spaces deep', () => {
  const html = markdownToFieldHtml('1. **Repo A**\n   - passo 1\n   - passo 2\n2. **Repo B**');
  assert.ok(/<ol>\n<li><b>Repo A<\/b><ul>\n<li>passo 1<\/li>\n<li>passo 2<\/li>\n<\/ul><\/li>\n<li><b>Repo B<\/b><\/li>\n<\/ol>/.test(html), html);
});

test('markdownToFieldHtml: three levels, and dedenting two levels at once', () => {
  const html = markdownToFieldHtml('- a\n  - b\n    - c\n- d');
  assert.ok(html.includes('<li>a<ul>\n<li>b<ul>\n<li>c</li>\n</ul></li>\n</ul></li>\n<li>d</li>'), html);
});

test('markdownToFieldHtml: a hard-wrapped line inside a nested item is still a continuation', () => {
  const html = markdownToFieldHtml('- pai\n  - filho que continua\n    na linha de baixo\n- outro');
  assert.ok(html.includes('<li>filho que continua na linha de baixo</li>'), html);
});

test('markdownToFieldHtml: a nested list of the other type becomes a sibling list under the same parent', () => {
  const html = markdownToFieldHtml('- pai\n  - x\n  1. y');
  assert.ok(html.includes('<li>pai<ul>\n<li>x</li>\n</ul>\n<ol>\n<li>y</li>\n</ol></li>'), html);
});

test('markdownToFieldHtml: a numbered list that continues after a heading keeps its first number', () => {
  const html = markdownToFieldHtml('1. um\n2. dois\n\n**Mais**\n\n11. onze\n    - detalhe\n12. doze');
  assert.ok(/^<ol>\n<li>um<\/li>/.test(html), 'a list starting at 1 carries no start attribute: ' + html);
  assert.ok(html.includes('<ol start="11">\n<li>onze<ul>'), html);
  assert.ok(!/<ul start=/.test(html), 'bullets never get a start');
});

test('markdownToFieldHtml: a nested numbered list keeps its own first number', () => {
  const html = markdownToFieldHtml('- pai\n  3. tres\n  4. quatro');
  assert.ok(html.includes('<li>pai<ol start="3">\n<li>tres</li>'), html);
});

test('markdownToHtml: nested list in a comment gets no <br/> between an item and its sub-list', () => {
  const html = markdownToHtml('- pai\n  - filho');
  assert.ok(!html.includes('<br/>'), html);
  assert.ok(html.includes('<li>pai<ul>\n<li>filho</li>\n</ul></li>'), html);
});

test('markdownToHtml: an indented marker outside any list is not a list', () => {
  const html = markdownToFieldHtml('texto\n\n  - recuado sem lista acima');
  assert.ok(!html.includes('<ul>'), html);
});

test('markdownToHtml: a loose nested list (blank lines between items) stays one list', () => {
  const html = markdownToFieldHtml('- a\n\n  - b\n\n- c');
  assert.equal((html.match(/<ul>/g) || []).length, 2, html);
  assert.ok(html.includes('<li>a<ul>\n<li>b</li>\n</ul></li>\n<li>c</li>'), html);
});

// ── assertRenderableFieldValue: the pre-write render guard ───────────────
test('assertRenderableFieldValue: refuses raw markdown in a long-form field', () => {
  assert.throws(
    () => assertRenderableFieldValue('System.Description', '## Title\n\n**bold**'),
    /raw markdown heading[\s\S]*markdownToFieldHtml/
  );
});

test('assertRenderableFieldValue: converted HTML passes', () => {
  const html = markdownToFieldHtml('## Title\n\n**bold**\n\n| a | b |\n|---|---|\n| 1 | 2 |');
  assert.doesNotThrow(() => assertRenderableFieldValue('System.Description', html));
});

test('assertRenderableFieldValue: a one-line value is never a formatting question', () => {
  assert.doesNotThrow(() => assertRenderableFieldValue('Custom.Status', '**Open**'));
});

test('assertRenderableFieldValue: force is the deliberate override', () => {
  assert.doesNotThrow(() => assertRenderableFieldValue('System.Description', '## a\nb', { force: true }));
});

// ── stripHtml: table read-back ────────────────────────────────────────────────
const { stripHtml } = require('../lib/format');

test('stripHtml: table cells keep a visible separator and rows stay on their own line', () => {
  const html = '<table><thead><tr><th>#</th><th>Scenario</th></tr></thead>'
    + '<tbody><tr><td>1</td><td>One condition</td></tr><tr><td>2</td><td>Two conditions</td></tr></tbody></table>';
  const text = stripHtml(html);
  assert.ok(text.includes('# | Scenario'), 'header cells separated');
  assert.ok(text.includes('1 | One condition'), 'body cells separated');
  assert.ok(!text.includes('ScenarioOne'), 'rows do not run together');
  assert.strictEqual(text.split('\n').filter((l) => l.includes('|')).length, 3, 'one line per row');
});

test('stripHtml: non-table markup is unchanged by the cell separator rule', () => {
  assert.strictEqual(stripHtml('<p>a</p><p>b</p>').replace(/\n+/g, '|'), 'a|b');
  assert.strictEqual(stripHtml('one<br/>two'), 'one\ntwo');
});

// ── bare-id resolution (pr / wi) ─────────────────────────────────────────────

const { needPrUrlOrId, needWorkItemUrlOrId } = require('../index.js');
const { printPullRequest } = require('../lib/format');

const CFG = { org: 'contoso', project: 'DefaultProj', repo: 'DefaultRepo' };

test('needPrUrlOrId: a full PR URL wins over any flag/config default', () => {
  const p = needPrUrlOrId(
    'https://dev.azure.com/contoso/MyProj/_git/MyRepo/pullrequest/123',
    CFG,
    { project: 'Ignored', repo: 'Ignored' }
  );
  assert.deepStrictEqual(p, { type: 'pr', org: 'contoso', project: 'MyProj', repo: 'MyRepo', prId: 123 });
});

test('needPrUrlOrId: a bare id takes project/repo from flags first', () => {
  const p = needPrUrlOrId('456', CFG, { project: 'FlagProj', repo: 'FlagRepo' });
  assert.deepStrictEqual(p, { type: 'pr', org: 'contoso', project: 'FlagProj', repo: 'FlagRepo', prId: 456 });
});

test('needPrUrlOrId: a bare id falls back to the configured project/repo', () => {
  const p = needPrUrlOrId('789', CFG, {});
  assert.deepStrictEqual(p, { type: 'pr', org: 'contoso', project: 'DefaultProj', repo: 'DefaultRepo', prId: 789 });
});

test('needPrUrlOrId: a valueless flag (--project with no argument) is ignored', () => {
  const p = needPrUrlOrId('789', CFG, { project: true, repo: true });
  assert.strictEqual(p.project, 'DefaultProj');
  assert.strictEqual(p.repo, 'DefaultRepo');
});

test('needWorkItemUrlOrId: a bare id needs only a project (ids are org-unique)', () => {
  const w = needWorkItemUrlOrId('22604', CFG, {});
  assert.deepStrictEqual(w, { type: 'workitem', org: 'contoso', project: 'DefaultProj', id: 22604 });
});

// ── printPullRequest: linked work items + --full extras ──────────────────────

function capture(fn) {
  const orig = console.log;
  const out = [];
  console.log = (...args) => out.push(args.join(' '));
  try { fn(); } finally { console.log = orig; }
  return out.join('\n');
}

const PR_FIXTURE = {
  pullRequestId: 1, title: 'T', status: 'active',
  sourceRefName: 'refs/heads/a', targetRefName: 'refs/heads/b',
  reviewers: [{ displayName: 'Ann', vote: 10, isRequired: true }, { displayName: 'Bo', vote: 0 }],
};

test('printPullRequest: linked work items render as #id list', () => {
  const out = capture(() => printPullRequest(PR_FIXTURE, { workItems: [{ id: 11 }, { id: 22 }] }));
  assert.match(out, /Work items: #11, #22/);
});

test('printPullRequest: no linked work items says "(none)", not nothing', () => {
  const out = capture(() => printPullRequest(PR_FIXTURE, { workItems: [] }));
  assert.match(out, /Work items: \(none\)/);
});

test('printPullRequest: without the extras the work-item line is absent', () => {
  const out = capture(() => printPullRequest(PR_FIXTURE));
  assert.doesNotMatch(out, /Work items:/);
});

test('printPullRequest: --full renders votes and thread counts; vote 0 is "no vote"', () => {
  const threads = [
    { status: 'active', threadContext: { filePath: '/a.cs' } },
    { status: 'closed', threadContext: { filePath: '/b.cs' } },
    { status: 'active' },
    { status: 'active', isDeleted: true },
  ];
  const out = capture(() => printPullRequest(PR_FIXTURE, { workItems: [], threads }));
  assert.match(out, /Ann — approved \(required\)/);
  assert.match(out, /Bo — no vote/);
  // 4 threads, 1 deleted → 3 active; of those, 2 are status 'active' (open).
  assert.match(out, /Threads:\s+3 \(2 open, 2 anchored to a file\)/);
});

// ── wi attach: the pure helpers ───────────────────────────────────────────────

test('attachmentUploadUrl: percent-encodes the file name — real report names have spaces and accents', () => {
  const u = attachmentUploadUrl({ base: 'https://dev.azure.com/acme', project: 'My Project', fileName: 'Relatório #3 final.pdf' });
  assert.match(u, /\/acme\/My%20Project\/_apis\/wit\/attachments\?/);
  assert.match(u, /fileName=Relat%C3%B3rio%20%233%20final\.pdf/);
  assert.match(u, /api-version=7\.1/);
});

test('attachmentUploadUrl: no project falls back to the org-level endpoint', () => {
  const u = attachmentUploadUrl({ base: 'https://dev.azure.com/acme', fileName: 'a.pdf' });
  assert.match(u, /^https:\/\/dev\.azure\.com\/acme\/_apis\/wit\/attachments\?/);
});

test('attachmentRelation: builds the AttachedFile patch value, comment only when there is one', () => {
  const withComment = attachmentRelation({ url: 'https://x/attachments/abc', name: 'a.pdf', comment: 'evidence' });
  assert.deepStrictEqual(withComment, {
    rel: 'AttachedFile',
    url: 'https://x/attachments/abc',
    attributes: { name: 'a.pdf', comment: 'evidence' },
  });
  const bare = attachmentRelation({ url: 'https://x/attachments/abc', name: 'a.pdf', comment: '' });
  assert.deepStrictEqual(bare.attributes, { name: 'a.pdf' });
});

test('checkAttachment: a normal file passes', () => {
  assert.strictEqual(checkAttachment({ fileName: 'a.pdf', size: 1024 }).ok, true);
});

test('checkAttachment: an empty file is refused — Azure stores it and it downloads as nothing', () => {
  const r = checkAttachment({ fileName: 'a.pdf', size: 0 });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'empty');
});

test("checkAttachment: the cap is Azure DevOps Services' 60 MB, not the 130 MB chunked-upload threshold", () => {
  assert.strictEqual(ATTACHMENT_MAX_BYTES, 60 * 1024 * 1024);
  const r = checkAttachment({ fileName: 'big.zip', size: ATTACHMENT_MAX_BYTES + 1 });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'too-large');
  assert.match(r.message, /60 MB/);
  assert.strictEqual(checkAttachment({ fileName: 'big.zip', size: ATTACHMENT_MAX_BYTES }).ok, true);
  // An 85 MB file used to pass and then be rejected by Azure after the whole upload.
  assert.strictEqual(checkAttachment({ fileName: 'trace.zip', size: 85 * 1024 * 1024 }).ok, false);
});

test('checkAttachment: a missing size is refused — both numeric guards pass on undefined', () => {
  // `undefined === 0` and `undefined > MAX` are each false, so without an explicit
  // type check an unsized upload sails past the one guard meant to stop it.
  assert.strictEqual(checkAttachment({ fileName: 'a.pdf' }).reason, 'no-size');
  assert.strictEqual(checkAttachment({ fileName: 'a.pdf', size: '1024' }).reason, 'no-size');
  assert.strictEqual(checkAttachment({ fileName: 'a.pdf', size: NaN }).reason, 'no-size');
});

test('checkAttachment: an item already holding 100 attachments is refused (Azure allows 100)', () => {
  const full = Array.from({ length: 100 }, (_, i) => `f${i}.pdf`);
  const r = checkAttachment({ fileName: 'new.pdf', size: 10, existingNames: full });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'item-full');
  assert.strictEqual(checkAttachment({ fileName: 'new.pdf', size: 10, existingNames: full.slice(0, 99) }).ok, true);
});

test('checkAttachment: a name already on the item is refused, because wi download could not tell the copies apart', () => {
  const r = checkAttachment({ fileName: 'a.pdf', size: 10, existingNames: ['other.pdf', 'a.pdf'] });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'duplicate');
  assert.strictEqual(checkAttachment({ fileName: 'a.pdf', size: 10, existingNames: ['a.pdf'], allowDuplicate: true }).ok, true);
});

test('checkAttachment: no file name is refused before the bytes are spent', () => {
  assert.strictEqual(checkAttachment({ fileName: '', size: 10 }).reason, 'no-name');
});

// ── wi detach ────────────────────────────────────────────────────────────────

const BLOB_A = 'https://dev.azure.com/acme/_apis/wit/attachments/a87a1407-7bb9-4784-9833-9135ddb42033';
const BLOB_B = 'https://dev.azure.com/acme/_apis/wit/attachments/F7828C37-7EEE-42A8-A6E7-433914DC5FBB';
const RELATIONS = [
  { rel: 'System.LinkTypes.Hierarchy-Forward', url: 'https://dev.azure.com/acme/_apis/wit/workItems/2' },
  { rel: 'AttachedFile', url: BLOB_A, attributes: { name: 'shot.png', comment: 'support' } },
  { rel: 'ArtifactLink', url: 'vstfs:///Git/PullRequestId/x%2Fy%2F1' },
  { rel: 'AttachedFile', url: BLOB_B, attributes: { name: 'report.html' } },
];

test('findAttachmentRelation: the PATCH index is the position in relations, not among attachments', () => {
  const r = findAttachmentRelation({ relations: RELATIONS, selector: '2' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.index, 2);
  assert.strictEqual(r.relationIndex, 3, 'removing /relations/2 would drop the pull request link');
  assert.strictEqual(r.attachment.name, 'report.html');
});

test('findAttachmentRelation: by exact name, numbered the way wi attachments numbers it', () => {
  const r = findAttachmentRelation({ relations: RELATIONS, selector: 'shot.png' });
  assert.deepStrictEqual([r.ok, r.index, r.relationIndex, r.attachment.comment], [true, 1, 1, 'support']);
  assert.deepStrictEqual(listAttachmentsFromRelations(RELATIONS).map((a) => a.name), ['shot.png', 'report.html']);
});

test('findAttachmentRelation: a removal always names its target, even with a single attachment', () => {
  const single = [RELATIONS[1]];
  assert.strictEqual(findAttachmentRelation({ relations: single }).reason, 'no-selector');
  assert.strictEqual(findAttachmentRelation({ relations: single, selector: true }).reason, 'no-selector');
});

test('findAttachmentRelation: two copies of one name are refused — removing the first would be a guess', () => {
  const dup = [...RELATIONS, { rel: 'AttachedFile', url: BLOB_A, attributes: { name: 'report.html' } }];
  const r = findAttachmentRelation({ relations: dup, selector: 'report.html' });
  assert.strictEqual(r.reason, 'ambiguous');
  assert.match(r.message, /indexes 2, 3/);
  assert.strictEqual(findAttachmentRelation({ relations: dup, selector: '3' }).relationIndex, 4, 'the index still works');
});

test('findAttachmentRelation: unknown name, index out of range, and no attachments at all', () => {
  assert.strictEqual(findAttachmentRelation({ relations: RELATIONS, selector: 'nope.pdf' }).reason, 'not-found');
  assert.strictEqual(findAttachmentRelation({ relations: RELATIONS, selector: '0' }).reason, 'out-of-range');
  assert.strictEqual(findAttachmentRelation({ relations: RELATIONS, selector: '3' }).reason, 'out-of-range');
  assert.strictEqual(findAttachmentRelation({ relations: [RELATIONS[0]], selector: '1' }).reason, 'none');
});

test('fieldsReferencingAttachment: finds a picture pasted into a field, whatever the guid case', () => {
  const fields = {
    'System.Title': 'Bug',
    'Microsoft.VSTS.TCM.SystemInfo': '<img src="https://dev.azure.com/acme/P/_apis/wit/attachments/f7828c37-7eee-42a8-a6e7-433914dc5fbb?fileName=a.png">',
    'System.Rev': 12,
  };
  assert.deepStrictEqual(fieldsReferencingAttachment({ fields, url: BLOB_B }), ['Microsoft.VSTS.TCM.SystemInfo']);
  assert.deepStrictEqual(fieldsReferencingAttachment({ fields, url: BLOB_A }), []);
  assert.deepStrictEqual(fieldsReferencingAttachment({ fields, url: 'https://x/not-an-attachment' }), []);
});

test('detachOps: the revision test comes first, so a shifted relations array fails instead of losing another link', () => {
  assert.deepStrictEqual(detachOps({ rev: 37, relationIndex: 3 }), [
    { op: 'test', path: '/rev', value: 37 },
    { op: 'remove', path: '/relations/3' },
  ]);
  assert.throws(() => detachOps({ rev: undefined, relationIndex: 3 }), /revision/);
  assert.throws(() => detachOps({ rev: 37, relationIndex: -1 }), /relation index/);
});

test('detachAttachment: one org-level json-patch PATCH, and the attachment count after it', async () => {
  let seen = null;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen = { method: req.method, url: req.url, type: req.headers['content-type'], body: JSON.parse(Buffer.concat(chunks)) };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 7, rev: 38, relations: [RELATIONS[0], RELATIONS[1], RELATIONS[2]] }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const out = await detachAttachment({
      config: { org: 'acme', baseUrl: `http://127.0.0.1:${server.address().port}`, pat: 'x' },
      id: 7, rev: 37, relationIndex: 3,
    });
    assert.deepStrictEqual(out, { rev: 38, remaining: 1 });
    assert.strictEqual(seen.method, 'PATCH');
    assert.strictEqual(seen.type, 'application/json-patch+json');
    assert.match(seen.url, /^\/acme\/_apis\/wit\/workItems\/7\?/);
    assert.deepStrictEqual(seen.body, detachOps({ rev: 37, relationIndex: 3 }));
  } finally {
    server.close();
  }
});

test('detachAttachment: a rejected patch says nothing was removed', async () => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(412, { 'Content-Type': 'application/json' });
      res.end('{"message":"TF401289: The current work item revision is 38"}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    await assert.rejects(
      () => detachAttachment({
        config: { org: 'acme', baseUrl: `http://127.0.0.1:${server.address().port}`, pat: 'x' },
        id: 7, rev: 37, relationIndex: 3,
      }),
      (err) => /Nothing was removed from #7/.test(err.message) && /HTTP 412/.test(err.message),
    );
  } finally {
    server.close();
  }
});

// ── api: a Buffer body goes out as bytes, not as JSON ────────────────────────
// The regression this guards: JSON.stringify(buffer) yields {"type":"Buffer",...},
// which Azure accepts with a 200 and stores as a corrupt attachment.

test('request: a Buffer body is transmitted byte-for-byte with the caller Content-Type', async () => {
  const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0xfe, 0x0a]); // %PDF + non-UTF8
  let seen = null;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen = { body: Buffer.concat(chunks), type: req.headers['content-type'], length: req.headers['content-length'] };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'blob-1', url: 'https://x/attachments/blob-1' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  try {
    const out = await request(`http://127.0.0.1:${port}/_apis/wit/attachments?fileName=a.pdf&api-version=7.1`, {
      method: 'POST',
      pat: 'x',
      body: bytes,
      headers: { 'Content-Type': 'application/octet-stream' },
    });
    assert.deepStrictEqual(out, { id: 'blob-1', url: 'https://x/attachments/blob-1' });
    assert.strictEqual(seen.type, 'application/octet-stream');
    assert.strictEqual(seen.length, String(bytes.length));
    assert.ok(seen.body.equals(bytes), 'the server received exactly the bytes that were sent');
  } finally {
    server.close();
  }
});

test('request: a plain object body is still JSON, and Content-Length counts bytes not characters', async () => {
  let seen = null;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen = { body: Buffer.concat(chunks), type: req.headers['content-type'], length: req.headers['content-length'] };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  try {
    await request(`http://127.0.0.1:${port}/x`, { method: 'PATCH', pat: 'x', body: { comment: 'ação' } });
    assert.strictEqual(seen.type, 'application/json');
    assert.strictEqual(seen.body.toString('utf8'), '{"comment":"ação"}');
    // 'ação' is 4 characters but 5 bytes — a character count here truncates the request.
    assert.strictEqual(seen.length, String(Buffer.byteLength('{"comment":"ação"}', 'utf8')));
  } finally {
    server.close();
  }
});

test('attachFile: the intrinsic guard runs in the library, so a script caller gets it too', async () => {
  // No network is reached: the guard rejects before the upload.
  await assert.rejects(
    () => attachFile({ config: { org: 'acme', baseUrl: 'https://dev.azure.com', pat: 'x' },
                       project: 'P', id: 1, fileName: 'a.pdf', buffer: Buffer.alloc(0) }),
    /0 bytes/,
  );
});

test('request: a Uint8Array is binary too — Buffer.isBuffer alone would have JSON-ified it', async () => {
  const view = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0xff]);
  let seen = null;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen = Buffer.concat(chunks);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    await request(`http://127.0.0.1:${server.address().port}/x`, {
      method: 'POST', pat: 'x', body: view, headers: { 'Content-Type': 'application/octet-stream' },
    });
    assert.ok(seen.equals(Buffer.from(view)), 'sent as bytes');
    assert.doesNotMatch(seen.toString('utf8'), /"0":37/, 'not serialised as an index map');
  } finally {
    server.close();
  }
});

test('attachFile: a string body is refused — .length is characters and the JSON branch would mangle it', async () => {
  await assert.rejects(
    () => attachFile({ config: { org: 'acme', baseUrl: 'https://dev.azure.com', pat: 'x' },
                       project: 'P', id: 1, fileName: 'a.csv', buffer: 'id,name\n1,ação\n' }),
    /needs a Buffer, got string/,
  );
});

// -- markdownToHtml: images -------------------------------------------------
test('markdownToHtml: image becomes a real <img>, not escaped markup', () => {
  const url = 'https://dev.azure.com/acme/P/_apis/wit/attachments/abc?fileName=shot.png';
  const html = markdownToHtml(`antes\n\n![a legenda](${url})\n\ndepois`);
  assert.ok(html.includes(`<img src="${url}" alt="a legenda">`), 'emits a real <img>');
  assert.ok(!/&lt;img/.test(html), 'tag is not escaped');
  assert.ok(!/!\[/.test(html), 'markdown syntax is consumed');
  assert.ok(!/IMAGE\d/.test(html), 'no leftover placeholder marker');
  assert.ok(!/<p><img/.test(html), 'a standalone image is not wrapped in <p>');
});

test('markdownToHtml: image url keeps its query string and & is escaped once', () => {
  const html = markdownToHtml('![x](https://h/a?fileName=a.png&download=false)');
  assert.ok(html.includes('fileName=a.png&amp;download=false'), 'ampersand escaped exactly once');
  assert.ok(!html.includes('&amp;amp;'), 'not double-escaped');
});

test('markdownToFieldHtml: image survives the field profile too', () => {
  const html = markdownToFieldHtml('![y](https://h/a.png)');
  assert.ok(html.includes('<img src="https://h/a.png" alt="y">'));
});

// -- commentFingerprint ------------------------------------------------------
test('commentFingerprint: matches after Azure rewrites the attachment url', () => {
  const sent = '<p>Resposta do suporte</p>\n<img src="https://dev.azure.com/acme/GUID-A/_apis/wit/attachments/x?fileName=a.png" alt="s">';
  const stored = '<p>Resposta do suporte</p>\n<img src="https://dev.azure.com/acme/GUID-B/_apis/wit/attachments/x?fileName=a.png" alt="s">';
  assert.equal(commentFingerprint(sent), commentFingerprint(stored));
});

test('commentFingerprint: different prose does not match', () => {
  assert.notEqual(commentFingerprint('<p>uma coisa</p>'), commentFingerprint('<p>outra coisa</p>'));
});

test('commentFingerprint: empty body yields an empty fingerprint', () => {
  assert.equal(commentFingerprint(''), '');
  assert.equal(commentFingerprint(null), '');
});

// -- comment length guard ----------------------------------------------------
test('assertCommentLength: a body at the cap passes', () => {
  assert.doesNotThrow(() => assertCommentLength('x'.repeat(COMMENT_MAX_CHARS)));
});

test('assertCommentLength: one character over is refused, and says why', () => {
  assert.throws(
    () => assertCommentLength('x'.repeat(COMMENT_MAX_CHARS + 1)),
    /drops the excess WITHOUT failing/,
  );
});

test('assertCommentLength: an empty or missing body is fine', () => {
  assert.doesNotThrow(() => assertCommentLength(''));
  assert.doesNotThrow(() => assertCommentLength(null));
});

// -- embedLocalImages --------------------------------------------------------
test('embedLocalImages: a local png becomes a data: URI and is reported', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'az-img-'));
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  fs.writeFileSync(path.join(dir, 'shot.png'), png);
  const { markdown, embedded } = embedLocalImages('antes\n\n![a](./shot.png)', { baseDir: dir });
  assert.ok(markdown.includes(`![a](data:image/png;base64,${png.toString('base64')})`));
  assert.equal(embedded.length, 1);
  assert.equal(embedded[0].bytes, png.length);
});

test('embedLocalImages: remote and data: references are left alone', () => {
  const src = '![a](https://h/x.png) ![b](data:image/png;base64,AAAA)';
  const { markdown, embedded } = embedLocalImages(src, { baseDir: os.tmpdir() });
  assert.equal(markdown, src);
  assert.equal(embedded.length, 0);
});

test('embedLocalImages: a missing file fails loudly, naming the resolved path', () => {
  assert.throws(
    () => embedLocalImages('![a](./nope.png)', { baseDir: os.tmpdir() }),
    /Could not read image "\.\/nope\.png"/,
  );
});

test('embedLocalImages: a non-image extension is refused', () => {
  assert.throws(
    () => embedLocalImages('![a](./notes.txt)', { baseDir: os.tmpdir() }),
    /not an embeddable type/,
  );
});

// -- attachmentEmbedUrl ------------------------------------------------------
const GUID_URL = 'https://dev.azure.com/acme/c2d5f3a7-71a5-46d5-bf58-e708d230116c'
  + '/_apis/wit/attachments/d165eb1a-5730-4a76-9977-46179580b9d0?fileName=shot.png';

test('attachmentEmbedUrl: the project guid is replaced by the project name', () => {
  const out = attachmentEmbedUrl({ url: GUID_URL, org: 'acme', project: 'Platform' });
  assert.equal(
    out,
    'https://dev.azure.com/acme/Platform/_apis/wit/attachments/d165eb1a-5730-4a76-9977-46179580b9d0?fileName=shot.png',
  );
});

test('attachmentEmbedUrl: a project name with a space is encoded', () => {
  const out = attachmentEmbedUrl({ url: GUID_URL, org: 'acme', project: 'Contoso - Field Ops' });
  assert.ok(out.includes('/Contoso%20-%20Field%20Ops/_apis/wit/attachments/'));
});

test('attachmentEmbedUrl: fileName is kept, and encoded once', () => {
  const out = attachmentEmbedUrl({ url: GUID_URL, org: 'acme', project: 'P', fileName: 'a b.png' });
  assert.ok(out.endsWith('?fileName=a%20b.png'));
  assert.ok(!out.includes('%2520'));
});

test('attachmentEmbedUrl: a url that is not an attachment is returned untouched', () => {
  const other = 'https://dev.azure.com/acme/P/_apis/wit/workItems/1';
  assert.equal(attachmentEmbedUrl({ url: other, org: 'acme', project: 'P' }), other);
});

// ── addComment / editComment: a failed call that still stored the write ──────
// Azure can answer an error AFTER storing the comment. These drive the lib against a
// loopback server that does exactly that, and assert the error says so instead of
// inviting a retry that would post a duplicate.
async function withAzureStub(handler, fn) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const config = { baseUrl: `http://127.0.0.1:${server.address().port}`, org: 'acme', pat: 'x' };
  try { return await fn(config); } finally { server.close(); }
}
const json = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };

test('addComment: an error after the comment was stored names the stored id and says not to retry', async () => {
  let stored = null;
  await withAzureStub((req, res, body) => {
    if (req.method === 'POST') {
      stored = JSON.parse(body).text;
      return json(res, 400, { message: 'Sequence contains no elements' });
    }
    return json(res, 200, { comments: [{ id: 77, text: stored, createdDate: new Date().toISOString() }] });
  }, async (config) => {
    await assert.rejects(
      addComment({ config, project: 'P', id: 1, text: 'Uma **nota** qualquer.' }),
      (err) => {
        assert.equal(err.landedCommentId, 77);
        assert.match(err.message, /WAS stored anyway \(id 77\)/);
        assert.match(err.message, /Do NOT retry/);
        return true;
      }
    );
  });
});

test('addComment: an error with nothing stored stays a plain error, with no landed id', async () => {
  await withAzureStub((req, res) => {
    if (req.method === 'POST') return json(res, 400, { message: 'bad request' });
    return json(res, 200, { comments: [{ id: 5, text: '<p>outro texto</p>', createdDate: new Date().toISOString() }] });
  }, async (config) => {
    await assert.rejects(
      addComment({ config, project: 'P', id: 1, text: 'Texto novo.' }),
      (err) => {
        assert.equal(err.landedCommentId, undefined);
        assert.doesNotMatch(err.message, /stored anyway/);
        return true;
      }
    );
  });
});

test('addComment: an older comment with the same text does not count as landed', async () => {
  await withAzureStub((req, res, body) => {
    if (req.method === 'POST') return json(res, 400, { message: 'bad request' });
    const old = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    return json(res, 200, { comments: [{ id: 9, text: '<p>Texto repetido.</p>', createdDate: old }] });
  }, async (config) => {
    await assert.rejects(
      addComment({ config, project: 'P', id: 1, text: 'Texto repetido.' }),
      (err) => err.landedCommentId === undefined
    );
  });
});

test('editComment: an error after the edit was applied says so', async () => {
  let stored = null;
  await withAzureStub((req, res, body) => {
    if (req.method === 'PATCH') {
      stored = JSON.parse(body).text;
      return json(res, 400, { message: 'Sequence contains no elements' });
    }
    return json(res, 200, { id: 42, text: stored });
  }, async (config) => {
    await assert.rejects(
      editComment({ config, project: 'P', id: 1, commentId: 42, text: 'Texto editado.' }),
      (err) => {
        assert.equal(err.landedCommentId, 42);
        assert.match(err.message, /edit WAS applied anyway/);
        return true;
      }
    );
  });
});

// ── wi create (CLI, dry-run only — no network) ───────────────────────────────
// Each run points the config at a file that does not exist and the base url at a closed
// port, so the test can never read a real config or reach a real org.
const { spawnSync } = require('node:child_process'); // fs, os and path are required above

function runCli(args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azc-create-'));
  const env = {
    ...process.env,
    AZURE_CONFIG_FILE: path.join(dir, 'none.json'),
    AZURE_PAT: 'dummy', AZURE_ORG: 'acme', AZURE_BASE_URL: 'http://127.0.0.1:9', AZURE_MAX_RETRIES: '0',
  };
  const res = spawnSync(process.execPath, [path.join(__dirname, '..', 'index.js'), ...args(dir)], { env, encoding: 'utf8' });
  fs.rmSync(dir, { recursive: true, force: true });
  return res;
}

test('raw: a path Git Bash rewrote and that cannot be recovered exits 1 before any request', () => {
  const saved = process.env.EXEPATH;
  delete process.env.EXEPATH;
  try {
    const res = runCli(() => ['raw', 'GET', 'C:/Program Files/Git/Proj/_apis/projects']);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /raw path .* looks like a path Git Bash rewrote/);
    assert.doesNotMatch(res.stderr, /ECONNREFUSED|fetch failed/, 'refused before the request, not by the closed port');
  } finally {
    if (saved !== undefined) process.env.EXEPATH = saved;
  }
});

test('wi create: without --yes prints the plan and creates nothing', () => {
  // --allow-same-level skips the hierarchy guard, the only part of a --parent preview that reads
  // Azure (closed port here); the guard itself is covered in hierarchy.test.js.
  const res = runCli((dir) => {
    fs.writeFileSync(path.join(dir, 'b.md'), '## Pedido\n\n- um\n  - sub\n');
    return ['wi', 'create', '--project', 'Platform', '--type', 'Bug', '--title', 'T',
      '--body-file', path.join(dir, 'b.md'), '--from-markdown', '--area', 'Platform\\Team', '--parent', '#12',
      '--allow-same-level'];
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /DRY RUN — nothing was created/);
  assert.match(res.stdout, /System.Description: <h2>Pedido<\/h2>/);
  assert.match(res.stdout, /<li>um<ul> <li>sub<\/li> <\/ul><\/li>/, 'the description went through the field converter');
  assert.match(res.stdout, /System.AreaPath: Platform\\Team/);
  assert.match(res.stdout, /parent {5}: #12/);
});

test('wi create: the dry run already refuses a body the form would not render', () => {
  const res = runCli((dir) => {
    fs.writeFileSync(path.join(dir, 'raw.md'), '## Pedido\n\n**cru**\n');
    return ['wi', 'create', '--project', 'Platform', '--type', 'Bug', '--title', 'T', '--body-file', path.join(dir, 'raw.md')];
  });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Refusing to write "System.Description"/);
  assert.doesNotMatch(res.stdout, /DRY RUN/, 'no preview of a write that would be refused');
});

test('wi set-estimate: --dry-run --no-preflight prints the plan and sends no request', () => {
  // The base url is a closed port: any request would fail with exit 1, so exit 0 here also
  // proves none left. Without --no-preflight the dry run reads the type and asks the board
  // (test/wi-hours-preflight.test.js).
  const res = runCli(() => ['wi', 'set-estimate', 'https://dev.azure.com/acme/Platform/_workitems/edit/42', '3', '--dry-run', '--no-preflight']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /DRY RUN — nothing written to #42 \(preflight skipped by --no-preflight\)/);
  assert.match(res.stdout, /OriginalEstimate = 3, RemainingWork = 3/);
  assert.doesNotMatch(res.stdout, /estimate set to/);
});

test('wi set-estimate: invalid hours fail before anything else', () => {
  const res = runCli(() => ['wi', 'set-estimate', 'https://dev.azure.com/acme/Platform/_workitems/edit/42', 'tres', '--dry-run']);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Invalid hours: tres/);
});

test('wi create: missing --type or --title fails before anything else', () => {
  const noType = runCli(() => ['wi', 'create', '--project', 'Platform', '--title', 'T']);
  assert.equal(noType.status, 1);
  assert.match(noType.stderr, /Missing --type/);
  const noTitle = runCli(() => ['wi', 'create', '--project', 'Platform', '--type', 'Bug']);
  assert.equal(noTitle.status, 1);
  assert.match(noTitle.stderr, /Missing --title/);
});

test('purgeAttachment: DELETE on the 7.2-preview project route, then a read-back that must 404', async () => {
  const seen = [];
  let served = false;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push(`${req.method} ${req.url}`);
      if (req.method === 'DELETE') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); return; }
      res.writeHead(served ? 200 : 404, { 'Content-Type': 'application/octet-stream' });
      res.end(served ? 'PK' : '');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const config = { org: 'acme', baseUrl: `http://127.0.0.1:${server.address().port}`, pat: 'x' };
  try {
    const out = await purgeAttachment({ config, project: 'My Proj', url: `${BLOB_A}?fileName=x.zip` });
    assert.deepStrictEqual(out, { id: 'a87a1407-7bb9-4784-9833-9135ddb42033', served: false });
    assert.match(seen[0], /^DELETE \/acme\/My%20Proj\/_apis\/wit\/attachments\/a87a1407-[^?]+\?api-version=7\.2-preview\.4$/);
    assert.match(seen[1], /^GET \/acme\/My%20Proj\/_apis\/wit\/attachments\/a87a1407-/);
    served = true;
    assert.strictEqual((await purgeAttachment({ config, project: 'My Proj', url: BLOB_A })).served, true);
    await assert.rejects(() => purgeAttachment({ config, project: 'My Proj', url: 'https://x/not-a-blob' }), /Not an attachment url/);
  } finally {
    server.close();
  }
});
