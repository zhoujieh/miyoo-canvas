import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const limits = { seats: 4, reviews: 5, retries: 2 };
const stages = {
  backlog: ['Backlog', 'todo', '32df0001'],
  ready: ['Ready', 'todo', '53ff3fd2'],
  'in-progress': ['In Progress', 'in-progress', '7eebd2fe'],
  'code-review': ['Code Review', 'in-review', '5c2be68c', '代码评审中'],
  'in-review': ['Awaiting Acceptance', 'in-review', 'eabba253', '待阿杰验收'],
  done: ['Done', 'completed', 'c2796c1e'],
};
const activeStages = ['in-progress', 'code-review'];
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const named = value => typeof value === 'string' && value.trim() !== '';

// 消费一次采集的离线快照，不发起派工、推送、合入或删除。
export function checkWorkflow({ issues, action, number, lockOwner, runId, manual, reviewer }) {
  const errors = [];
  const check = (ok, reason) => { if (!ok) errors.push(reason); };
  const seats = new Set(), reviews = new Set(), seen = new Set();
  for (const issue of issues) {
    const { id, labels, closed, board, workspace, running, claimed } = issue;
    check(Number.isSafeInteger(id) && id > 0 && !seen.has(id), 'Issue 编号无效或重复');
    seen.add(id);
    check(typeof running === 'boolean' && typeof claimed === 'boolean', '#' + id + ' 执行状态缺失');
    const flow = labels.filter(label => ['ready', ...activeStages, 'in-review'].includes(label));
    check(typeof closed === 'boolean' && flow.length <= (closed ? 0 : 1), '#' + id + ' 流转标签冲突');
    const stage = closed ? 'done' : flow[0] ?? 'backlog';
    const [column, status, option, note] = stages[stage];
    check(board === column && issue.option === option, '#' + id + ' 看板不一致');
    const shared = !workspace && labels.includes('blocked') && activeStages.includes(stage);
    if (note && !shared) {
      const notes = workspace?.comment?.split(/\r?\n/).filter(line => /代码评审中|待阿杰验收/.test(line));
      const current = notes?.at(-1) ?? '';
      const version = current.match(/\b[a-f0-9]{7,40}\b/g) ?? [];
      check(current.includes(note) && !(current.includes('代码评审中') && current.includes('待阿杰验收')) &&
        sha(issue.head) && version.length === 1 && issue.head.startsWith(version[0]), '#' + id + ' 工作区备注阶段或版本不一致');
    }
    if (workspace) {
      check(named(workspace.id) && workspace.issue === id && workspace.status === status &&
        new RegExp('^issue-' + id + '-.*[一-龥]').test(workspace.name), '#' + id + ' 工作区不一致');
    }
    if (stage === 'in-review') reviews.add(id);
    if (running || claimed || (activeStages.includes(stage) &&
      !(labels.includes('blocked') && (shared ? issue.pause?.valid === true : issue.waitingForUser === true) &&
        running === false && claimed === false))) seats.add(id);
  }
  check(seats.size <= limits.seats, '执行超出四席');
  if (action === 'audit' && number == null) return errors;
  const issue = issues.find(i => i.id === number);
  if (!issue) return [...errors, '目标 Issue 缺失'];
  const { labels, workspace, delivery, review, head, branch } = issue;
  const fresh = !workspace && !labels.some(label => [...activeStages, 'in-review'].includes(label));
  const sharedAudit = action === 'audit' && !workspace && labels.includes('blocked') &&
    labels.some(l => activeStages.includes(l));
  if (!fresh && !sharedAudit) {
    check(named(workspace?.id) && workspace.id === delivery?.workspaceId, '交付工作区不符');
    check(new RegExp('^issue-' + number + '-[一-龥a-zA-Z0-9-]*[一-龥][一-龥a-zA-Z0-9-]*$').test(branch) &&
      branch === delivery?.branch && issue.upstream === 'origin/' + branch &&
      Array.isArray(issue.activeBranches) && issue.activeBranches.length === 1 && issue.activeBranches[0] === branch, '任务分支不符');
    check(sha(head) && head === delivery?.sha && head === issue.remote, '交付提交或远端不符');
  }
  if (action === 'audit') return errors;
  const starting = ['claim', 'resume', 'retry', 'review'].includes(action);
  if (starting) {
    check(named(runId) && lockOwner === runId, '未持有本轮认领锁');
    check(!issue.closed && !labels.includes('blocked') && !issue.running && !issue.claimed, '目标已占用、关闭或阻塞');
    check(seats.has(number) || seats.size < limits.seats, '无可用席位');
    check(issue.dependenciesMet === true && issue.conflictFree === true, '前置或冲突待核');
    if (action === 'claim') {
      check(labels.includes('ready'), '不可认领');
      check(['goal', 'scope', 'acceptance'].every(key => named(issue.spec?.[key])), '任务书缺项');
      check(manual === true || reviews.size < limits.reviews, '自动认领暂停，待验收积压');
      return errors;
    }
    check(labels.includes('in-progress') || (action === 'review' && labels.includes('code-review')), '须先退回开发或核对送审阶段');
    check(named(workspace?.id) && workspace.id === delivery?.workspaceId, '须复用原工作区');
    if (action === 'retry') {
      check(Number.isSafeInteger(issue.retries) && issue.retries >= 0 &&
        (issue.retries < limits.retries || (issue.approvedByAjie === true && named(issue.approval) && issue.approvedRound === issue.retries + 1)), '返工次数超限或缺失');
      return errors;
    }
    if (action === 'resume') return errors;
  }
  if (action === 'rework') {
    check(seats.has(number) || seats.size < limits.seats, '退回开发无可用席位');
    check(!issue.closed && !fresh && !issue.running && !issue.claimed &&
      (labels.includes('code-review') || labels.includes('in-review')), '只有已停手的评审或待验单可退回开发');
    return errors;
  }
  check(['deliver', 'review', 'code-review', 'merge', 'remove-local', 'remove-remote'].includes(action), '动作无效');
  check(!fresh && issue.localOnly === false, '缺少可交付的工作区');
  if (['deliver', 'review', 'code-review', 'merge'].includes(action)) {
    const allowed = action === 'merge' ? ['code-review'] : action === 'deliver' ? ['in-progress'] : activeStages;
    check(!issue.closed && allowed.some(stage => labels.includes(stage)) && !labels.includes('blocked'), '不在可交付阶段');
    check(new RegExp('\\bRefs #' + number + '\\b').test(issue.message) &&
      !/\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)\s+#\d+/i.test(issue.message), '提交引用不符');
    const actual = issue.roleEvidence?.filter(r => r.role === 'implement');
    check(actual?.length && actual.length === issue.implementers?.length && actual.length === issue.declared?.length &&
      actual.every((r, i) => r.dispatch === issue.declared[i] && r.dispatch === issue.implementers[i].dispatch &&
        r.agent === issue.implementers[i].agent), '派工角色与实现者清单不一致');
    if (action === 'deliver') return errors;
    const agent = action === 'review' ? reviewer : review?.agent;
    if (action === 'code-review') check(issue.reviewStarted === true, '未证实评审启动');
    if (action !== 'merge' && issue.auxiliary === true) {
      check(named(agent), '缺少辅助复核者');
      return errors;
    }
    check(issue.roleEvidence?.filter(r => r.role === 'legacy').every(r => named(r.agent) &&
      named(agent) && r.agent.trim().toLowerCase() !== agent.trim().toLowerCase()), '旧派工存在实施可能，评审不独立');
    check(named(agent) && Array.isArray(issue.implementers) && issue.implementers.length &&
      issue.implementers.every(i => named(i.agent) && named(i.dispatch) &&
        i.agent.trim().toLowerCase() !== agent.trim().toLowerCase()), '评审不独立');
    if (action !== 'merge') return errors;
    check(!issue.running && !issue.claimed, '尚有执行者');

    check(issue.previousPreviewVerified === true, '上次预览未核对');
    check(issue.tests?.passed === true && issue.tests.sha === head, '验收提交不符');
    check(review?.passed === true && review.sha === head && review.issue === number && review.readOnly === true &&
      named(workspace?.id) && review.workspaceId === workspace.id &&
      named(review.record) && sha(issue.main) && review.base === issue.main, '评审记录或基线不符');
    const plan = issue.reviewPlan;
    check(plan?.auxiliary === false && named(plan.round) && plan.round === review?.round && plan.sha === head && plan.base === issue.main &&
      plan.issue === number && plan.workspaceId === workspace?.id && plan.reviewer === review?.agent &&
      named(plan.after) && plan.after !== review?.dispatch && named(review?.verdictId) &&
      Number.isSafeInteger(plan.passedTests) && plan.passedTests > 0 &&
      plan.created < review.started && review.started <= review.completed && review.completed <= review.recorded,
    '送审计划、验收或评审时序不符');
    check(named(review?.dispatch) && Array.isArray(issue.implementers) &&
      issue.implementers.every(i => i.dispatch?.trim() !== review.dispatch.trim()), '评审派工冲突');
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
