'use strict';
const test = require('node:test');
const assert = require('node:assert');
const {
  pendingPolicies, completionBlockers, defaultMergeMessage, buildCompletionBody,
  shortMergeMessage, fitMergeMessage, MAX_COMPLETION_OPTIONS,
} = require('../lib/pr');

const evaluation = (status, isBlocking, type = 'Minimum number of reviewers', id = 1) => ({
  status, configuration: { id, isBlocking, type: { displayName: type }, settings: {} },
});

const activePr = (over = {}) => ({
  pullRequestId: 42,
  title: 'Add the thing',
  description: 'Why it matters.',
  status: 'active',
  isDraft: false,
  mergeStatus: 'succeeded',
  lastMergeSourceCommit: { commitId: 'abcdef1234567890abcdef1234567890abcdef12' },
  ...over,
});

// Seen on a real PR (2026-10-20): votes stayed 5 after a push, but the reviewer policy
// asks for a vote on the last iteration and went back to "queued".
test('pendingPolicies: blocking and not approved only', () => {
  const pending = pendingPolicies([
    evaluation('queued', true, 'Minimum number of reviewers', 377),
    evaluation('approved', true, 'Required reviewers', 395),
    evaluation('rejected', false, 'Build', 400),
    evaluation('notApplicable', true, 'Build', 401),
    evaluation('running', true, 'Build', 402),
  ]);
  assert.deepStrictEqual(pending.map((x) => [x.id, x.status]), [[377, 'queued'], [402, 'running']]);
});

test('completionBlockers: a clean active PR has none', () => {
  assert.deepStrictEqual(completionBlockers(activePr()), []);
});

test('completionBlockers: conflicts block now, not auto-complete', () => {
  const pr = activePr({ mergeStatus: 'conflicts' });
  assert.match(completionBlockers(pr).join(' '), /conflicts/);
  assert.deepStrictEqual(completionBlockers(pr, { auto: true }), []);
});

test('completionBlockers: draft, closed and a moved head', () => {
  assert.match(completionBlockers(activePr({ isDraft: true })).join(' '), /draft/);
  assert.match(completionBlockers(activePr({ status: 'completed' })).join(' '), /not active/);
  assert.deepStrictEqual(completionBlockers(activePr(), { expectHead: 'abcdef1' }), []);
  assert.match(completionBlockers(activePr(), { expectHead: '1234567' }).join(' '), /does not match/);
});

test('completionBlockers: bypass over a negative vote needs --force', () => {
  const pr = activePr({ reviewers: [{ displayName: 'Ana', vote: 10 }, { displayName: 'Bia', vote: -5 }] });
  assert.match(completionBlockers(pr, { bypass: true }).join(' '), /Bia \(-5\)/);
  assert.deepStrictEqual(completionBlockers(pr, { bypass: true, force: true }), []);
  assert.deepStrictEqual(completionBlockers(pr), []);
});

test('defaultMergeMessage: the web UI shape', () => {
  assert.strictEqual(defaultMergeMessage(activePr(), [7, 8]),
    'Merged PR 42: Add the thing\n\nWhy it matters.\n\nRelated work items: #7, #8');
  assert.strictEqual(defaultMergeMessage(activePr({ description: '' }), []), 'Merged PR 42: Add the thing');
});

test('buildCompletionBody: completes now, pinned to the previewed head', () => {
  const body = buildCompletionBody({ prData: activePr(), message: 'm', bypassReason: 'approved before the merge push' });
  assert.deepStrictEqual(body, {
    status: 'completed',
    lastMergeSourceCommit: { commitId: 'abcdef1234567890abcdef1234567890abcdef12' },
    completionOptions: {
      mergeStrategy: 'noFastForward', deleteSourceBranch: false, transitionWorkItems: false,
      mergeCommitMessage: 'm', bypassPolicy: true, bypassReason: 'approved before the merge push',
    },
  });
});

test('buildCompletionBody: auto-complete sets no status', () => {
  const body = buildCompletionBody({ prData: activePr(), strategy: 'squash', deleteSourceBranch: true, autoCompleteUserId: 'u1' });
  assert.deepStrictEqual(body, {
    autoCompleteSetBy: { id: 'u1' },
    completionOptions: { mergeStrategy: 'squash', deleteSourceBranch: true, transitionWorkItems: false },
  });
});

test('buildCompletionBody: refuses an unknown strategy and bypass with auto', () => {
  assert.throws(() => buildCompletionBody({ prData: activePr(), strategy: 'ff' }), /Unknown merge strategy/);
  assert.throws(() => buildCompletionBody({ prData: activePr(), bypassReason: 'x', autoCompleteUserId: 'u1' }), /do not mix/);
});

// Azure refused a real completion with "Completion options have exceeded the maximum encoded
// length (4138/4000)": a 3875-char description (with accents) in the default merge message.
const longDescription = 'Descrição com acentuação. '.repeat(150).trim();

test('shortMergeMessage: title and work items, no description', () => {
  assert.strictEqual(shortMergeMessage(activePr({ description: longDescription }), [7]),
    'Merged PR 42: Add the thing\n\nRelated work items: #7');
  assert.strictEqual(shortMergeMessage(activePr(), []), 'Merged PR 42: Add the thing');
});

test('fitMergeMessage: a default message that fits is kept', () => {
  const prData = activePr();
  const message = defaultMergeMessage(prData, [7]);
  const fit = fitMergeMessage({ prData, workItemIds: [7], message });
  assert.strictEqual(fit.message, message);
  assert.strictEqual(fit.dropped, false);
  assert.strictEqual(fit.tooLong, false);
  assert.ok(fit.length < MAX_COMPLETION_OPTIONS);
});

test('fitMergeMessage: a default message over the cap drops the description', () => {
  const prData = activePr({ description: longDescription });
  const message = defaultMergeMessage(prData, [7]);
  assert.ok(message.length < MAX_COMPLETION_OPTIONS, 'the message alone fits: only the encoded options pass the cap');
  const fit = fitMergeMessage({ prData, workItemIds: [7], message, options: { deleteSourceBranch: true } });
  assert.strictEqual(fit.dropped, true);
  assert.ok(fit.originalLength > MAX_COMPLETION_OPTIONS);
  assert.strictEqual(fit.message, 'Merged PR 42: Add the thing\n\nRelated work items: #7');
  assert.strictEqual(fit.tooLong, false);
});

test('fitMergeMessage: a message from a file is never rewritten, only flagged', () => {
  const prData = activePr();
  const message = 'x'.repeat(MAX_COMPLETION_OPTIONS);
  const fit = fitMergeMessage({ prData, message, fromFile: true });
  assert.strictEqual(fit.message, message);
  assert.strictEqual(fit.dropped, false);
  assert.strictEqual(fit.tooLong, true);
});

test('fitMergeMessage: the bypass reason counts toward the cap', () => {
  const prData = activePr();
  const message = 'x'.repeat(3800);
  assert.strictEqual(fitMergeMessage({ prData, message, fromFile: true }).tooLong, false);
  const fit = fitMergeMessage({ prData, message, fromFile: true, options: { bypassReason: 'r'.repeat(200) } });
  assert.strictEqual(fit.tooLong, true);
});

test('fitMergeMessage: a newline counts as the two chars of its JSON escape', () => {
  const prData = activePr();
  const plain = fitMergeMessage({ prData, message: 'a'.repeat(10), fromFile: true }).length;
  const lines = fitMergeMessage({ prData, message: 'a\n'.repeat(5), fromFile: true }).length;
  assert.strictEqual(lines - plain, 5);
});
