'use strict';

// `wi complete` and `wi set-estimate`: the hours fields of the item's type are checked and the
// PATCH is preflighted with validateOnly, with or without --state. Pure helper first, then the CLI
// end to end against a fake Azure on an ephemeral port. No real org, no PAT; generic type names.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const { checkHoursFields, completeOps } = require('../lib/tasks');

const CW = 'Microsoft.VSTS.Scheduling.CompletedWork';
const RW = 'Microsoft.VSTS.Scheduling.RemainingWork';
const OE = 'Microsoft.VSTS.Scheduling.OriginalEstimate';
const BASE_FIELDS = ['System.Id', 'System.Title', 'System.State', 'System.AssignedTo', 'System.WorkItemType'];

// The fields each type declares. "Defect" logs hours on a child Task (no CompletedWork),
// "Chore" has no RemainingWork, "Epic" has no hours fields at all.
const TYPES = {
  Task: [...BASE_FIELDS, CW, RW, OE],
  Defect: [...BASE_FIELDS, 'Microsoft.VSTS.Scheduling.Effort', RW, OE],
  Chore: [...BASE_FIELDS, CW, OE],
  Epic: [...BASE_FIELDS],
  Locked: [...BASE_FIELDS, CW, RW, OE],   // its field listing is refused (403)
};
const ITEMS = { 1: 'Task', 2: 'Defect', 3: 'Chore', 4: 'Epic', 5: 'Locked' };

const paths = (ops) => ops.map((o) => o.path.replace('/fields/', ''));

test('checkHoursFields: every field present — ops unchanged', () => {
  const ops = completeOps({ hours: 2 });
  const r = checkHoursFields({ ops, fields: TYPES.Task, primary: CW });
  assert.strictEqual(r.missing, null);
  assert.deepStrictEqual(r.dropped, []);
  assert.deepStrictEqual(r.ops, ops);
});

test('checkHoursFields: the primary field missing is reported, nothing dropped', () => {
  const r = checkHoursFields({ ops: completeOps({ hours: 2 }), fields: TYPES.Defect, primary: CW });
  assert.strictEqual(r.missing, CW);
});

test('checkHoursFields: RemainingWork missing is dropped from the ops, the rest kept', () => {
  const r = checkHoursFields({ ops: completeOps({ hours: 2, state: 'Done' }), fields: TYPES.Chore, primary: CW });
  assert.strictEqual(r.missing, null);
  assert.deepStrictEqual(r.dropped, [RW]);
  assert.deepStrictEqual(paths(r.ops), [CW, 'System.State']);
});

test('checkHoursFields: unknown field list (null) checks nothing', () => {
  const ops = completeOps({ hours: 2 });
  const r = checkHoursFields({ ops, fields: null, primary: CW });
  assert.strictEqual(r.missing, null);
  assert.deepStrictEqual(r.ops, ops);
});

function fakeAzure({ ruleError = false } = {}) {
  const state = { requests: [], writes: [], validations: [] };
  const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const handler = (req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const [url] = req.url.split('?');
      state.requests.push(`${req.method} ${req.url}`);
      let m;
      if (req.method === 'GET' && (m = /^\/acme\/P\/_apis\/wit\/workitemtypes\/([^/]+)\/fields\/?$/i.exec(url))) {
        const type = decodeURIComponent(m[1]);
        if (type === 'Locked') return json(res, 403, { message: 'TF400813: not authorized.' });
        const refs = TYPES[type];
        if (!refs) return json(res, 404, { message: 'TF51535: Cannot find work item type.' });
        return json(res, 200, { count: refs.length, value: refs.map((r) => ({ referenceName: r, name: r.split('.').pop() })) });
      }
      if (req.method === 'GET' && (m = /^\/acme\/P\/_apis\/wit\/workItems\/(\d+)$/i.exec(url))) {
        const type = ITEMS[m[1]];
        if (!type) return json(res, 404, { message: 'TF401232: Work item does not exist.' });
        return json(res, 200, { id: Number(m[1]), fields: { 'System.WorkItemType': type, 'System.TeamProject': 'P', 'System.AreaPath': 'P\\Team', 'System.State': 'In Progress' } });
      }
      if (req.method === 'PATCH' && (m = /^\/acme\/P\/_apis\/wit\/workItems\/(\d+)$/i.exec(url))) {
        const ops = JSON.parse(raw || '[]');
        const validateOnly = /[?&]validateOnly=true/.test(req.url);
        (validateOnly ? state.validations : state.writes).push({ id: Number(m[1]), ops });
        const known = TYPES[ITEMS[m[1]]] || [];
        const unknown = ops.map((o) => o.path.replace('/fields/', '')).find((r) => !known.includes(r));
        if (unknown) return json(res, 400, { message: `TF51535: Cannot find field ${unknown}.` });
        if (ruleError) return json(res, 400, { message: 'TF401320: Rule Error for field Activity. Error code: Required, InvalidEmpty.' });
        return json(res, 200, { id: Number(m[1]), rev: 2 });
      }
      return json(res, 404, { message: `fake: no route for ${req.method} ${url}` });
    });
  };
  return { state, handler };
}

function runCli(base, args, dir) {
  const env = { ...process.env, AZURE_CONFIG_FILE: path.join(dir, 'none.json'), AZURE_PAT: 'dummy', AZURE_ORG: 'acme',
    AZURE_PROJECT: 'P', AZURE_BASE_URL: base, AZURE_MAX_RETRIES: '0' };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js'), ...args], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function withFake(opts, fn) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azc-hours-'));
    const fake = fakeAzure(opts);
    const server = http.createServer(fake.handler);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      await fn({ cli: (...args) => runCli(base, args, dir), state: fake.state });
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

// ── wi complete ──────────────────────────────────────────────────────────────

for (const dry of [false, true]) {
  test(`wi complete: a type without CompletedWork is refused before any PATCH${dry ? ' (--dry-run)' : ''}`, withFake({}, async ({ cli, state }) => {
    const r = await cli('wi', 'complete', '2', '--hours', '3', ...(dry ? ['--dry-run'] : []));
    assert.strictEqual(r.status, 1, r.stdout);
    assert.match(r.stderr, /type "Defect" of project "P" has no CompletedWork \(Microsoft\.VSTS\.Scheduling\.CompletedWork\)/);
    assert.match(r.stderr, /Nothing was written/);
    assert.match(r.stderr, /wi create-task 2 "<title>" --estimate 3 --yes/);
    assert.match(r.stderr, /wi complete <task-id> --hours 3 --state "Done"/);
    assert.doesNotMatch(r.stdout, /DRY RUN|Would set/, 'no preview of a write the type cannot take');
    assert.strictEqual(state.validations.length, 0);
    assert.strictEqual(state.writes.length, 0);
  }));
}

test('wi complete: the refusal suggests the --state that was passed', withFake({}, async ({ cli, state }) => {
  const r = await cli('wi', 'complete', '2', '--hours', '1.5', '--state', 'Closed');
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /wi complete <task-id> --hours 1\.5 --state "Closed"/);
  assert.strictEqual(state.writes.length, 0);
}));

test('wi complete: a type without RemainingWork gets CompletedWork only, and the output says so', withFake({}, async ({ cli, state }) => {
  const r = await cli('wi', 'complete', '3', '--hours', '4');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(state.validations.length, 1);
  assert.strictEqual(state.writes.length, 1);
  assert.deepStrictEqual(paths(state.writes[0].ops), [CW]);
  assert.match(r.stdout, /CompletedWork = 4h/);
  assert.match(r.stdout, /RemainingWork not written \(type "Chore" has no RemainingWork\)/);
}));

test('wi complete: a normal type without --state is preflighted and sends the same PATCH as before', withFake({}, async ({ cli, state }) => {
  const r = await cli('wi', 'complete', '1', '--hours', '6');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(state.validations.length, 1, 'validateOnly ran without --state');
  assert.strictEqual(state.writes.length, 1);
  assert.deepStrictEqual(state.writes[0].ops, completeOps({ hours: 6 }));
  assert.deepStrictEqual(state.validations[0].ops, state.writes[0].ops, 'the PATCH validated is the PATCH sent');
  assert.match(r.stdout, /Work item #1: CompletedWork = 6h, RemainingWork = 0/);
}));

test('wi complete --dry-run without --state: validated by the board, nothing written', withFake({}, async ({ cli, state }) => {
  const r = await cli('wi', 'complete', '1', '--hours', '6', '--dry-run');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /DRY RUN — nothing written to #1 \(validated by the board\)/);
  assert.match(r.stdout, /Would set CompletedWork = 6h, RemainingWork = 0/);
  assert.strictEqual(state.validations.length, 1);
  assert.strictEqual(state.writes.length, 0);
}));

test('wi complete: a rule rejection without --state writes nothing and exits 1', withFake({ ruleError: true }, async ({ cli, state }) => {
  const r = await cli('wi', 'complete', '1', '--hours', '6');
  assert.strictEqual(r.status, 1, r.stdout);
  assert.match(r.stderr, /Cannot record the hours on #1 — the board rejected the update\. Nothing was written\./);
  assert.match(r.stderr, /TF401320/);
  assert.doesNotMatch(r.stderr, /Cannot move/, 'no state was asked for');
  assert.strictEqual(state.writes.length, 0);
}));

test('wi complete: when the type fields cannot be read, the board preflight still runs', withFake({}, async ({ cli, state }) => {
  const r = await cli('wi', 'complete', '5', '--hours', '2');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /could not read the fields of type "Locked"/);
  assert.strictEqual(state.validations.length, 1);
  assert.strictEqual(state.writes.length, 1);
}));

test('wi complete --no-preflight: no type read, no validateOnly — the PATCH goes as today', withFake({}, async ({ cli, state }) => {
  const r = await cli('wi', 'complete', '2', '--hours', '3', '--no-preflight');
  assert.strictEqual(r.status, 1, 'the fake board refuses the unknown field, as Azure does');
  assert.ok(!state.requests.some((q) => /workitemtypes|validateOnly/i.test(q)), state.requests.join('\n'));
  assert.ok(!state.requests.some((q) => q.startsWith('GET')), 'no read at all');
  assert.strictEqual(state.writes.length, 1);
  assert.deepStrictEqual(state.writes[0].ops, completeOps({ hours: 3 }));
}));

test('wi complete --no-preflight --dry-run: says the preflight was skipped and reads nothing', withFake({}, async ({ cli, state }) => {
  const r = await cli('wi', 'complete', '1', '--hours', '6', '--dry-run', '--no-preflight');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /DRY RUN — nothing written to #1 \(preflight skipped by --no-preflight\)/);
  assert.strictEqual(state.requests.length, 0);
}));

// ── wi set-estimate ──────────────────────────────────────────────────────────

for (const dry of [false, true]) {
  test(`wi set-estimate: a type without OriginalEstimate is refused before any PATCH${dry ? ' (--dry-run)' : ''}`, withFake({}, async ({ cli, state }) => {
    const r = await cli('wi', 'set-estimate', '4', '5', ...(dry ? ['--dry-run'] : []));
    assert.strictEqual(r.status, 1, r.stdout);
    assert.match(r.stderr, /type "Epic" of project "P" has no OriginalEstimate \(Microsoft\.VSTS\.Scheduling\.OriginalEstimate\)/);
    assert.match(r.stderr, /wi create-task 4 "<title>" --estimate 5 --yes/);
    assert.doesNotMatch(r.stdout, /DRY RUN|Would set/);
    assert.strictEqual(state.validations.length, 0);
    assert.strictEqual(state.writes.length, 0);
  }));
}

test('wi set-estimate: a type without RemainingWork gets OriginalEstimate only', withFake({}, async ({ cli, state }) => {
  const r = await cli('wi', 'set-estimate', '3', '5');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(paths(state.writes[0].ops), [OE]);
  assert.match(r.stdout, /RemainingWork not written \(type "Chore" has no RemainingWork\)/);
}));

test('wi set-estimate: a normal type is preflighted, --dry-run says validated and writes nothing', withFake({}, async ({ cli, state }) => {
  const dry = await cli('wi', 'set-estimate', '1', '5', '--dry-run');
  assert.strictEqual(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /DRY RUN — nothing written to #1 \(validated by the board\)/);
  assert.match(dry.stdout, /Would set OriginalEstimate = 5, RemainingWork = 5/);
  assert.strictEqual(state.writes.length, 0);
  const r = await cli('wi', 'set-estimate', '1', '5');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(state.validations.length, 2);
  assert.deepStrictEqual(paths(state.writes[0].ops), [OE, RW]);
  assert.match(r.stdout, /Work item #1 estimate set to 5h/);
}));

test('wi set-estimate: a rule rejection writes nothing and exits 1', withFake({ ruleError: true }, async ({ cli, state }) => {
  const r = await cli('wi', 'set-estimate', '1', '5');
  assert.strictEqual(r.status, 1, r.stdout);
  assert.match(r.stderr, /Cannot set the estimate on #1 — the board rejected the update\. Nothing was written\./);
  assert.strictEqual(state.writes.length, 0);
}));
