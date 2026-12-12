import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const stages = {
  backlog: ['Backlog', 'todo'], ready: ['Ready', 'todo'],
  'in-progress': ['In Progress', 'in-progress'], 'in-review': ['In Review', 'in-review'],
  done: ['Done', 'completed'],
};
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const named = value => typeof value === 'string' && value.trim() !== '';

// 消费一次采集的离线快照，不发起派工、推送、合入或删除。
export function checkWorkflow({ issues, action, number, lockOwner, runId }) {
  const errors = [];
  const check = (ok, reason) => { if (!ok) errors.push(reason); };
  const seats = new Set(), reviews = new Set(), seen = new Set();
  for (const issue of issues) {
    const { id, labels, closed, board, workspace, running, claimed } = issue;
    check(Number.isSafeInteger(id) && id > 0 && !seen.has(id), 'Issue 编号无效或重复');
    seen.add(id);
    check(typeof running === 'boolean' && typeof claimed === 'boolean', '#' + id + ' 执行状态缺失');
    const flow = labels.filter(label => ['ready', 'in-progress', 'in-review'].includes(label));
    check(typeof closed === 'boolean' && flow.length <= (closed ? 0 : 1), '#' + id + ' 流转标签冲突');
    const stage = closed ? 'done' : flow[0] ?? 'backlog';
    const [column, status] = stages[stage];
    check(board === column, '#' + id + ' 看板不一致');
    if (workspace) {
      check(named(workspace.id) && workspace.issue === id && workspace.status === status &&
        new RegExp('^issue-' + id + '-.*[一-龥]').test(workspace.name), '#' + id + ' 工作区不一致');
    }
    if (stage === 'in-review') reviews.add(id);
    if (running || claimed || (stage === 'in-progress' &&
      !(labels.includes('blocked') && issue.waitingForUser === true && running === false && claimed === false))) seats.add(id);
  }
  check(seats.size <= 4, '执行超出四席');
  if (action === 'audit') return errors;
  const issue = issues.find(i => i.id === number);
  if (!issue) return [...errors, '目标 Issue 缺失'];
  const { labels, workspace, delivery, review, head, branch } = issue;
  if (action === 'retry') {
    check(!issue.closed && labels.includes('in-progress') && !labels.includes('blocked'), '不可返工');
    check(Number.isInteger(issue.retries) && issue.retries >= 0 && issue.retries < 2, '返工次数超限或缺失');
    check(named(workspace?.id) && workspace.id === delivery?.workspaceId, '返工工作区不符');
    return errors;
  }
  if (action === 'claim') {
    check(named(runId) && lockOwner === runId, '未持有本轮认领锁');
    check(!issue.closed && labels.includes('ready') && !labels.includes('blocked') &&
      issue.claimed === false && issue.running === false, '不可认领');
    check(['goal', 'scope', 'acceptance'].every(key => named(issue.spec?.[key])), '任务书缺项');
    check(issue.dependenciesMet === true && issue.conflictFree === true, '前置或冲突待核');
    check(seats.size < 4 && reviews.size < 5, '无空位或验收积压');
    return errors;
  }
  check(['merge', 'remove-local', 'remove-remote'].includes(action), '动作无效');
  check(named(workspace?.id) && workspace.id === delivery?.workspaceId, '交付工作区不符');
  check(new RegExp('^issue-' + number + '-[一-龥a-zA-Z0-9-]*[一-龥][一-龥a-zA-Z0-9-]*$').test(branch) &&
    branch === delivery?.branch && issue.upstream === 'origin/' + branch &&
    Array.isArray(issue.activeBranches) && issue.activeBranches.length === 1 && issue.activeBranches[0] === branch, '任务分支不符');
  check(sha(head) && head === delivery?.sha && head === issue.remote && issue.localOnly === false, '交付提交或远端不符');
  if (action === 'merge') {
    check(!issue.closed && labels.includes('in-progress') && !labels.includes('blocked'), '不可合入');
    check(issue.previousPreviewVerified === true, '上次预览未核对');
    check(issue.tests?.passed === true && issue.tests.sha === head, '验收提交不符');
    check(review?.passed === true && review.sha === head && review.issue === number && review.readOnly === true &&
      named(workspace?.id) && review.workspaceId === workspace.id &&
      named(review.record) && sha(issue.main) && review.base === issue.main, '评审记录或基线不符');
    check(named(review?.agent) && named(review?.dispatch) && Array.isArray(issue.implementers) &&
      issue.implementers.length && issue.implementers.every(i => named(i.agent) && named(i.dispatch) &&
        i.agent.trim().toLowerCase() !== review.agent.trim().toLowerCase() && i.dispatch.trim() !== review.dispatch.trim()), '评审不独立');
    check(new RegExp('\\bRefs #' + number + '\\b').test(issue.message) &&
      !/\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)\s+#\d+/i.test(issue.message), '提交引用不符');
  } else {
    check(issue.closed && issue.accepted === head && named(issue.acceptanceRecord), '缺少本轮人工验收');
    check(workspace?.source === 'auto' && issue.running === false && issue.claimed === false, '现场不允许回收');
    for (const key of ['localMainContains', 'remoteMainContains', 'clean', 'saved', 'pushed',
      'noTerminal', 'noOpenPR', 'noDependents', 'refsRechecked']) check(issue[key] === true, key);
    if (action === 'remove-remote') check(issue.authorizedBranch === branch, '无精确远端授权');
  }
  return errors;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const errors = checkWorkflow(JSON.parse(readFileSync(process.argv[2] ?? 0, 'utf8')));
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  }
}
