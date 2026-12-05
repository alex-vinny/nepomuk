'use strict';

// Body format beyond the comment heuristic itself:
//   - `--from-markdown` (wi set-field, wi create --body-field) refuses a body that is
//     neither clean HTML nor Markdown, the same rule wi comment applies;
//   - a whole HTML page (<!DOCTYPE>, <html>, <head>) is refused: measured on a live item,
//     Azure drops <!DOCTYPE> and <script> but keeps <head> and <style> as written;
//   - plus coverage the first delivery lacked (--field --html, base64 still inlined for
//     Markdown, the read-back check when the write answer carries no text).

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010806000000'
  + '1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
const ATT_ID = '11111111-2222-3333-4444-555555555555';
const PROJECT_GUID = '99999999-8888-7777-6666-555555555555';

function fakeAzure({ relations = [], commentHasNoText = false, storeEscaped = false } = {}) {
  const state = { requests: [], uploads: [], patches: [], comments: [], fieldWrites: [], relations: [...relations] };
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const handler = (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const url = req.url;
      const base = `http://${req.headers.host}`;
      state.requests.push(`${req.method} ${url}`);
      if (req.method === 'GET' && /\/acme\/P\/_apis\/wit\/workItems\/7\?/i.test(url)) {
        return json(res, 200, { id: 7, rev: 1, fields: { 'System.AreaPath': 'P\\Team', 'System.WorkItemType': 'Task' }, relations: state.relations });
      }
      if (req.method === 'POST' && /\/acme\/P\/_apis\/wit\/attachments\?/i.test(url)) {
        const name = decodeURIComponent((url.match(/fileName=([^&]+)/) || [])[1] || '');
        state.uploads.push({ name, bytes: raw });
        return json(res, 201, { id: ATT_ID, url: `${base}/acme/${PROJECT_GUID}/_apis/wit/attachments/${ATT_ID}?fileName=${encodeURIComponent(name)}` });
      }
      if (req.method === 'GET' && /\/_apis\/wit\/attachments\/[0-9a-f-]{36}/i.test(url)) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        return res.end(PNG);
      }
      if (req.method === 'PATCH' && /\/acme\/P\/_apis\/wit\/workItems\/7\?/i.test(url)) {
        const ops = JSON.parse(raw.toString('utf8'));
        state.patches.push(ops);
        for (const op of ops) {
          if (op.path === '/relations/-') state.relations.push(op.value);
          else if (op.path.startsWith('/fields/')) state.fieldWrites.push({ field: op.path.slice(8), value: op.value });
        }
        return json(res, 200, { id: 7, rev: 2, fields: {}, relations: state.relations });
      }
      if (/\/acme\/P\/_apis\/wit\/workItems\/7\/comments(\/55)?\?/i.test(url) && (req.method === 'POST' || req.method === 'PATCH')) {
        const { text } = JSON.parse(raw.toString('utf8'));
        state.comments.push({ method: req.method, text });
        const stored = storeEscaped ? text.replace(/</g, '&lt;').replace(/>/g, '&gt;') : text;
        return json(res, 200, commentHasNoText ? { id: 55 } : { id: 55, text: stored });
      }
      if (req.method === 'GET' && /\/acme\/P\/_apis\/wit\/workItems\/7\/comments\/55\?/i.test(url)) {
        const last = state.comments[state.comments.length - 1];
        const stored = last && (storeEscaped ? last.text.replace(/</g, '&lt;').replace(/>/g, '&gt;') : last.text);
        return json(res, 200, { id: 55, text: stored });
      }
      return json(res, 404, { message: `fake: no route for ${req.method} ${url}` });
    });
  };
  return { state, handler };
}

function runCli(base, args) {
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'azc-bodyfmt-cfg-'));
  const env = { ...process.env, AZURE_CONFIG_FILE: path.join(cfg, 'none.json'), AZURE_PAT: 'dummy', AZURE_ORG: 'acme',
    AZURE_BASE_URL: base, AZURE_MAX_RETRIES: '0' };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js'), ...args], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => { fs.rmSync(cfg, { recursive: true, force: true }); resolve({ status, stdout, stderr }); });
  });
}

function withFake(opts, fn) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azc-bodyfmt-'));
    const fake = fakeAzure(opts);
    const server = http.createServer(fake.handler);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const file = (name, data) => { const p = path.join(dir, name); fs.writeFileSync(p, data); return p; };
    try {
      await fn({ cli: (...args) => runCli(base, [...args, '--project', 'P']), state: fake.state, file, base });
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

const AMBIGUOUS = '<b>Summary</b> and **bold**';
const PAGE = '<!DOCTYPE html>\n<html><head><style>p{color:red}</style></head><body><h2>T</h2></body></html>';

// ── item 3: --from-markdown refuses what it cannot read safely ──────────────

test('wi set-field --from-markdown: an ambiguous body is refused before any request', withFake({}, async ({ cli, state, file }) => {
  const res = await cli('wi', 'set-field', '7', 'Custom.Notes', '--from-markdown', '--body-file', file('b.md', AMBIGUOUS));
  assert.strictEqual(res.status, 1);
  assert.match(res.stderr, /not clean HTML/);
  assert.match(res.stderr, /without --from-markdown/);
  assert.match(res.stderr, /Nothing was written/);
  assert.strictEqual(state.requests.length, 0);
}));

test('wi set-field --from-markdown: a whole HTML page is refused before any request', withFake({}, async ({ cli, state, file }) => {
  const res = await cli('wi', 'set-field', '7', 'Custom.Notes', '--from-markdown', '--body-file', file('b.html', PAGE));
  assert.strictEqual(res.status, 1);
  assert.match(res.stderr, /whole HTML page/);
  assert.strictEqual(state.requests.length, 0);
}));

test('wi create --body-field --from-markdown: an ambiguous body is refused before any request', withFake({}, async ({ cli, state, file }) => {
  const res = await cli('wi', 'create', '--type', 'Bug', '--title', 't', '--body-field', 'Microsoft.VSTS.TCM.ReproSteps',
    '--from-markdown', '--body-file', file('b.md', AMBIGUOUS));
  assert.strictEqual(res.status, 1);
  assert.match(res.stderr, /not clean HTML/);
  assert.strictEqual(state.requests.length, 0);
}));

// ── item 2: a whole page is refused on a comment ────────────────────────────

test('wi comment: a whole HTML page is refused before any request, saying what Azure keeps', withFake({}, async ({ cli, state, file }) => {
  const res = await cli('wi', 'comment', '7', '--as-comment', '--body-file', file('b.html', PAGE));
  assert.strictEqual(res.status, 1);
  assert.match(res.stderr, /whole HTML page/);
  assert.match(res.stderr, /<style>/);
  assert.match(res.stderr, /--html/);
  assert.strictEqual(state.requests.length, 0);
}));

test('wi comment --html: a whole page goes as written when the caller insists', withFake({}, async ({ cli, state, file }) => {
  const res = await cli('wi', 'comment', '7', '--as-comment', '--html', '--body-file', file('b.html', PAGE));
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(state.comments[0].text, PAGE);
}));

// ── gaps in the earlier delivery ────────────────────────────────────────────

test('wi comment --field --html: the field gets the HTML as written', withFake({}, async ({ cli, state, file }) => {
  const src = '<h2>T</h2>\n<p>a</p>\nloose';
  const res = await cli('wi', 'comment', '7', '--field', 'Custom.Notes', '--html', '--allow-hidden', '--body-file', file('b.html', src));
  assert.strictEqual(res.status, 0, res.stderr);
  assert.deepStrictEqual(state.fieldWrites, [{ field: 'Custom.Notes', value: src }]);
}));

test('wi comment --field: runs the form-placement check of wi set-field (unreadable form = nothing written)', withFake({}, async ({ cli, state, file }) => {
  const res = await cli('wi', 'comment', '7', '--field', 'Custom.Notes', '--body-file', file('b.md', 'Root cause text.'));
  assert.strictEqual(res.status, 1);
  assert.match(res.stderr, /Could not read the form of #7 to check that "Custom\.Notes" is shown on it/);
  assert.deepStrictEqual(state.fieldWrites, []);
}));

test('wi comment --field: personal-data-shaped text is refused like wi set-field; --dry-run writes nothing', withFake({}, async ({ cli, state, file }) => {
  const pii = await cli('wi', 'comment', '7', '--field', 'Custom.Notes', '--allow-hidden',
    '--body-file', file('p.md', 'Customer e-mail: someone@example.com'));
  assert.strictEqual(pii.status, 1);
  assert.match(pii.stderr, /real personal data does not go into a field/);
  assert.doesNotMatch(pii.stderr, /someone@example\.com/, 'only kinds and counts are printed');
  assert.deepStrictEqual(state.fieldWrites, []);

  const dry = await cli('wi', 'comment', '7', '--field', 'Custom.Notes', '--allow-hidden', '--dry-run',
    '--body-file', file('ok.md', 'Root cause text.'));
  assert.strictEqual(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /DRY RUN — nothing written to #7\.\nWould set "Custom\.Notes" to \d+ char\(s\) \(converted to field HTML\)/);
  assert.deepStrictEqual(state.fieldWrites, []);
}));

test('wi comment / wi edit-comment --dry-run: checks the body, posts nothing', withFake({}, async ({ cli, state, file }) => {
  const body = file('c.md', '## Note\n\nAll **good**.');
  const post = await cli('wi', 'comment', '7', '--as-comment', '--dry-run', '--body-file', body);
  assert.strictEqual(post.status, 0, post.stderr);
  assert.match(post.stdout, /DRY RUN — nothing posted on #7\./);
  assert.match(post.stdout, /body: \d+ char\(s\) of HTML \(written as markdown\)/);
  const edit = await cli('wi', 'edit-comment', '7', '55', '--dry-run', '--body-file', body);
  assert.strictEqual(edit.status, 0, edit.stderr);
  assert.match(edit.stdout, /DRY RUN — nothing changed in comment 55 on #7\./);
  assert.deepStrictEqual(state.comments, []);
  const huge = await cli('wi', 'comment', '7', '--as-comment', '--dry-run', '--body-file', file('big.md', 'x'.repeat(70000)));
  assert.strictEqual(huge.status, 1);
  assert.match(huge.stderr, /Azure keeps at most .*Nothing was written\./s);
}));

test('wi comment (Markdown, no flag): a local image is still inlined as base64', withFake({}, async ({ cli, state, file }) => {
  file('shot.png', PNG);
  const res = await cli('wi', 'comment', '7', '--as-comment', '--body-file', file('b.md', 'text\n\n![x](./shot.png)'));
  assert.strictEqual(res.status, 0, res.stderr);
  assert.match(state.comments[0].text, /<img src="data:image\/png;base64,/);
  assert.strictEqual(state.uploads.length, 0);
}));

test('wi edit-comment: when the write answer has no text, the comment is read back for the check', withFake({ commentHasNoText: true, storeEscaped: true }, async ({ cli, state, file }) => {
  const res = await cli('wi', 'edit-comment', '7', '55', '--html', '--body-file', file('b.html', '<h2>T</h2>'));
  assert.notStrictEqual(res.status, 0);
  assert.match(res.stderr, /escaped/);
  assert.ok(state.requests.some((r) => r.startsWith('GET ') && /comments\/55\?/.test(r)), 'read back with a GET');
}));
