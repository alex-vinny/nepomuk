'use strict';

// `wi comment` / `wi edit-comment --attach-images`: local pictures are attached to the
// item and <img src> points at the attachment, instead of travelling as base64 (which
// hits the 65,536-character cap after a few screenshots). Measured on a live item: an
// attachment url is accepted inside a comment with the project name, the project GUID
// or no project segment, on api 7.1-preview.3 and 7.1-preview.4.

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
        // A pre-existing attachment is declared on host "x"; serve it from this fake.
        const relations = state.relations.map((r) => ({ ...r, url: String(r.url).replace('http://x', base) }));
        return json(res, 200, { id: 7, rev: 1, fields: { 'System.AreaPath': 'P\\Team', 'System.WorkItemType': 'Task' }, relations });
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
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'azc-cmtimg-cfg-'));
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azc-cmtimg-'));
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

// ── item 1: --attach-images on comments ─────────────────────────────────────

test('wi comment --attach-images (HTML): the local picture is attached and the src points at it', withFake({}, async ({ cli, state, file, base }) => {
  file('shot.png', PNG);
  const res = await cli('wi', 'comment', '7', '--as-comment', '--attach-images', '--body-file', file('b.html', '<h2>Demo</h2>\n<img src="./shot.png">'));
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(state.uploads.length, 1);
  assert.ok(state.uploads[0].bytes.equals(PNG), 'bytes uploaded untouched');
  assert.strictEqual(state.relations.filter((r) => r.rel === 'AttachedFile').length, 1, 'linked to the item');
  assert.strictEqual(state.comments[0].text,
    `<h2>Demo</h2>\n<img src="${base}/acme/P/_apis/wit/attachments/${ATT_ID}?fileName=shot.png">`);
  assert.match(res.stderr, /attached: shot\.png/);
}));

test('wi edit-comment --attach-images (Markdown): converted to HTML, the picture attached instead of base64', withFake({}, async ({ cli, state, file }) => {
  file('shot.png', PNG);
  const res = await cli('wi', 'edit-comment', '7', '55', '--attach-images', '--body-file', file('b.md', '## Demo\n\n![tela](./shot.png)'));
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(state.uploads.length, 1);
  const text = state.comments[0].text;
  assert.match(text, /^<h2>Demo<\/h2>/);
  assert.match(text, new RegExp(`<img src="[^"]*/_apis/wit/attachments/${ATT_ID}\\?fileName=shot\\.png" alt="tela">`));
  assert.doesNotMatch(text, /base64/);
}));

test('wi comment --attach-images: a picture already attached with the same bytes is reused, not uploaded', withFake({
  relations: [{ rel: 'AttachedFile', url: `http://x/acme/_apis/wit/attachments/${ATT_ID}`, attributes: { name: 'shot.png', resourceSize: PNG.length } }],
}, async ({ cli, state, file }) => {
  file('shot.png', PNG);
  const res = await cli('wi', 'comment', '7', '--as-comment', '--attach-images', '--body-file', file('b.html', '<p>a</p>\n<img src="shot.png">'));
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(state.uploads.length, 0);
  assert.match(state.comments[0].text, new RegExp(`attachments/${ATT_ID}`));
}));

test('wi comment: a local <img src> without --attach-images is refused before any request and names the flag', withFake({}, async ({ cli, state, file }) => {
  file('shot.png', PNG);
  const res = await cli('wi', 'comment', '7', '--as-comment', '--body-file', file('b.html', '<p>a</p>\n<img src="./shot.png">'));
  assert.strictEqual(res.status, 1);
  assert.match(res.stderr, /--attach-images/);
  assert.strictEqual(state.requests.length, 0);
}));

test('wi comment --attach-images: a missing file is refused before any upload', withFake({}, async ({ cli, state, file }) => {
  const res = await cli('wi', 'comment', '7', '--as-comment', '--attach-images', '--body-file', file('b.html', '<p>a</p>\n<img src="./gone.png">'));
  assert.strictEqual(res.status, 1);
  assert.match(res.stderr, /gone\.png/);
  assert.strictEqual(state.uploads.length, 0);
  assert.strictEqual(state.comments.length, 0);
}));

test('wi comment --attach-images with --field is refused (use wi set-field --attach-images)', withFake({}, async ({ cli, state, file }) => {
  file('shot.png', PNG);
  const res = await cli('wi', 'comment', '7', '--field', 'Custom.Notes', '--attach-images', '--body-file', file('b.html', '<p>a</p>\n<img src="./shot.png">'));
  assert.strictEqual(res.status, 1);
  assert.match(res.stderr, /wi set-field .*--attach-images/);
  assert.strictEqual(state.requests.length, 0);
}));

