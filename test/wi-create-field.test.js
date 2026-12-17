'use strict';

// `wi create --field / --body-field`, the picklist check, the validateOnly preflight and the
// TF401320 explanation. Pure helpers first, then the CLI end to end against a fake Azure on an
// ephemeral port. No real org, no PAT. The rule-error body is a fixture shaped like Azure's
// RuleValidationException (test/fixtures/tf401320-create.json), with generic field names.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const wi = require('../lib/workitem');
const { parseArgs } = require('../index.js');

const FIXTURE = fs.readFileSync(path.join(__dirname, 'fixtures', 'tf401320-create.json'), 'utf8');
const VERSION = 'Custom.3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b';

// ── pure ─────────────────────────────────────────────────────────────────────

test('parseArgs: --field repeated becomes a list; given once it stays a plain value', () => {
  const many = parseArgs(['wi', 'create', '--field', 'Custom.A=1', '--field', 'Custom.B=x=y', '--yes']);
  assert.deepStrictEqual(many.flags.field, ['Custom.A=1', 'Custom.B=x=y']);
  assert.strictEqual(parseArgs(['wi', 'comment', '--field', 'Custom.RootCause']).flags.field, 'Custom.RootCause');
  assert.strictEqual(parseArgs(['--title', 'a', '--title', 'b']).flags.title, 'b', 'other flags keep last-wins');
});

test('parseFieldAssignments: cuts at the first "=", keeps every field, a guid ref included', () => {
  const { fields, errors } = wi.parseFieldAssignments(['Custom.Module=Reports', `${VERSION}=x`, 'Custom.Filter=a=b==c']);
  assert.deepStrictEqual(errors, []);
  assert.deepStrictEqual(fields, { 'Custom.Module': 'Reports', [VERSION]: 'x', 'Custom.Filter': 'a=b==c' });
  assert.deepStrictEqual(wi.parseFieldAssignments('Custom.A=1').fields, { 'Custom.A': '1' }, 'a single value works too');
});

test('parseFieldAssignments: every bad entry is reported, none silently dropped', () => {
  const { fields, errors } = wi.parseFieldAssignments(['Module=Reports', 'Custom.A', 'Custom.B=', '=x', 'Custom.C=1', 'custom.c=2', true]);
  assert.deepStrictEqual(fields, { 'Custom.C': '1' });
  assert.strictEqual(errors.length, 6);
  assert.match(errors[0], /"Module" is not a field reference name/);
  assert.match(errors[1], /no "="/);
  assert.match(errors[2], /Custom.B: empty value/);
  assert.match(errors[3], /"" is not a field reference name/);
  assert.match(errors[4], /custom.c: given more than once/);
  assert.match(errors[5], /needs a value/);
});

test('matchAllowedValue: exact passes, case-only difference takes the list spelling, outside is refused', () => {
  assert.deepStrictEqual(wi.matchAllowedValue('Normal', ['Low', 'Normal']), { ok: true, value: 'Normal' });
  assert.deepStrictEqual(wi.matchAllowedValue('normal', ['Low', 'Normal']), { ok: true, value: 'Normal', normalized: true });
  assert.strictEqual(wi.matchAllowedValue('Medium', ['Low', 'Normal']).ok, false);
  assert.deepStrictEqual(wi.matchAllowedValue('anything', []), { ok: true, value: 'anything' }, 'no picklist = free text');
});

test('parseRuleValidationDetails: every field of the TF401320 body, not just the one in "message"', () => {
  const details = wi.parseRuleValidationDetails(`HTTP 400 Bad Request\n${FIXTURE}`);
  assert.deepStrictEqual(details.map((d) => d.ref), [
    'Microsoft.VSTS.TCM.ReproSteps', 'Custom.Customer', 'Custom.Severity', 'Custom.Product', 'Custom.Module', VERSION,
  ]);
  assert.ok(details.every(wi.ruleErrorIsMissing), 'invalidEmpty = required and not sent');
  assert.strictEqual(wi.ruleErrorIsMissing({ flags: ['required', 'invalidListValue'] }), false);
});

test('parseRuleValidationDetails: without the structured list, falls back to the scraped names', () => {
  const d = wi.parseRuleValidationDetails('HTTP 400 Bad Request\n{"message":"TF401320: Rule Error for field Custom.Module. Error code: Required."}');
  assert.deepStrictEqual(d, [{ ref: 'Custom.Module', flags: [], message: null }]);
  assert.deepStrictEqual(wi.parseRuleValidationDetails('HTTP 500 Internal Server Error'), []);
});

// ── CLI against a fake Azure ─────────────────────────────────────────────────

const DEFS = {
  Bug: {
    'Microsoft.VSTS.TCM.ReproSteps': { name: 'Repro Steps', allowedValues: [] },
    'Custom.Customer': { name: 'Customer', allowedValues: ['_General Tenant', 'Acme'] },
    'Custom.Severity': { name: 'Severity', allowedValues: ['Low', 'Normal', 'High'] },
    'Custom.Product': { name: 'Product', allowedValues: ['Platform', 'App'] },
    'Custom.Module': { name: 'Module', allowedValues: [] },
    [VERSION]: { name: 'Version', allowedValues: [] },
  },
  Task: { 'Custom.Module': { name: 'Module', allowedValues: ['Reports', 'Billing'] } },
};
const REQUIRED_BUG = Object.keys(DEFS.Bug);

function fakeAzure({ rejectCreate = false } = {}) {
  const state = { requests: [], writes: [], validations: [] };
  const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
  // What Azure answers to a Bug patch missing required fields: the fixture, cut to those missing.
  const ruleError = (missing) => {
    const body = JSON.parse(FIXTURE);
    body.customProperties.RuleValidationErrors = body.customProperties.RuleValidationErrors.filter((e) => missing.includes(e.fieldReferenceName));
    return body;
  };
  const handler = (req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const [url] = req.url.split('?');
      state.requests.push(`${req.method} ${url}`);
      let m;
      if (req.method === 'GET' && (m = /^\/acme\/P\/_apis\/wit\/workitemtypes\/([^/]+)\/fields\/(.+)$/.exec(url))) {
        const def = (DEFS[decodeURIComponent(m[1])] || {})[decodeURIComponent(m[2])];
        return def ? json(res, 200, { referenceName: decodeURIComponent(m[2]), alwaysRequired: false, ...def })
          : json(res, 404, { message: 'TF51535: Cannot find field.' });
      }
      if (req.method === 'GET' && (m = /^\/acme(?:\/P)?\/_apis\/wit\/workItems\/(\d+)$/i.exec(url))) {
        return json(res, 200, { id: Number(m[1]), fields: { 'System.WorkItemType': 'Product Backlog Item', 'System.TeamProject': 'P', 'System.Title': 'parent', 'System.AreaPath': 'P', 'System.IterationPath': 'P', 'System.AssignedTo': { uniqueName: 'dono@example.com' } } });
      }
      if (req.method === 'POST' && (m = /^\/acme\/P\/_apis\/wit\/workitems\/\$(.+)$/i.exec(url))) {
        const type = decodeURIComponent(m[1]);
        const ops = JSON.parse(raw || '[]');
        const sent = new Set(ops.filter((o) => o.path.startsWith('/fields/')).map((o) => o.path.slice('/fields/'.length)));
        const missing = type === 'Bug' ? REQUIRED_BUG.filter((r) => !sent.has(r)) : [];
        const validateOnly = /[?&]validateOnly=true/.test(req.url);
        (validateOnly ? state.validations : state.writes).push({ type, ops });
        if (missing.length || (rejectCreate && !validateOnly)) return json(res, 400, ruleError(missing.length ? missing : REQUIRED_BUG));
        return json(res, 200, { id: validateOnly ? 0 : 99 });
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azc-create-field-'));
    fs.writeFileSync(path.join(dir, 'b.md'), '## Steps\n\n1. open the report\n2. filter by 40 days\n');
    const fake = fakeAzure(opts);
    const server = http.createServer(fake.handler);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      await fn({ cli: (...args) => runCli(base, args, dir), state: fake.state, body: path.join(dir, 'b.md') });
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

const bugArgs = (body, ...more) => ['wi', 'create', '--project', 'P', '--type', 'Bug', '--title', 'x',
  '--body-file', body, '--from-markdown', '--body-field', 'Microsoft.VSTS.TCM.ReproSteps', ...more];
const ALL = ['--field', 'Custom.Customer=_General Tenant', '--field', 'Custom.Severity=Normal', '--field', 'Custom.Product=Platform',
  '--field', 'Custom.Module=Relatórios', '--field', `${VERSION}=x`];

test('wi create: the preview shows every field of the patch, body in --body-field, and creates nothing', withFake({}, async ({ cli, state, body }) => {
  const r = await cli(...bugArgs(body, ...ALL));
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /DRY RUN — nothing was created/);
  assert.match(r.stdout, /Microsoft.VSTS.TCM.ReproSteps: <h2>Steps<\/h2>/);
  assert.doesNotMatch(r.stdout, /System.Description/, 'the body went to --body-field, not to the description');
  for (const line of ['Custom.Customer: _General Tenant', 'Custom.Severity: Normal', 'Custom.Product: Platform', 'Custom.Module: Relatórios', `${VERSION}: x`]) {
    assert.ok(r.stdout.includes(line), `preview misses "${line}"`);
  }
  assert.strictEqual(state.writes.length, 0);
  assert.strictEqual(state.validations.length, 1, 'the rules ran once with validateOnly');
}));

test('wi create: a required field left out is named in the preview, with its values and the flag to add', withFake({}, async ({ cli, state, body }) => {
  const r = await cli(...bugArgs(body, ...ALL.slice(0, 2), ...ALL.slice(4)));   // no Custom.Severity
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /Azure refuses this Bug — nothing was created/);
  assert.match(r.stderr, /missing: Severity \(Custom.Severity\)/);
  assert.match(r.stderr, /accepts: "Low", "Normal", "High"/);
  assert.match(r.stderr, /add: --field Custom.Severity="<one of the values above>"/);
  assert.doesNotMatch(r.stderr, /Custom.Customer\)/, 'only the field that is missing');
  assert.doesNotMatch(r.stdout, /DRY RUN/);
  assert.strictEqual(state.writes.length, 0);
}));

test('wi create: without any custom field, every required one is listed (long text points to --body-field)', withFake({}, async ({ cli, state }) => {
  const r = await cli('wi', 'create', '--project', 'P', '--type', 'Bug', '--title', 'x');
  assert.strictEqual(r.status, 1);
  for (const ref of REQUIRED_BUG) assert.ok(r.stderr.includes(`(${ref})`), `missing ${ref} not named`);
  assert.match(r.stderr, /--body-field Microsoft.VSTS.TCM.ReproSteps/);
  assert.match(r.stderr, /6 field\(s\) missing, 0 refused/);
  assert.strictEqual(state.writes.length, 0);
}));

test('wi create: a value outside the picklist is refused before Azure is asked to validate', withFake({}, async ({ cli, state, body }) => {
  const r = await cli(...bugArgs(body, ...ALL.map((a) => (a === 'Custom.Severity=Normal' ? 'Custom.Severity=Medium' : a))));
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /Severity \(Custom.Severity\): "Medium" is not an allowed value/);
  assert.match(r.stderr, /accepts: "Low", "Normal", "High"/);
  assert.strictEqual(state.validations.length, 0);
  assert.strictEqual(state.writes.length, 0);
}));

test('wi create: a field the type does not have is refused', withFake({}, async ({ cli, state, body }) => {
  const r = await cli(...bugArgs(body, ...ALL, '--field', 'Custom.Nope=1'));
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /Custom.Nope: not a field of "Bug" in P/);
  assert.strictEqual(state.writes.length, 0);
}));

test('wi create --yes: one POST with every field; a case-only picklist difference is stored in the list spelling', withFake({}, async ({ cli, state, body }) => {
  const r = await cli(...bugArgs(body, ...ALL.map((a) => (a === 'Custom.Severity=Normal' ? 'Custom.Severity=normal' : a)), '--yes'));
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /Created Bug #99: x/);
  assert.strictEqual(state.writes.length, 1);
  const byPath = Object.fromEntries(state.writes[0].ops.map((o) => [o.path, o.value]));
  assert.strictEqual(byPath['/fields/Custom.Severity'], 'Normal');
  assert.strictEqual(byPath['/fields/Custom.Module'], 'Relatórios');
  assert.strictEqual(byPath[`/fields/${VERSION}`], 'x');
  assert.match(byPath['/fields/Microsoft.VSTS.TCM.ReproSteps'], /<h2>Steps<\/h2>/);
  assert.ok(!('/fields/System.Description' in byPath));
}));

test('wi create --yes --no-preflight: a TF401320 on the create itself is explained the same way', withFake({ rejectCreate: true }, async ({ cli, state, body }) => {
  const r = await cli(...bugArgs(body, ...ALL, '--yes', '--no-preflight'));
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /Azure refuses this Bug — nothing was created/);
  assert.match(r.stderr, /Customer \(Custom.Customer\)/);
  assert.strictEqual(state.validations.length, 0);
}));

test('wi create: personal-data-shaped text in a --field is refused; an assignee e-mail is not', withFake({}, async ({ cli, state, body }) => {
  const bad = await cli(...bugArgs(body, ...ALL.map((a) => (a.startsWith('Custom.Module=') ? 'Custom.Module=client 123.456.789-00' : a))));
  assert.strictEqual(bad.status, 1);
  assert.match(bad.stderr, /Custom.Module: 1 × CPF/);
  assert.doesNotMatch(bad.stderr, /123\.456/, 'the matched text is never printed');
  const ok = await cli(...bugArgs(body, ...ALL, '--assignee', 'dev@example.com'));
  assert.strictEqual(ok.status, 0, ok.stderr);
  assert.strictEqual(state.writes.length, 0);
}));

test('wi create: --field may not repeat a field its own flag sets; --body-field needs a body', withFake({}, async ({ cli, body }) => {
  const dup = await cli(...bugArgs(body, ...ALL, '--field', 'System.Title=y'));
  assert.strictEqual(dup.status, 1);
  assert.match(dup.stderr, /--field System.Title: already set by its own flag/);
  const noBody = await cli('wi', 'create', '--project', 'P', '--type', 'Bug', '--title', 'x', '--body-field', 'Microsoft.VSTS.TCM.ReproSteps');
  assert.strictEqual(noBody.status, 1);
  assert.match(noBody.stderr, /--body-field says where the body goes/);
}));

test('wi comment / wi updates: a repeated --field is refused before any request', withFake({}, async ({ cli, state, body }) => {
  const c = await cli('wi', 'comment', '7', '--body-file', body, '--field', 'Custom.A', '--field', 'Custom.B');
  assert.strictEqual(c.status, 1);
  assert.match(c.stderr, /wi comment takes one --field/);
  const u = await cli('wi', 'updates', '7', '--field', 'System.State', '--field', 'System.Title');
  assert.strictEqual(u.status, 1);
  assert.match(u.stderr, /wi updates takes one --field/);
  assert.strictEqual(state.requests.length, 0);
}));

test('wi create-task --field: the extra field is checked against the Task picklist and shown in the preview', withFake({}, async ({ cli, state }) => {
  const ok = await cli('wi', 'create-task', '12', 'T', '--allow-same-level', '--field', 'Custom.Module=reports');
  assert.strictEqual(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /Custom.Module: Reports/);
  assert.match(ok.stdout, /note {7}: Custom.Module: "reports" → "Reports"/);
  const bad = await cli('wi', 'create-task', '12', 'T', '--allow-same-level', '--field', 'Custom.Module=Other');
  assert.strictEqual(bad.status, 1);
  assert.match(bad.stderr, /accepts: "Reports", "Billing"/);
  assert.strictEqual(state.writes.length, 0);
}));

test('wi create-task --area/--iteration/--unassigned: the Task goes where the flags say, with nobody on it', withFake({}, async ({ cli, state }) => {
  const prev = await cli('wi', 'create-task', '12', 'T', '--allow-same-level', '--area', 'P\\Squad', '--iteration', 'P\\Sprint 2', '--unassigned');
  assert.strictEqual(prev.status, 0, prev.stderr);
  assert.match(prev.stdout, /· Development · \(nobody\)/);
  assert.match(prev.stdout, /area {7}: P\\Squad/);
  assert.match(prev.stdout, /iteration {2}: P\\Sprint 2/);
  assert.strictEqual(state.writes.length, 0);
  const r = await cli('wi', 'create-task', '12', 'T', '--allow-same-level', '--area', 'P\\Squad', '--iteration', 'P\\Sprint 2', '--unassigned', '--yes');
  assert.strictEqual(r.status, 0, r.stderr);
  const byPath = Object.fromEntries(state.writes[0].ops.map((o) => [o.path, o.value]));
  assert.strictEqual(byPath['/fields/System.AreaPath'], 'P\\Squad');
  assert.strictEqual(byPath['/fields/System.IterationPath'], 'P\\Sprint 2');
  assert.ok(!('/fields/System.AssignedTo' in byPath));
  const both = await cli('wi', 'create-task', '12', 'T', '--allow-same-level', '--unassigned', '--assignee', 'x@example.com');
  assert.strictEqual(both.status, 1);
  assert.match(both.stderr, /contradict/);
  const bare = await cli('wi', 'create-task', '12', 'T', '--allow-same-level', '--area');
  assert.strictEqual(bare.status, 1);
  assert.match(bare.stderr, /--area needs a value/);
}));
