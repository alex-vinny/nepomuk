'use strict';

// A field write must land where the item's form shows it.
// The case behind it: the saved default project and the item's project use different
// processes; the same field is shown on one form and HIDDEN on the other. `wi layout` read
// the default project's form, `wi set-field` wrote the field, Azure answered 200, and the
// text was invisible on the item. Run: node --test   (from the azure-connector dir)

const { test } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');

const wi = require('../lib/workitem');
const { flattenFormLayout, checkFieldOnForm, isLongFormFieldType } = wi;
const { withWorkItemProject } = require('../index');

// ── fixtures: two processes, same field, opposite visibility ───────────────────

const control = (id, label, extra = {}) => ({ id, label, controlType: 'HtmlFieldControl', visible: true, ...extra });
const group = (label, controls, extra = {}) => ({ label, visible: true, controls, ...extra });
const page = (label, groups, extra = {}) => ({ label, visible: true, sections: [{ id: 'Section1', groups }], ...extra });

// The item's project: Notes is hidden, Solution is shown.
const ITEM_LAYOUT = {
  pages: [page('Details', [
    group('Repro Steps', [control('Microsoft.VSTS.TCM.ReproSteps', 'Repro Steps')]),
    group('Notes', [control('Custom.Notes', 'Notes', { visible: false })]),
    group('Solution', [control('Custom.Solution', 'Solution')]),
    group('Planning', [control('Microsoft.VSTS.Common.Priority', 'Priority', { controlType: 'FieldControl' })]),
  ])],
  systemControls: [{ id: 'System.Title', label: 'Title', controlType: 'FieldControl', visible: true }],
};
// The saved default project: Notes is shown here.
const DEFAULT_LAYOUT = { pages: [page('Details', [group('Notes', [control('Custom.Notes', 'Fix applied')])])] };

// ── flattenFormLayout ─────────────────────────────────────────────────────────

test('flattenFormLayout: each control carries its page, group and visibility', () => {
  const c = flattenFormLayout(ITEM_LAYOUT).find((x) => x.referenceName === 'Custom.Solution');
  assert.deepStrictEqual(c, { label: 'Solution', referenceName: 'Custom.Solution', controlType: 'HtmlFieldControl', page: 'Details', group: 'Solution', visible: true });
});

test('flattenFormLayout: a control is hidden when the control, its group or its page is hidden', () => {
  const layout = { pages: [
    page('P1', [group('G1', [control('A', 'a', { visible: false })]), group('G2', [control('B', 'b')], { visible: false })]),
    page('P2', [group('G3', [control('C', 'c')])], { visible: false }),
    page('P3', [group('G4', [control('D', 'd')])]),
  ] };
  const vis = Object.fromEntries(flattenFormLayout(layout).map((c) => [c.referenceName, c.visible]));
  assert.deepStrictEqual(vis, { A: false, B: false, C: false, D: true });
});

test('flattenFormLayout: header controls are included and a control without id is skipped', () => {
  const out = flattenFormLayout({ pages: [page('P', [group('G', [{ label: 'web' }])])], systemControls: [{ id: 'System.Title', label: 'Title' }] });
  assert.deepStrictEqual(out.map((c) => [c.referenceName, c.page, c.visible]), [['System.Title', '(header)', true]]);
});

test('flattenFormLayout: an empty or missing layout gives no controls', () => {
  assert.deepStrictEqual(flattenFormLayout({}), []);
  assert.deepStrictEqual(flattenFormLayout(null), []);
});

// ── checkFieldOnForm ──────────────────────────────────────────────────────────

test('checkFieldOnForm: the same field is visible on one form and hidden on the other', () => {
  assert.equal(checkFieldOnForm({ field: 'Custom.Notes', controls: flattenFormLayout(DEFAULT_LAYOUT) }).status, 'visible');
  const v = checkFieldOnForm({ field: 'Custom.Notes', controls: flattenFormLayout(ITEM_LAYOUT) });
  assert.equal(v.status, 'hidden');
  assert.equal(v.control.label, 'Notes');
});

test('checkFieldOnForm: a field with no control is absent; the reference is matched case-insensitively', () => {
  const controls = flattenFormLayout(ITEM_LAYOUT);
  assert.equal(checkFieldOnForm({ field: 'Custom.Gone', controls }).status, 'absent');
  assert.equal(checkFieldOnForm({ field: 'custom.solution', controls }).status, 'visible');
});

test('checkFieldOnForm: a field shown by any one control is visible, even if another copy is hidden', () => {
  const layout = { pages: [page('P', [group('A', [control('Custom.X', 'x', { visible: false })]), group('B', [control('Custom.X', 'x')])])] };
  const v = checkFieldOnForm({ field: 'Custom.X', controls: flattenFormLayout(layout) });
  assert.equal(v.status, 'visible');
  assert.equal(v.control.group, 'B');
});

test('checkFieldOnForm: alternatives are the shown long-form fields, without the target, with their state', () => {
  const v = checkFieldOnForm({
    field: 'Custom.Notes',
    controls: flattenFormLayout(ITEM_LAYOUT),
    values: { 'Microsoft.VSTS.TCM.ReproSteps': '<p>steps</p>', 'Custom.Solution': '<p>-</p>' },
  });
  assert.deepStrictEqual(v.alternatives.map((a) => [a.referenceName, a.state]), [
    ['Microsoft.VSTS.TCM.ReproSteps', 'filled'],
    ['Custom.Solution', 'placeholder'],
  ]);
});

test('isLongFormFieldType: html, plainText and history are long text; the rest is not', () => {
  for (const t of ['html', 'plainText', 'history']) assert.equal(isLongFormFieldType(t), true, t);
  for (const t of ['string', 'integer', 'dateTime', 'double', '', undefined]) assert.equal(isLongFormFieldType(t), false, String(t));
});

// ── withWorkItemProject ───────────────────────────────────────────────────────

test('withWorkItemProject: the item\'s Area path root wins over the saved default project', async () => {
  const original = wi.getWorkItem;
  wi.getWorkItem = async () => ({ fields: { 'System.AreaPath': 'Platform\\Team A' } });
  try {
    const p = await withWorkItemProject({ org: 'contoso', project: 'Default', id: 7 }, {}, {});
    assert.equal(p.project, 'Platform');
    const explicit = await withWorkItemProject({ org: 'contoso', project: 'Default', id: 7 }, {}, { project: 'Default' });
    assert.equal(explicit.project, 'Default');
  } finally {
    wi.getWorkItem = original;
  }
});

// ── the CLI against a fake Azure ──────────────────────────────────────────────

function fakeAzure() {
  const writes = [];
  const json = (res, body, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = decodeURIComponent(req.url);
      const item = { id: 7, rev: 3, fields: { 'System.AreaPath': 'Platform\\Team A', 'System.WorkItemType': 'Bug', 'System.Title': 'A bug' } };
      if (req.method === 'PATCH' && /\/_apis\/wit\/workItems\/7\b/i.test(url)) {
        writes.push(JSON.parse(Buffer.concat(chunks).toString() || '[]'));
        return json(res, { ...item, rev: 4 });
      }
      if (/\/_apis\/wit\/workItems\/7\b/i.test(url)) return json(res, item);
      const proj = url.match(/\/_apis\/projects\/([^?]+)\?/);
      if (proj) return json(res, { name: proj[1], capabilities: { processTemplate: { templateTypeId: `proc-${proj[1]}`, templateName: `${proj[1]} process` } } });
      if (/\/_apis\/work\/processes\/[^/]+\/workItemTypes\?/.test(url)) return json(res, { value: [{ name: 'Bug', referenceName: 'Proc.Bug' }] });
      if (/\/proc-Platform\/workItemTypes\/Proc\.Bug\/layout/.test(url)) return json(res, ITEM_LAYOUT);
      if (/\/proc-Default\/workItemTypes\/Proc\.Bug\/layout/.test(url)) return json(res, DEFAULT_LAYOUT);
      if (/\/_apis\/wit\/fields\/Custom\.Free\?/.test(url)) return json(res, { referenceName: 'Custom.Free', type: 'string' });
      if (/\/_apis\/wit\/fields\/Custom\.Gone\?/.test(url)) return json(res, { referenceName: 'Custom.Gone', type: 'html' });
      return json(res, { message: `not faked: ${req.method} ${url}` }, 404);
    });
  });
  return { server, writes };
}

function runCli(port, args) {
  const env = {
    ...process.env,
    AZURE_PAT: 'x', AZURE_ORG: 'contoso', AZURE_PROJECT: 'Default', AZURE_BASE_URL: `http://127.0.0.1:${port}`,
    AZURE_CONFIG_FILE: path.join(os.tmpdir(), `azc-test-none-${process.pid}.json`), AZURE_PROFILE: '',
  };
  return new Promise((resolve) => {
    execFile(process.execPath, [path.join(__dirname, '..', 'index.js'), ...args], { env }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code : 0, stdout, stderr });
    });
  });
}

async function withFake(fn) {
  const fake = fakeAzure();
  await new Promise((r) => fake.server.listen(0, '127.0.0.1', r));
  try { await fn(fake.server.address().port, fake.writes); } finally { fake.server.close(); }
}

test('wi set-field: a field the item\'s form hides is refused, even though the default project shows it', async () => {
  await withFake(async (port, writes) => {
    const r = await runCli(port, ['wi', 'set-field', '7', 'Custom.Notes', 'some text']);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /lives in "Platform"/);
    assert.match(r.stderr, /Refusing to write "Custom\.Notes": it is on the "Bug" form of project "Platform" \(process "Platform process"\) but HIDDEN there/);
    assert.match(r.stderr, /"Solution"\s+->\s+Custom\.Solution\s+\(empty\)/);
    assert.match(r.stderr, /Nothing was written/);
    assert.equal(writes.length, 0);
  });
});

test('wi set-field --dry-run: the refusal comes before the preview', async () => {
  await withFake(async (port) => {
    const r = await runCli(port, ['wi', 'set-field', '7', 'Custom.Notes', 'some text', '--dry-run']);
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.stdout, /DRY RUN/);
  });
});

test('wi set-field: a shown field is written, and the output says where it shows and links the item\'s project', async () => {
  await withFake(async (port, writes) => {
    const r = await runCli(port, ['wi', 'set-field', '7', 'Custom.Solution', 'some text']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(writes.length, 1);
    assert.match(r.stdout, /shown on the form: "Details" › "Solution" \(label "Solution"\)/);
    assert.match(r.stdout, /https:\/\/dev\.azure\.com\/contoso\/Platform\/_workitems\/edit\/7/);
  });
});

test('wi set-field --allow-hidden: the check is skipped on purpose', async () => {
  await withFake(async (port) => {
    const r = await runCli(port, ['wi', 'set-field', '7', 'Custom.Notes', 'some text', '--allow-hidden', '--dry-run']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /DRY RUN/);
  });
});

test('wi set-field: clearing a hidden field is not refused', async () => {
  await withFake(async (port) => {
    const r = await runCli(port, ['wi', 'set-field', '7', 'Custom.Notes', '--allow-empty', '--dry-run']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
  });
});

test('wi set-field: long text for a field with no control is refused; a short typed value goes with a note', async () => {
  await withFake(async (port, writes) => {
    const gone = await runCli(port, ['wi', 'set-field', '7', 'Custom.Gone', 'some text']);
    assert.equal(gone.code, 1);
    assert.match(gone.stderr, /has no control on the "Bug" form of project "Platform"/);
    const free = await runCli(port, ['wi', 'set-field', '7', 'Custom.Free', '5', '--dry-run']);
    assert.equal(free.code, 0, free.stdout + free.stderr);
    assert.match(free.stderr, /has no control on .*written anyway \(a string value/);
    assert.equal(writes.length, 0);
  });
});

test('wi layout: reads the item\'s project form, marks hidden controls and prints the item url', async () => {
  await withFake(async (port) => {
    const r = await runCli(port, ['wi', 'layout', '7']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /project "Platform", process "Platform process"/);
    assert.match(r.stdout, /"Notes"\s+->\s+Custom\.Notes\s+\[Details › Notes\]\s+HIDDEN on the form/);
    assert.doesNotMatch(r.stdout, /Fix applied/);
    assert.match(r.stdout, /https:\/\/dev\.azure\.com\/contoso\/Platform\/_workitems\/edit\/7/);
  });
});
