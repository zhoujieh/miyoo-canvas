import assert from 'node:assert/strict';
import test from 'node:test';
import { checkWorkflow } from './check-workflow.mjs';

const head = 'a'.repeat(40), main = 'b'.repeat(40), branch = 'issue-7-样例';
const ready = { id: 7, labels: ['ready'], board: 'Ready', closed: false, claimed: false, running: false,
  dependenciesMet: true, conflictFree: true, spec: { goal: '目标', scope: '范围', acceptance: '验收' } };
const merge = { ...ready, labels: ['in-progress'], board: 'In Progress',
  workspace: { issue: 7, status: 'in-progress', name: branch, id: 'w', source: 'auto' },
  delivery: { sha: head, branch, workspaceId: 'w' }, activeBranches: [branch], upstream: 'origin/' + branch,
  previousPreviewVerified: true, main, branch, head, remote: head, localOnly: false, message: '合入 Refs #7',
  tests: { sha: head, passed: true }, implementers: [{ agent: 'a', dispatch: 'one' }, { agent: 'b', dispatch: 'two' }],
  declared: ['one', 'two'], roleEvidence: [
    { role: 'implement', agent: 'a', dispatch: 'one' }, { role: 'implement', agent: 'b', dispatch: 'two' }],
  reviewPlan: { issue: 7, workspaceId: 'w', round: 'round', sha: head, base: main, reviewer: 'c',
    after: 'two', created: 10, passedTests: 25 },
  review: { round: 'round', verdictId: 'receipt', started: 11, completed: 12, recorded: 13, readOnly: true, workspaceId: 'w', sha: head, base: main, agent: 'c', dispatch: 'three', passed: true, issue: 7, record: '评论' } };
const done = { ...merge, labels: [], closed: true, board: 'Done', accepted: head, acceptanceRecord: '通过',
  workspace: { ...merge.workspace, status: 'completed' }, localMainContains: true, remoteMainContains: true,
  saved: true, pushed: true, clean: true, noTerminal: true, noOpenPR: true, noDependents: true, refsRechecked: true };
const run = (action, issue, others = [], extra = {}) =>
  checkWorkflow({ issues: [issue, ...others], action, number: 7, runId: 'r', lockOwner: 'r', ...extra });
function reject(action, issue, changes) {
  for (const change of changes) assert.ok(run(action, { ...issue, ...change }).length, JSON.stringify(change));
}

test('认领核对三处状态、锁、前置和去重后的席位，停工待人释放，五条待验收暂停', () => {
  const busy = Array.from({ length: 4 }, (_, id) => ({ ...ready, id: id + 1,
    labels: ['in-progress'], board: 'In Progress', running: true, claimed: true }));
  assert.deepEqual(run('claim', ready, busy.slice(1)), []);
  assert.ok(run('claim', ready, busy).length);
  Object.assign(busy[0], { labels: ['in-progress', 'blocked'], waitingForUser: true, claimed: false });
  assert.ok(run('claim', ready, busy).length);
  busy[0].running = false;
  assert.deepEqual(run('claim', ready, busy), []);
  const reviews = Array.from({ length: 5 }, (_, id) => ({ ...ready, id: id + 1, labels: ['in-review'], board: 'In Review' }));
  assert.deepEqual(run('claim', ready, reviews.slice(1)), []);
  assert.ok(run('claim', ready, reviews).length);
  assert.ok(run('claim', ready, [], { lockOwner: 'other' }).length);
  reject('claim', ready, [{ labels: [] }, { labels: ['ready', 'blocked'] }, { labels: ['ready', 'in-review'] },
    { board: 'Done' }, { workspace: merge.workspace }, { spec: {} }, { dependenciesMet: false },
    { conflictFree: false }, { claimed: true }, { running: true }]);
});

test('交付、验收和独立评审必须指向同一提交及当前基线', () => {
  assert.deepEqual(run('merge', merge), []);
  reject('merge', merge, [{ reviewPlan: undefined }, { reviewPlan: { ...merge.reviewPlan, after: 'three' } },
    { reviewPlan: { ...merge.reviewPlan, sha: main } }, { previousPreviewVerified: false }, { tests: { passed: true, sha: main } }, { remote: main }, { localOnly: true },
    { message: 'Refs #7 Closes #7' }, { upstream: 'origin/main' }, { activeBranches: [branch, 'other'] },
    ...[{ readOnly: false }, { workspaceId: 'other' }, { agent: 'a' }, { agent: 'b' }, { dispatch: 'two' }, { passed: false }, { issue: 8 },
      { base: head }, { sha: main }, { record: '' }].map(change => ({ review: { ...merge.review, ...change } }))]);
});

test('回收检查精确授权、来源、用户结论、双主线祖先及占用，缺证据即保留', () => {
  assert.deepEqual(run('remove-local', done), []);
  assert.deepEqual(run('remove-remote', { ...done, authorizedBranch: branch }), []);
  reject('remove-remote', done, [{}, { authorizedBranch: 'main' }]);
  reject('remove-local', done, [{ workspace: { ...done.workspace, source: 'manual' } }, { branch: 'main' },
    { accepted: main }, { remote: main }, { running: true }, { acceptanceRecord: '' },
    ...['localMainContains', 'remoteMainContains', 'saved', 'clean', 'pushed', 'noTerminal', 'noOpenPR',
      'noDependents', 'refsRechecked'].map(key => ({ [key]: undefined }))]);
});

test('返工复用原工作区，自动返工最多两轮', () => {
  for (const retries of [0, 1]) assert.deepEqual(run('retry', { ...merge, retries }), []);
  reject('retry', { ...merge, retries: 1 }, [{ retries: 2 }, { retries: undefined },
    { workspace: { ...merge.workspace, id: 'other' } }]);
});

test('状态核对拒绝关闭后残留标签、编号重复和工作区状态错位', () => {
  assert.deepEqual(run('audit', done), []);
  reject('audit', done, [{ labels: ['ready'] }, { workspace: { ...done.workspace, status: 'todo' } },
    { workspace: { ...done.workspace, name: 'issue-8-示例' } }, { workspace: { ...done.workspace, issue: 8 } }]);
  assert.ok(run('audit', done, [done]).length);
  for (const key of Object.keys(ready.spec)) {
    reject('claim', ready, [{ spec: { ...ready.spec, [key]: ' ' } }]);
  }
  reject('merge', merge, [{ tests: { passed: false, sha: head } }, { message: 'Refs #8' },
    { review: { ...merge.review, agent: ' a ' } }, { review: { ...merge.review, agent: 'A' } }]);
});
