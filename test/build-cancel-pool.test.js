'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { openStages, parseBuildIds, STAGE_CANCEL_BODY } = require('../lib/build');
const { summarizeQueue, ownersByProject, isGhost, jobState, byTime } = require('../lib/pool');

test('parseBuildIds: spaces and commas, de-duplicated, order kept', () => {
  assert.deepStrictEqual(parseBuildIds(['101,102', '103', '101']), [101, 102, 103]);
  assert.deepStrictEqual(parseBuildIds([undefined, true, '']), []);
});

test('parseBuildIds: a non-numeric id throws, so a typo cancels nothing', () => {
  assert.throws(() => parseBuildIds(['101,1o2']), /Not a build id: "1o2"/);
});

test('openStages: only Stage records not completed, in timeline order', () => {
  const timeline = {
    records: [
      { type: 'Stage', identifier: 'Deploy', name: 'Deploy', state: 'pending', order: 2 },
      { type: 'Job', identifier: 'Test.Unit', name: 'Unit', state: 'inProgress', order: 1 },
      { type: 'Stage', identifier: 'Test', name: 'Test', state: 'inProgress', order: 1 },
      { type: 'Stage', identifier: 'Build', name: 'Build', state: 'completed', order: 0 },
    ],
  };
  assert.deepStrictEqual(openStages(timeline).map((s) => s.identifier), ['Test', 'Deploy']);
  assert.deepStrictEqual(openStages(null), []);
});

test('STAGE_CANCEL_BODY is the stages API cancel payload and cannot be mutated', () => {
  assert.deepStrictEqual({ ...STAGE_CANCEL_BODY }, { state: 'cancel', forceRetryAllJobs: false });
  assert.ok(Object.isFrozen(STAGE_CANCEL_BODY));
});

const job = (requestId, buildId, extra = {}) => ({
  requestId, owner: { id: buildId }, scopeId: 'proj-a', planType: 'Build',
  definition: { name: `pipe-${buildId}` }, queueTime: `2026-01-01T10:0${requestId}:00Z`, ...extra,
});

test('jobState: queued, running and finished', () => {
  assert.strictEqual(jobState(job(1, 10)), 'queued');
  assert.strictEqual(jobState(job(1, 10, { assignTime: 'x' })), 'running');
  assert.strictEqual(jobState(job(1, 10, { assignTime: 'x', result: 'succeeded' })), 'finished');
});

test('isGhost: open job of a completed or cancelling build; never a finished job or an unknown owner', () => {
  assert.strictEqual(isGhost(job(1, 10), 'completed'), true);
  assert.strictEqual(isGhost(job(1, 10, { assignTime: 'x' }), 'cancelling'), true);
  assert.strictEqual(isGhost(job(1, 10), 'inProgress'), false);
  assert.strictEqual(isGhost(job(1, 10), undefined), false);
  assert.strictEqual(isGhost(job(1, 10, { finishTime: 'y' }), 'completed'), false);
});

test('summarizeQueue: queue ordered by queueTime with positions, running apart, ghosts and mine flagged', () => {
  const jobs = [
    job(3, 30),
    job(1, 10),
    job(2, 20, { assignTime: '2026-01-01T11:00:00Z', reservedAgent: { name: 'Agent 1' } }),
    job(4, 40, { result: 'canceled', finishTime: 'z' }),
  ];
  const ownerStatus = new Map([[10, 'completed'], [20, 'inProgress'], [30, 'notStarted']]);
  const { running, queued } = summarizeQueue(jobs, { ownerStatus, highlight: new Set([30]) });
  assert.deepStrictEqual(queued.map((r) => [r.position, r.buildId, r.ghost, r.mine]), [[1, 10, true, false], [2, 30, false, true]]);
  assert.strictEqual(running.length, 1);
  assert.strictEqual(running[0].agent, 'Agent 1');
  assert.strictEqual(running[0].ghost, false);
});

test('ownersByProject: open build-plan jobs grouped by project id; release plans and finished jobs left out', () => {
  const jobs = [
    job(1, 10),
    job(2, 11, { scopeId: 'proj-b' }),
    job(3, 12, { planType: 'Release' }),
    job(4, 13, { finishTime: 'z' }),
    job(5, 10),
  ];
  const m = ownersByProject(jobs);
  assert.deepStrictEqual([...m.keys()], ['proj-a', 'proj-b']);
  assert.deepStrictEqual([...m.get('proj-a')], [10]);
  assert.deepStrictEqual([...m.get('proj-b')], [11]);
});

test('byTime: same second with trimmed fractions sorts by instant, not by text', () => {
  const a = '2026-01-01T10:00:01.8Z';
  const b = '2026-01-01T10:00:01.8033333Z';
  assert.ok(byTime(a, b) < 0);
  assert.ok(String(b).localeCompare(a) < 0, 'as text the order would be wrong');
  assert.deepStrictEqual([b, null, a].sort(byTime), [a, b, null]);
});
