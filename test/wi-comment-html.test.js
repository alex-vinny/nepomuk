'use strict';

// wi comment / wi edit-comment: an HTML body is stored as HTML.
//
// The old detection passed a body through only when it opened with a tag AND ended with a
// closing tag. A body ending in a void tag (<img>, <br>), in an HTML comment or in loose
// text fell into the Markdown path, was escaped whole, and the comment showed "&lt;h2&gt;"
// while the command said "updated". These tests pin the new rule, the --html / --markdown
// switches and the read-back check that refuses to call a broken write a success.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const { markdownToHtml, classifyCommentBody, findEscapedTags } = require('../lib/workitem');

// ── classifyCommentBody / markdownToHtml auto-detection ─────────────────────

const HTML_BODIES = {
  'ends in <img>': '<h2>Demo</h2>\n<p>Before and after:</p>\n<img src="https://example.test/a.png" alt="a">\n<img src="https://example.test/b.png">',
  'ends in </ol>': '<p>Steps:</p>\n<ol>\n<li>open</li>\n<li>save</li>\n</ol>',
  'ends in <br>': '<p>line one<br>line two</p>\nsigned<br>',
  'has <!-- --> at the end': '<h2>T</h2>\n<p>a</p>\n<!-- generated: keep -->',
  'wrapped in <div>': '<div>\n<h2>T</h2>\n<p>a</p>\n<img src="https://example.test/a.png">\n</div>',
  'self-closing at the end': '<p>a</p>\n<hr/>',
  'comment in the middle': '<p>a</p>\n<!-- note -->\n<img src="https://example.test/a.png">',
  'starts with a comment': '<!-- header -->\n<h2>T</h2>\n<p>a</p>',
};

for (const [name, src] of Object.entries(HTML_BODIES)) {
  test(`classifyCommentBody: HTML that ${name} is HTML, and markdownToHtml passes it intact`, () => {
    assert.strictEqual(classifyCommentBody(src), 'html');
    assert.strictEqual(markdownToHtml(src), src);
    assert.ok(!/&lt;/.test(markdownToHtml(src)), 'nothing escaped');
  });
}

test('classifyCommentBody: CRLF and surrounding blank lines do not change the verdict', () => {
  const src = '\r\n  <h2>T</h2>\r\n<img src="https://example.test/a.png">\r\n\r\n';
  assert.strictEqual(classifyCommentBody(src), 'html');
  assert.strictEqual(markdownToHtml(src), '<h2>T</h2>\n<img src="https://example.test/a.png">');
});

test('classifyCommentBody: text that does not start with a tag is Markdown', () => {
  assert.strictEqual(classifyCommentBody('## Title\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n**bold**'), 'markdown');
  assert.strictEqual(classifyCommentBody('plain text <b>with</b> a tag later'), 'markdown');
  assert.strictEqual(classifyCommentBody('<- not a tag, an arrow'), 'markdown');
  assert.strictEqual(classifyCommentBody(''), 'markdown');
});

test('classifyCommentBody: starts with a tag but ends in loose text is ambiguous (Markdown in the lib)', () => {
  const src = '<h2>T</h2>\n<p>a</p>\nthanks';
  assert.strictEqual(classifyCommentBody(src), 'ambiguous');
  assert.match(markdownToHtml(src), /&lt;h2&gt;/, 'the lib keeps the old Markdown fallback');
});

test('classifyCommentBody: an inline tag followed by Markdown is not raw HTML', () => {
  assert.strictEqual(classifyCommentBody('<b>x</b> and **y**'), 'ambiguous');
  assert.strictEqual(classifyCommentBody('<b>Summary</b>\n\n- one\n- two\n<br>'), 'ambiguous');
  assert.strictEqual(classifyCommentBody('<p>a</p>\n\n## Heading\n<p>b</p>'), 'ambiguous', 'a Markdown heading between tags');
});

test('classifyCommentBody: Markdown-looking text inside <pre>/<code> does not count', () => {
  assert.strictEqual(classifyCommentBody('<p>run:</p>\n<pre>## not a heading\n- not a bullet\n**x**</pre>'), 'html');
  assert.strictEqual(classifyCommentBody('<p>use <code>**kwargs</code> here</p>'), 'html');
});

test('classifyCommentBody: CSS and script inside <style>/<script> are not Markdown', () => {
  const src = '<style>\n* { box-sizing: border-box; }\n- not-a-list {}\n</style>\n<script>\n/**\n * doc\n */\n</script>\n<div><p>a</p></div>';
  assert.strictEqual(classifyCommentBody(src), 'html');
});

test('classifyCommentBody: an inline tag with no Markdown is HTML', () => {
  assert.strictEqual(classifyCommentBody('<b>Note:</b> done<br>'), 'html');
});

// ── regression: Markdown converts exactly as before ─────────────────────────

test('markdownToHtml: pure Markdown (heading, pipe table, bold) still converts', () => {
  const html = markdownToHtml('## Title\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n**bold** text');
  assert.match(html, /^<h2>Title<\/h2>/);
  assert.match(html, /<table/);
  assert.match(html, /<strong>bold<\/strong> text/);
});

// ── format switch ───────────────────────────────────────────────────────────

test('markdownToHtml format "html": passes the body through with no heuristic', () => {
  const src = '<h2>T</h2>\n<p>a</p>\nloose text, **not** converted';
  assert.strictEqual(markdownToHtml(src, { format: 'html' }), src);
});

test('markdownToHtml format "markdown": converts even a body that looks like HTML', () => {
  const html = markdownToHtml('<h2>T</h2>\n<img src="https://example.test/a.png">', { format: 'markdown' });
  assert.match(html, /&lt;h2&gt;T&lt;\/h2&gt;/);
});

test('markdownToHtml: an unknown format is refused', () => {
  assert.throws(() => markdownToHtml('x', { format: 'rtf' }), /format/);
});

// ── findEscapedTags: the read-back check ───────────────────────────────────

test('findEscapedTags: a tag of the source that came back escaped is reported', () => {
  const src = '<h2>T</h2>\n<p>a</p>\n<img src="https://example.test/a.png">';
  const stored = '<p>&lt;h2&gt;T&lt;/h2&gt;<br/>\n&lt;p&gt;a&lt;/p&gt;<br/>\n&lt;img src=&quot;x&quot;&gt;</p>';
  assert.deepStrictEqual(findEscapedTags(src, stored).sort(), ['h2', 'img', 'p']);
});

test('findEscapedTags: a stored body with the tags intact, or an escape the source already had, is fine', () => {
  const src = '<p>write &lt;b&gt; to get bold</p>';
  assert.deepStrictEqual(findEscapedTags(src, src), []);
  assert.deepStrictEqual(findEscapedTags('<h2>T</h2>', '<h2>T</h2>'), []);
  assert.deepStrictEqual(findEscapedTags('<h2>T</h2>', undefined), []);
});

// ── a whole HTML page ───────────────────────────────────────────────────────

test('classifyCommentBody: a whole page (<!DOCTYPE>, <html>, <head>) is "page", Markdown in the lib as before', () => {
  for (const src of [
    '<!DOCTYPE html>\n<html><body><p>a</p></body></html>',
    '<!-- saved -->\n<!doctype html><html><body><p>a</p></body></html>',
    '<html><head><title>x</title></head><body><p>a</p></body></html>',
    '<head><style>p{}</style></head>\n<p>a</p>',
  ]) {
    assert.strictEqual(classifyCommentBody(src), 'page', src);
    assert.match(markdownToHtml(src), /&lt;/, 'the lib keeps the old fallback');
  }
  assert.strictEqual(markdownToHtml('<!DOCTYPE html><html><body><p>a</p></body></html>', { format: 'html' }), '<!DOCTYPE html><html><body><p>a</p></body></html>');
});

// ── CLI against a fake Azure ────────────────────────────────────────────────

function fakeAzure({ storeEscaped = false } = {}) {
  const state = { writes: [], requests: [] };
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  // A real Azure stores what it gets. storeEscaped simulates the defect: the body comes
  // back with every tag escaped, the way the old Markdown path stored it.
  const stored = (text) => (storeEscaped ? text.replace(/</g, '&lt;').replace(/>/g, '&gt;') : text);
  const handler = (req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const url = req.url;
      state.requests.push(`${req.method} ${url}`);
      if (req.method === 'POST' && /\/acme\/P\/_apis\/wit\/workItems\/7\/comments\?/.test(url)) {
        const { text } = JSON.parse(body);
        state.writes.push({ method: 'POST', text });
        return json(res, 200, { id: 501, text: stored(text), createdDate: '2026-01-01T00:00:00Z' });
      }
      if (req.method === 'PATCH' && /\/acme\/P\/_apis\/wit\/workItems\/7\/comments\/55\?/.test(url)) {
        const { text } = JSON.parse(body);
        state.writes.push({ method: 'PATCH', text });
        return json(res, 200, { id: 55, text: stored(text) });
      }
      return json(res, 404, { message: `fake: no route for ${req.method} ${url}` });
    });
  };
  return { state, handler };
}

function runCli(base, args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azc-wihtml-cfg-'));
  const env = { ...process.env, AZURE_CONFIG_FILE: path.join(dir, 'none.json'), AZURE_PAT: 'dummy', AZURE_ORG: 'acme',
    AZURE_BASE_URL: base, AZURE_MAX_RETRIES: '0' };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js'), ...args], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => { fs.rmSync(dir, { recursive: true, force: true }); resolve({ status, stdout, stderr }); });
  });
}

function withFake(opts, fn) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azc-wihtml-'));
    const fake = fakeAzure(opts);
    const server = http.createServer(fake.handler);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const file = (name, text) => { const p = path.join(dir, name); fs.writeFileSync(p, text); return p; };
    try {
      const cli = (...args) => runCli(base, [...args, '--project', 'P']);
      await fn({ cli, state: fake.state, file });
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

const IMG_BODY = '<h2>Demo</h2>\n<p>result</p>\n<img src="https://example.test/a.png">\n<img src="https://example.test/b.png">';

test('wi edit-comment (CLI): an HTML body ending in <img> is stored intact', withFake({}, async ({ cli, state, file }) => {
  const res = await cli('wi', 'edit-comment', '7', '55', '--body-file', file('b.html', IMG_BODY));
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(state.writes[0].text, IMG_BODY);
  assert.match(res.stdout, /comment 55 updated/);
}));

test('wi comment (CLI): an HTML body ending in <img> is stored intact', withFake({}, async ({ cli, state, file }) => {
  const res = await cli('wi', 'comment', '7', '--as-comment', '--body-file', file('b.html', IMG_BODY));
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(state.writes[0].text, IMG_BODY);
}));

test('wi edit-comment --html (CLI): stored as-is, no heuristic', withFake({}, async ({ cli, state, file }) => {
  const src = '<h2>T</h2>\n<p>a</p>\nloose text';
  const res = await cli('wi', 'edit-comment', '7', '55', '--html', '--body-file', file('b.html', src));
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(state.writes[0].text, src);
}));

test('wi comment --markdown (CLI): converted even when it looks like HTML; no read-back alarm', withFake({ storeEscaped: false }, async ({ cli, state, file }) => {
  const res = await cli('wi', 'comment', '7', '--as-comment', '--markdown', '--body-file', file('b.md', '<h2>T</h2>\n<p>a</p>'));
  assert.strictEqual(res.status, 0, res.stderr);
  assert.match(state.writes[0].text, /&lt;h2&gt;/);
}));

test('wi comment (CLI): --html and --markdown together are refused before any request', withFake({}, async ({ cli, state, file }) => {
  const res = await cli('wi', 'comment', '7', '--as-comment', '--html', '--markdown', '--body-file', file('b.html', IMG_BODY));
  assert.strictEqual(res.status, 1);
  assert.match(res.stderr, /--html and --markdown/);
  assert.strictEqual(state.requests.length, 0);
}));

test('wi edit-comment (CLI): an ambiguous body is refused before any request, naming both flags', withFake({}, async ({ cli, state, file }) => {
  const res = await cli('wi', 'edit-comment', '7', '55', '--body-file', file('b.txt', '<b>x</b> and **y**'));
  assert.strictEqual(res.status, 1);
  assert.match(res.stderr, /--html/);
  assert.match(res.stderr, /--markdown/);
  assert.match(res.stderr, /Nothing was written/);
  assert.strictEqual(state.requests.length, 0);
}));

test('wi edit-comment (CLI): an HTML body with a local <img src> is refused before any request', withFake({}, async ({ cli, state, file }) => {
  const res = await cli('wi', 'edit-comment', '7', '55', '--body-file', file('b.html', '<p>a</p>\n<img src="./shot.png">'));
  assert.strictEqual(res.status, 1);
  assert.match(res.stderr, /\.\/shot\.png/);
  assert.match(res.stderr, /wi attach/);
  assert.strictEqual(state.requests.length, 0);
}));

test('wi edit-comment (CLI): a stored body that comes back with &lt;h2&gt; exits non-zero and does not say "updated"', withFake({ storeEscaped: true }, async ({ cli, state, file }) => {
  const res = await cli('wi', 'edit-comment', '7', '55', '--body-file', file('b.html', IMG_BODY));
  assert.strictEqual(state.writes.length, 1, 'the write happened');
  assert.notStrictEqual(res.status, 0);
  assert.doesNotMatch(res.stdout, /updated/);
  assert.match(res.stderr, /escaped/);
  assert.match(res.stderr, /h2/);
}));

test('wi comment (CLI): the same read-back check on a new comment names the stored id', withFake({ storeEscaped: true }, async ({ cli, file }) => {
  const res = await cli('wi', 'comment', '7', '--as-comment', '--body-file', file('b.html', IMG_BODY));
  assert.notStrictEqual(res.status, 0);
  assert.match(res.stderr, /501/);
  assert.match(res.stderr, /edit-comment 7 501/);
}));

test('wi comment --help text says Markdown or HTML (--html)', async () => {
  const res = await runCli('http://127.0.0.1:9', ['--help']);
  assert.match(res.stdout, /wi comment .*--html/);
  assert.match(res.stdout, /wi edit-comment .*--html/);
});
