'use strict';

// The writes that used to take effect the moment they were called: pr abandon,
// pr close-thread (covered in pr-threads.test.js), wi delete-comment, wi link-pr and
// create-repo now preview unless --yes; pr create takes an opt-in --dry-run; --dry-run
// wins over --yes on every gated write; `--patch` is accepted by `pr diff` only.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { writeConfirmed, knownFlagsFor } = require('../index');

test('writeConfirmed: only --yes without --dry-run', () => {
  assert.strictEqual(writeConfirmed({ yes: true }), true);
  assert.strictEqual(writeConfirmed({ yes: true, 'dry-run': true }), false);
  assert.strictEqual(writeConfirmed({ 'dry-run': true }), false);
  assert.strictEqual(writeConfirmed({}), false);
  assert.strictEqual(writeConfirmed(undefined), false);
});

test('knownFlagsFor: --patch belongs to pr diff alone', () => {
  assert.ok(knownFlagsFor('pr', 'diff').has('patch'));
  assert.ok(!knownFlagsFor('pr', 'get').has('patch'));
  assert.ok(!knownFlagsFor('wi', 'set-field').has('patch'));
  assert.ok(knownFlagsFor('pr', 'get').has('yes'));
});

const PROJECT_GUID = 'aaaaaaaa-0000-0000-0000-000000000001';
const REPO_GUID = 'bbbbbbbb-0000-0000-0000-000000000002';

function fakeAzure() {
  const state = {
    requests: [],
    writes: [],
    ignoreAbandon: false,
    failLinkFor: null,
    pr: { pullRequestId: 7, title: 'feat: widget', status: 'active', sourceRefName: 'refs/heads/feature/w',
      targetRefName: 'refs/heads/main', repository: { id: REPO_GUID, project: { id: PROJECT_GUID } } },
    relations: [],
    comments: {
      3: { id: 3, text: '<p>My own note.</p>', createdBy: { id: 'ME-GUID', displayName: 'Me' }, createdDate: '2026-12-01T10:00:00Z' },
      4: { id: 4, text: '<p>Someone else.</p>', createdBy: { id: 'OTHER-GUID', displayName: 'Other' } },
      6: { id: 6, text: '', isDeleted: true, createdBy: { id: 'ME-GUID', displayName: 'Me' } },
    },
  };
  const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const handler = (req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const url = req.url.split('?')[0];
      state.requests.push(`${req.method} ${url}`);
      const body = raw ? JSON.parse(raw) : null;
      if (req.method !== 'GET') state.writes.push({ method: req.method, url, body });
      if (req.method === 'GET' && url === '/acme/_apis/connectionData') {
        return json(res, 200, { authenticatedUser: { id: 'ME-GUID', providerDisplayName: 'Me' } });
      }
      if (url === '/acme/P/_apis/git/repositories/R/pullRequests/7') {
        if (req.method === 'PATCH' && !state.ignoreAbandon) state.pr.status = body.status;
        return json(res, 200, state.pr);
      }
      if (req.method === 'POST' && url === '/acme/P/_apis/git/repositories/R/pullRequests') {
        return json(res, 201, { ...state.pr, pullRequestId: 8, title: body.title });
      }
      let m = url.match(/^\/acme\/P\/_apis\/wit\/workItems\/5\/comments\/(\d+)$/);
      if (m) {
        const c = state.comments[m[1]];
        if (!c) return json(res, 404, { message: 'fake: comment not found' });
        if (req.method === 'GET') return json(res, 200, c);
        if (req.method === 'DELETE') { c.isDeleted = true; res.writeHead(204); return res.end(); }
      }
      m = url.match(/^\/acme(?:\/P)?\/_apis\/wit\/workItems\/(\d+)$/i);
      if (m) {
        if (req.method === 'GET') {
          return json(res, 200, { id: Number(m[1]), fields: { 'System.Title': 'Widget story', 'System.AreaPath': 'P\\Team' }, relations: state.relations });
        }
        if (req.method === 'PATCH') {
          if (state.failLinkFor === Number(m[1])) return json(res, 400, { message: 'fake: link refused' });
          for (const op of body) if (op.path === '/relations/-') state.relations.push(op.value);
          return json(res, 200, { id: Number(m[1]), rev: 2, relations: state.relations });
        }
      }
      if (req.method === 'POST' && url === '/acme/P/_apis/git/repositories') {
        return json(res, 201, { id: 'new-repo-id', name: body.name, remoteUrl: `https://example.invalid/${body.name}` });
      }
      return json(res, 404, { message: `fake: no route for ${req.method} ${url}` });
    });
  };
  return { state, handler };
}

function runCli(base, args, dir) {
  const env = { ...process.env, AZURE_CONFIG_FILE: path.join(dir, 'none.json'), AZURE_PAT: 'dummy', AZURE_ORG: 'acme',
    AZURE_BASE_URL: base, AZURE_MAX_RETRIES: '0' };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js'), ...args], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

async function withFake(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azc-gates-'));
  const fake = fakeAzure();
  const server = http.createServer(fake.handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const cli = (...args) => runCli(base, [...args, '--project', 'P', '--repo', 'R'], dir);
    await fn({ cli, state: fake.state, dir });
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const PR = '/acme/P/_apis/git/repositories/R/pullRequests/7';

// pr abandon

test('pr abandon: previews without --yes; --dry-run wins over --yes', () => withFake(async ({ cli, state }) => {
  const res = await cli('pr', 'abandon', '7');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.match(res.stdout, /PR #7: feat: widget\n {2}feature\/w → main\n {2}status: active → abandoned/);
  assert.match(res.stdout, /DRY RUN — nothing was written\. Re-run with --yes to abandon the PR\./);
  const dry = await cli('pr', 'abandon', '7', '--yes', '--dry-run');
  assert.match(dry.stdout, /DRY RUN/);
  assert.deepStrictEqual(state.writes, []);
}));

test('pr abandon --yes: one PATCH, read back; an abandoned PR is a no-op', () => withFake(async ({ cli, state }) => {
  const res = await cli('pr', 'abandon', '7', '--yes');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.deepStrictEqual(state.writes, [{ method: 'PATCH', url: PR, body: { status: 'abandoned' } }]);
  const i = state.requests.indexOf(`PATCH ${PR}`);
  assert.strictEqual(state.requests[i + 1], `GET ${PR}`, 'read back after the write');
  assert.match(res.stdout, /PR #7 abandoned\./);
  const again = await cli('pr', 'abandon', '7', '--yes');
  assert.strictEqual(again.status, 0, again.stderr);
  assert.match(again.stdout, /already abandoned — nothing to change/);
  assert.strictEqual(state.writes.length, 1);
}));

test('pr abandon: a completed PR is refused; a write the PR does not show exits 1', () => withFake(async ({ cli, state }) => {
  state.pr.status = 'completed';
  const done = await cli('pr', 'abandon', '7', '--yes');
  assert.strictEqual(done.status, 1);
  assert.match(done.stderr, /PR #7 is completed; only an active PR can be abandoned\. Nothing was written\./);
  assert.deepStrictEqual(state.writes, []);
  state.pr.status = 'active';
  state.ignoreAbandon = true;
  const lost = await cli('pr', 'abandon', '7', '--yes');
  assert.strictEqual(lost.status, 1);
  assert.match(lost.stderr, /shows status active, not abandoned/);
}));

// wi delete-comment

const WIC = '/acme/P/_apis/wit/workItems/5/comments';

test('wi delete-comment: previews your comment without --yes; --yes deletes it', () => withFake(async ({ cli, state }) => {
  const res = await cli('wi', 'delete-comment', '5', '3');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.match(res.stdout, /Work item 5 · delete comment 3 by Me \(2026-12-01T10:00:00Z\):\n {4}My own note\./);
  assert.match(res.stdout, /DRY RUN — nothing was deleted/);
  assert.deepStrictEqual(state.writes, []);
  const yes = await cli('wi', 'delete-comment', '5', '3', '--yes');
  assert.strictEqual(yes.status, 0, yes.stderr);
  assert.deepStrictEqual(state.writes.map((w) => `${w.method} ${w.url}`), [`DELETE ${WIC}/3`]);
  assert.match(yes.stdout, /Work item 5 comment 3 deleted\./);
}));

test('wi delete-comment: another person\'s, a deleted or a missing comment is refused with no write', () => withFake(async ({ cli, state }) => {
  const other = await cli('wi', 'delete-comment', '5', '4', '--yes');
  assert.strictEqual(other.status, 1);
  assert.match(other.stderr, /was written by Other, not by you \(Me\).*Nothing was deleted\./s);
  const gone = await cli('wi', 'delete-comment', '5', '6', '--yes');
  assert.strictEqual(gone.status, 1);
  assert.match(gone.stderr, /already deleted/);
  const missing = await cli('wi', 'delete-comment', '5', '9', '--yes');
  assert.strictEqual(missing.status, 1);
  assert.match(missing.stderr, /Comment 9 is not on work item 5.*Nothing was deleted\./s);
  assert.deepStrictEqual(state.writes, []);
}));

// wi link-pr

test('wi link-pr: previews without --yes, links with --yes, and a linked PR is a no-op', () => withFake(async ({ cli, state }) => {
  const res = await cli('wi', 'link-pr', '5', '7');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.match(res.stdout, /Work item 5: Widget story\n {2}link PR #7: feat: widget \(active\)/);
  assert.match(res.stdout, /DRY RUN — nothing was written/);
  assert.deepStrictEqual(state.writes, []);
  const yes = await cli('wi', 'link-pr', '5', '7', '--yes');
  assert.strictEqual(yes.status, 0, yes.stderr);
  assert.strictEqual(state.writes.length, 1);
  assert.strictEqual(state.relations[0].url, `vstfs:///Git/PullRequestId/${PROJECT_GUID}%2F${REPO_GUID}%2F7`);
  const again = await cli('wi', 'link-pr', '5', '7', '--yes');
  assert.match(again.stdout, /already linked to that work item — nothing to change/);
  assert.strictEqual(state.writes.length, 1);
}));

// create-repo

test('create-repo: previews without --yes (JSON under --json); --yes --json prints only the repository', () => withFake(async ({ cli, state }) => {
  const res = await cli('create-repo', 'svc-widgets');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.match(res.stdout, /DRY RUN — nothing was created\. Would create repo "svc-widgets" in project "P"/);
  const dryJson = await cli('create-repo', 'svc-widgets', '--json');
  assert.deepStrictEqual(JSON.parse(dryJson.stdout), { dryRun: true, name: 'svc-widgets', project: 'P', org: 'acme' });
  assert.deepStrictEqual(state.writes, []);
  const yes = await cli('create-repo', 'svc-widgets', '--yes', '--json');
  assert.strictEqual(yes.status, 0, yes.stderr);
  assert.strictEqual(JSON.parse(yes.stdout).name, 'svc-widgets', 'stdout parses as JSON');
  assert.strictEqual(state.writes.length, 1);
}));

// pr create

const REPO_URL = 'https://dev.azure.com/acme/P/_git/R';

test('pr create --dry-run: every local check, nothing created', () => withFake(async ({ cli, state }) => {
  const res = await cli('pr', 'create', REPO_URL, '--source', 'feature/w', '--target', 'main', '--title', 'feat: w',
    '--work-items', '5,6', '--dry-run');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.match(res.stdout, /DRY RUN — nothing was created\. Would open in P\/R:\n {2}feature\/w → main\n {2}title: feat: w/);
  assert.match(res.stdout, /link work item\(s\): #5, #6/);
  const bad = await cli('pr', 'create', REPO_URL, '--source', 'feature/w', '--target', 'main', '--title', 'feat: w',
    '--work-items', '5,abc');
  assert.strictEqual(bad.status, 1);
  assert.match(bad.stderr, /--work-items takes numeric ids.*abc.*Nothing was created\./s);
  assert.deepStrictEqual(state.requests, []);
}));

test('pr create: a work-item link that fails exits 1 after the PR is created, naming the fix', () => withFake(async ({ cli, state }) => {
  state.failLinkFor = 6;
  const res = await cli('pr', 'create', REPO_URL, '--source', 'feature/w', '--target', 'main', '--title', 'feat: w',
    '--work-items', '5,6');
  assert.strictEqual(res.status, 1);
  assert.match(res.stdout, /PR created: #8/);
  assert.match(res.stdout, /Linked work item #5\./);
  assert.match(res.stderr, /Could not link work item #6/);
  assert.match(res.stderr, /PR #8 was created, but 1 work item link\(s\) failed\. Link them with `wi link-pr 6 8 --yes`/);
}));

// --patch

test('--patch is refused outside pr diff, before any request', () => withFake(async ({ cli, state }) => {
  const res = await cli('pr', 'get', '7', '--patch');
  assert.strictEqual(res.status, 1);
  assert.match(res.stderr, /Unknown flag\(s\) — nothing was run:\n {2}--patch {3}accepted only by: pr diff/);
  assert.deepStrictEqual(state.requests, []);
}));
