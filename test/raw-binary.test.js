'use strict';

// raw GET of a binary resource. The text path decoded every response as UTF-8, so a PNG
// attachment came out with its 0x89 lead byte turned into U+FFFD (ef bf bd) and the file
// was corrupt. `--out <file>` writes the bytes untouched; without it a binary response is
// refused instead of being printed broken.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const { isTextContentType } = require('../index.js');

// A real 1x1 PNG: its first byte (0x89) is not valid UTF-8 on its own.
const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010806000000'
  + '1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

test('isTextContentType: JSON and text print; images, zip, pdf and octet-stream do not', () => {
  for (const t of ['application/json; charset=utf-8', 'text/plain', 'text/html', 'application/problem+json', 'application/xml']) {
    assert.strictEqual(isTextContentType(t), true, t);
  }
  for (const t of ['image/png', 'application/octet-stream', 'application/zip', 'application/pdf']) {
    assert.strictEqual(isTextContentType(t), false, t);
  }
});

function fakeAzure() {
  const state = { requests: [], failOnce: true };
  const handler = (req, res) => {
    state.requests.push(`${req.method} ${req.url}`);
    if (/\/acme\/_apis\/wit\/attachments\/0000-png\?.*api-version=7\.1/.test(req.url)) {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': PNG.length });
      return res.end(PNG);
    }
    if (/\/acme\/_apis\/wit\/attachments\/0000-flaky\?/.test(req.url)) {
      if (state.failOnce) { state.failOnce = false; res.writeHead(503); return res.end('busy'); }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      return res.end(PNG);
    }
    if (/\/acme\/_apis\/wit\/attachments\/0000-auth\?/.test(req.url)) {
      res.writeHead(203, { 'Content-Type': 'text/html' });
      return res.end('<html>sign in</html>');
    }
    if (/\/acme\/_apis\/plain\?/.test(req.url)) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('olá, texto');
    }
    if (/\/acme\/_apis\/notype-bin\?/.test(req.url)) {
      res.writeHead(200, {});
      return res.end(PNG);
    }
    if (/\/acme\/_apis\/notype-text\?/.test(req.url)) {
      res.writeHead(200, {});
      return res.end('{"ok":true}');
    }
    if (/\/acme\/_apis\/projects\?/.test(req.url)) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ count: 1, value: [{ name: 'P' }] }));
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ message: 'fake: no route' }));
  };
  return { state, handler };
}

function runCli(base, args, retries = '0') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azc-rawbin-cfg-'));
  const env = { ...process.env, AZURE_CONFIG_FILE: path.join(dir, 'none.json'), AZURE_PAT: 'dummy', AZURE_ORG: 'acme',
    AZURE_BASE_URL: base, AZURE_MAX_RETRIES: retries };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js'), ...args], { env });
    const out = [];
    let stderr = '';
    child.stdout.on('data', (d) => { out.push(d); });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => {
      fs.rmSync(dir, { recursive: true, force: true });
      const stdoutBytes = Buffer.concat(out);
      resolve({ status, stdout: stdoutBytes.toString('utf8'), stdoutBytes, stderr });
    });
  });
}

function withFake(fn) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azc-rawbin-'));
    const fake = fakeAzure();
    const server = http.createServer(fake.handler);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      await fn({ cli: (args, retries) => runCli(base, args, retries), state: fake.state, dir });
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('raw GET --out: a PNG is written byte for byte; stdout names path, size and type only', withFake(async ({ cli, dir }) => {
  const out = path.join(dir, 'x.png');
  const res = await cli(['raw', 'GET', '_apis/wit/attachments/0000-png?fileName=x.png', '--out', out]);
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(sha(fs.readFileSync(out)), sha(PNG));
  assert.strictEqual(fs.readFileSync(out)[0], 0x89, 'lead byte intact');
  assert.match(res.stdout, new RegExp(`${out.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(res.stdout, new RegExp(`${PNG.length} bytes`));
  assert.match(res.stdout, /image\/png/);
  assert.ok(!res.stdoutBytes.includes(PNG.subarray(1, 4)), 'the content itself is not printed');
}));

test('raw GET without --out: a binary response exits 1, prints nothing on stdout, suggests --out', withFake(async ({ cli }) => {
  const res = await cli(['raw', 'GET', '_apis/wit/attachments/0000-png?fileName=x.png']);
  assert.strictEqual(res.status, 1);
  assert.strictEqual(res.stdoutBytes.length, 0);
  assert.match(res.stderr, /image\/png/);
  assert.match(res.stderr, /--out/);
  assert.match(res.stderr, /wi download/);
}));

test('raw GET without --out: JSON is still printed formatted', withFake(async ({ cli }) => {
  const res = await cli(['raw', 'GET', '_apis/projects']);
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout, `${JSON.stringify({ count: 1, value: [{ name: 'P' }] }, null, 2)}\n`);
}));

test('raw GET --out: a transient 503 is retried on the binary path too', withFake(async ({ cli, dir, state }) => {
  const out = path.join(dir, 'y.bin');
  const res = await cli(['raw', 'GET', '_apis/wit/attachments/0000-flaky', '--out', out], '2');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(sha(fs.readFileSync(out)), sha(PNG));
  assert.strictEqual(state.requests.filter((r) => r.includes('0000-flaky')).length, 2);
}));

test('raw GET --out: a 203 sign-in page is an auth failure, and no file is written', withFake(async ({ cli, dir }) => {
  const out = path.join(dir, 'z.png');
  const res = await cli(['raw', 'GET', '_apis/wit/attachments/0000-auth', '--out', out]);
  assert.strictEqual(res.status, 1);
  assert.match(res.stderr, /auth failed \(HTTP 203\)/);
  assert.strictEqual(fs.existsSync(out), false);
}));

test('raw --out with a method other than GET is refused before any request', withFake(async ({ cli, dir, state }) => {
  const res = await cli(['raw', 'POST', '_apis/projects', '{}', '--out', path.join(dir, 'a.bin')]);
  assert.strictEqual(res.status, 1);
  assert.match(res.stderr, /--out.*GET/);
  assert.strictEqual(state.requests.length, 0);
}));

test('raw GET: text/plain is printed as text', withFake(async ({ cli }) => {
  const res = await cli(['raw', 'GET', '_apis/plain']);
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout, 'olá, texto\n');
}));

test('raw GET: no content-type decides by the bytes (UTF-8 prints, binary is refused)', withFake(async ({ cli }) => {
  const text = await cli(['raw', 'GET', '_apis/notype-text']);
  assert.strictEqual(text.status, 0, text.stderr);
  assert.match(text.stdout, /"ok": true/);
  const bin = await cli(['raw', 'GET', '_apis/notype-bin']);
  assert.strictEqual(bin.status, 1);
  assert.strictEqual(bin.stdoutBytes.length, 0);
}));

test('raw GET --out with no path is refused before any request', withFake(async ({ cli, state }) => {
  const res = await cli(['raw', 'GET', '_apis/projects', '--out']);
  assert.strictEqual(res.status, 1);
  assert.match(res.stderr, /--out needs a file path/);
  assert.strictEqual(state.requests.length, 0);
}));
