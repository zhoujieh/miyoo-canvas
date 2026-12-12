import assert from 'node:assert/strict';
import test from 'node:test';
import { checkWorkflow } from './check-workflow.mjs';

const head = 'a'.repeat(40), main = 'b'.repeat(40), branch = 'issue-7-样例';
const ready = { id: 7, labels: ['ready'], board: 'Ready', option: '53ff3fd2', closed: false, claimed: false, running: false,
  dependenciesMet: true, conflictFree: true, spec: { goal: '目标', scope: '范围', acceptance: '验收' } };
const merge = { ...ready, labels: ['code-review'], board: 'Code Review', option: '5c2be68c',
  workspace: { issue: 7, status: 'in-review', comment: '代码评审中 ' + head, name: branch, id: 'w', source: 'auto' },
  delivery: { sha: head, branch, workspaceId: 'w' }, activeBranches: [branch], upstream: 'origin/' + branch,
  previousPreviewVerified: true, main, branch, head, remote: head, localOnly: false, message: '合入 Refs #7',
  tests: { sha: head, passed: true }, implementers: [{ agent: 'a', dispatch: 'one' }, { agent: 'b', dispatch: 'two' }],
  declared: ['one', 'two'], roleEvidence: [
    { role: 'implement', agent: 'a', dispatch: 'one' }, { role: 'implement', agent: 'b', dispatch: 'two' }],
  reviewPlan: { auxiliary: false, issue: 7, workspaceId: 'w', round: 'round', sha: head, base: main, reviewer: 'c',
    after: 'two', created: 10, passedTests: 25 },
  review: { round: 'round', verdictId: 'receipt', started: 11, completed: 12, recorded: 13, readOnly: true, workspaceId: 'w', sha: head, base: main, agent: 'c', dispatch: 'three', passed: true, issue: 7, record: '评论' } };
const developing = { ...merge, labels: ['in-progress'], board: 'In Progress', option: '7eebd2fe',
  workspace: { ...merge.workspace, status: 'in-progress', comment: '返修' } };
const done = { ...merge, labels: [], closed: true, board: 'Done', option: 'c2796c1e', accepted: head, acceptanceRecord: '通过',
  workspace: { ...merge.workspace, status: 'completed' }, localMainContains: true, remoteMainContains: true,
  saved: true, pushed: true, clean: true, noTerminal: true, noOpenPR: true, noDependents: true, refsRechecked: true };
const run = (action, issue, others = [], extra = {}) =>
  checkWorkflow({ issues: [issue, ...others], action, number: 7, runId: 'r', lockOwner: 'r', ...extra });
function reject(action, issue, changes) {
  for (const change of changes) assert.ok(run(action, { ...issue, ...change }).length, JSON.stringify(change));
}

test('认领核对三处状态、锁、前置和去重后的席位，停工待人释放，五条待验收暂停', () => {
  const busy = Array.from({ length: 4 }, (_, id) => ({ ...ready, id: id + 1,
    labels: ['in-progress'], board: 'In Progress', option: '7eebd2fe', running: true, claimed: true }));
  assert.deepEqual(run('claim', ready, busy.slice(1)), []);
  assert.ok(run('claim', ready, busy).length);
  Object.assign(busy[0], { labels: ['in-progress', 'blocked'], waitingForUser: true, claimed: false });
  assert.ok(run('claim', ready, busy).length);
  busy[0].running = false;
  assert.ok(run('claim', ready, busy).length); // 无区单不能仅凭 waitingForUser 释放
  busy[0].workspace = { issue: 1, id: 'w1', status: 'in-progress', name: 'issue-1-样例' };
  assert.deepEqual(run('claim', ready, busy), []);
  const reviews = Array.from({ length: 5 }, (_, id) => ({ ...ready, id: id + 1, labels: ['in-review'], board: 'Awaiting Acceptance', option: 'eabba253', head,
    workspace: { issue: id + 1, id: 'w' + id, status: 'in-review', name: 'issue-' + (id + 1) + '-示例', comment: '待阿杰验收 ' + head } }));
  assert.deepEqual(run('claim', ready, reviews.slice(1)), []);
  assert.ok(run('claim', ready, reviews).length);
  assert.ok(run('claim', ready, [], { lockOwner: 'other' }).length);
  reject('claim', ready, [{ labels: [] }, { labels: ['ready', 'blocked'] }, { labels: ['ready', 'in-review'] },
    { board: 'Done' }, { workspace: merge.workspace }, { spec: {} }, { dependenciesMet: false },
    { conflictFree: false }, { claimed: true }, { running: true }]);
});

test('交付、验收和独立评审必须指向同一提交及当前基线', () => {
  assert.deepEqual(run('merge', merge), []);
  const history = { ...merge, roleEvidence: [...merge.roleEvidence, { role: 'legacy', dispatch: 'past', agent: 'c' }] };
  assert.ok(run('merge', history).some(e => e.includes('评审不独立')));
  assert.ok(run('review', history, [], { reviewer: 'c' }).some(e => e.includes('评审不独立')));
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
  for (const retries of [0, 1]) assert.deepEqual(run('retry', { ...developing, retries }), []);
  reject('retry', { ...developing, retries: 1 }, [{ retries: 2 }, { retries: undefined },
    { workspace: { ...developing.workspace, id: 'other' } }]);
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

test('开发与评审共四席，辅助评审和候合占席，阻塞只在全停等待用户时释放', () => {
  const busy = [1, 2, 3, 4].map(id => ({ ...merge, id,
    workspace: { ...merge.workspace, id: 'w' + id, issue: id, name: 'issue-' + id + '-样例' } }));
  assert.deepEqual(run('claim', ready, busy.slice(1)), []);
  for (const manual of [true, false]) assert.ok(run('claim', ready, busy, { manual }).length);
  Object.assign(busy[0], { labels: ['blocked', 'code-review'], waitingForUser: true, running: true });
  assert.ok(run('claim', ready, busy).length);
  busy[0].running = false;
  assert.deepEqual(run('claim', ready, busy), []);
  const waiting = { ...merge, labels: ['in-review'], board: 'Awaiting Acceptance', option: 'eabba253',
    workspace: { ...merge.workspace, comment: '待阿杰验收 ' + head } };
  assert.deepEqual(run('rework', waiting, busy), []);
  busy[0].claimed = true;
  assert.ok(run('rework', waiting, busy).length);
});

test('审核两种 in-review 分组的看板、备注、版本和互斥标签', () => {
  const waiting = { ...merge, labels: ['in-review'], board: 'Awaiting Acceptance', option: 'eabba253',
    workspace: { ...merge.workspace, comment: '保留旧说明\n代码评审中 aaaaaaa\n待阿杰验收 ' + head.slice(0, 8) } };
  assert.deepEqual(run('audit', waiting), []);
  reject('audit', waiting, [{ board: 'Code Review' }, { option: '5c2be68c' }, { workspace: merge.workspace },
    { labels: ['code-review', 'in-review'] }, { workspace: { ...waiting.workspace, comment: '待阿杰验收 bbbbbbb' } }]);
  reject('audit', merge, [{ workspace: waiting.workspace }, { board: 'Awaiting Acceptance' },
    { labels: ['in-progress', 'code-review'] }, { workspace: { ...merge.workspace, comment: '' } }]);
  reject('merge', merge, [{ ...developing }, { ...waiting }, { reviewPlan: { ...merge.reviewPlan, auxiliary: true } }]);
  assert.deepEqual(run('audit', { ...ready, labels: [], board: 'Backlog', option: '32df0001' }), []);
  reject('claim', ready, [{ labels: [], board: 'Backlog', option: '32df0001' }]);
});
