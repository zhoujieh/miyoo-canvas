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
export function checkWorkflow({ issues, action, number, lockOwner, runId, manual, reviewer, warnings = [], extraSeats = 0 }) {
  const errors = [];
  const check = (ok, reason) => { if (!ok) errors.push(reason); };
  const seats = new Set(), reviews = new Set(), seen = new Set();
  for (const issue of issues) {
    const { id, labels, closed, board, workspace, running, claimed } = issue;
    const isTarget = number == null || id === number;
    const recordCheck = (ok, reason) => { if (!ok) (isTarget ? errors : warnings).push(reason); };
    check(Number.isSafeInteger(id) && id > 0 && !seen.has(id), 'Issue 编号无效或重复；下一步：核对快照中的 Issue 编号并去重');
    seen.add(id);
    check(typeof running === 'boolean' && typeof claimed === 'boolean', '#' + id + ' 执行状态缺失；下一步：重新采集工作区与执行者状态');
    const flow = labels.filter(label => ['ready', ...activeStages, 'in-review'].includes(label));
    recordCheck(typeof closed === 'boolean' && flow.length <= (closed ? 0 : 1),
      '#' + id + ' 流转标签冲突；下一步：在 Issue #' + id + ' 保留唯一流转标签并同步看板');
    const stage = closed ? 'done' : flow[0] ?? 'backlog';
    const [column, status, option, note] = stages[stage];
    recordCheck(board === column && issue.option === option,
      '#' + id + ' 看板不一致；下一步：将 Issue #' + id + ' 的看板状态同步为 ' + column);
    const shared = !workspace && labels.includes('blocked') && activeStages.includes(stage);
    if (note && !shared) {
      const notes = workspace?.comment?.split(/\r?\n/).filter(line => /代码评审中|待阿杰验收/.test(line));
      const current = notes?.at(-1) ?? '';
      const version = current.match(/\b[a-f0-9]{7,40}\b/g) ?? [];
      const ok = current.includes(note) && !(current.includes('代码评审中') && current.includes('待阿杰验收')) &&
        sha(issue.head) && version.length === 1 && issue.head.startsWith(version[0]);
      if (!isTarget && stage === 'in-review' && !workspace) {
        recordCheck(false, '#' + id + ' 待验收工作区已回收或备注未同步（仅告警，不阻塞当前单）；下一步：核对 #' + id + ' 是否已完结或补充备注');
      } else {
        recordCheck(ok, '#' + id + ' 工作区备注阶段或版本不一致；下一步：更新工作区备注为「' + note + ' <7位以上提交SHA>」');
      }
    }
    if (workspace) {
      recordCheck(named(workspace.id) && workspace.issue === id && workspace.status === status &&
        new RegExp('^issue-' + id + '-.*[一-龥]').test(workspace.name),
      '#' + id + ' 工作区不一致；下一步：核对工作区绑定的 Issue 编号、状态（' + status + '）与命名');
    }
    if (stage === 'in-review') reviews.add(id);
    if (running || claimed || (activeStages.includes(stage) &&
      !(labels.includes('blocked') && (shared ? issue.pause?.valid === true : issue.waitingForUser === true) &&
        running === false && claimed === false)) || (!isTarget && flow.length > 1 && flow.some(l => activeStages.includes(l)))) seats.add(id);
  }
  check(Number.isSafeInteger(extraSeats) && extraSeats >= 0, '额外占席参数无效；下一步：重新采集工作区与执行者状态');
  const occupied = seats.size + (Number.isSafeInteger(extraSeats) && extraSeats > 0 ? extraSeats : 0);
  check(occupied <= limits.seats, '执行超出四席；下一步：等待在途单停手释放或按无区暂停规则对账后重试');
  if (action === 'audit' && number == null) return errors;
  const issue = issues.find(i => i.id === number);
  if (!issue) return [...errors, '目标 Issue 缺失；下一步：确认 Issue #' + number + ' 为开放状态并重新同步'];
  const { labels, workspace, delivery, review, head, branch } = issue;
  const fresh = !workspace && !labels.some(label => [...activeStages, 'in-review'].includes(label));
  const sharedAudit = action === 'audit' && !workspace && labels.includes('blocked') &&
    labels.some(l => activeStages.includes(l));
  if (!fresh && !sharedAudit) {
    check(named(workspace?.id) && workspace.id === delivery?.workspaceId, '交付工作区不符；下一步：绑定并切回原工作区后重新执行');
    check(new RegExp('^issue-' + number + '-[一-龥a-zA-Z0-9-]*[一-龥][一-龥a-zA-Z0-9-]*$').test(branch) &&
      branch === delivery?.branch && issue.upstream === 'origin/' + branch &&
      Array.isArray(issue.activeBranches) && issue.activeBranches.length === 1 && issue.activeBranches[0] === branch,
    '任务分支不符；下一步：确认分支名为 issue-' + number + '-中文 且设置唯一同名 origin 跟踪分支');
    check(sha(head) && head === delivery?.sha && head === issue.remote, '交付提交或远端不符；下一步：执行 git push 推送当前分支使远端与本地一致');
  }
  if (action === 'audit') return errors;
  const starting = ['claim', 'resume', 'retry', 'review'].includes(action);
  if (starting) {
    check(named(runId) && lockOwner === runId, '未持有本轮认领锁；下一步：确认 miyoo-dispatch.lock/owner 与 --run 一致');
    check(!issue.closed && !labels.includes('blocked') && !issue.running && !issue.claimed, '目标已占用、关闭或阻塞；下一步：等待执行者停手或解除阻塞后再操作');
    check(seats.has(number) ? occupied <= limits.seats : occupied < limits.seats, '无可用席位；下一步：等待在途单停手释放空出四席后再认领');
    check(issue.dependenciesMet === true && issue.conflictFree === true, '前置或冲突待核；下一步：核对前置单据与冲突并在原单记录后重试');
    if (action === 'claim') {
      check(labels.includes('ready'), '不可认领；下一步：确认 Issue #' + number + ' 已标记 ready 后再认领');
      check(['goal', 'scope', 'acceptance'].every(key => named(issue.spec?.[key])), '任务书缺项；下一步：补齐 Issue 正文「目标」「范围」「验收标准」三节');
      check(manual === true || reviews.size < limits.reviews, '自动认领暂停，待验收积压；下一步：先完成待验收单或改用手动 claim 认领');
      return errors;
    }
    check(labels.includes('in-progress') || (action === 'review' && labels.includes('code-review')), '须先退回开发或核对送审阶段；下一步：执行 rework 退回开发或核对阶段标签');
    check(named(workspace?.id) && workspace.id === delivery?.workspaceId, '须复用原工作区；下一步：切回原工作区继续派工');
    if (action === 'retry') {
      check(Number.isSafeInteger(issue.retries) && issue.retries >= 0 &&
        (issue.retries < limits.retries || (issue.approvedByAjie === true && named(issue.approval) && issue.approvedRound === issue.retries + 1)),
      '返工次数超限或缺失；下一步：核对已用返工次数，超限须先在原单记录 approve-retry 专项授权');
      return errors;
    }
    if (action === 'resume') return errors;
  }
  if (action === 'rework') {
    check(seats.has(number) ? occupied <= limits.seats : occupied < limits.seats, '退回开发无可用席位；下一步：等待空出四席后再执行 rework');
    check(!issue.closed && !fresh && !issue.running && !issue.claimed &&
      (labels.includes('code-review') || labels.includes('in-review')), '只有已停手的评审或待验单可退回开发；下一步：确认会话已停手且处于评审或待验阶段');
    return errors;
  }
  check(['deliver', 'review', 'code-review', 'merge', 'remove-local', 'remove-remote'].includes(action), '动作无效；下一步：使用合法动作参数重试');
  check(!fresh && issue.localOnly === false, '缺少可交付的工作区；下一步：确认分支已推送并设置 publishable 为 true');
  if (['deliver', 'review', 'code-review', 'merge'].includes(action)) {
    const allowed = action === 'merge' ? ['code-review'] : action === 'deliver' ? ['in-progress'] : activeStages;
    check(!issue.closed && allowed.some(stage => labels.includes(stage)) && !labels.includes('blocked'), '不在可交付阶段；下一步：核对流转标签与阻塞状态后重试');
    const msgs = Array.isArray(issue.messages) && issue.messages.length ? issue.messages : [issue.message ?? ''];
    const hasRef = msgs.some(m => typeof m === 'string' && new RegExp('\\bRefs #' + number + '\\b').test(m));
    const hasClose = msgs.some(m => typeof m === 'string' && /\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)\s+#\d+/i.test(m));
    check(hasRef && !hasClose, '提交引用不符（分支内任一提交须含 Refs #' + number + '，且不得含 Closes/Fixes/Resolves #n）；下一步：' +
      (hasClose
        ? '移除提交中的 Closes/Fixes/Resolves #n 后重新推送分支'
        : '执行 git commit --allow-empty -m "chore: 补充引用 Refs #' + number + '" && git push'));
    const actual = issue.roleEvidence?.filter(r => r.role === 'implement');
    check(actual?.length && actual.length === issue.implementers?.length && actual.length === issue.declared?.length &&
      actual.every((r, i) => r.dispatch === issue.declared[i] && r.dispatch === issue.implementers[i].dispatch &&
        r.agent === issue.implementers[i].agent), '派工角色与实现者清单不一致；下一步：核对实现派工记录并在原单重新记录 deliver');
    if (action === 'deliver') return errors;
    const agent = action === 'review' ? reviewer : review?.agent;
    if (action === 'code-review') check(issue.reviewStarted === true, '未证实评审启动；下一步：等待评审派工开始执行后再切换 code-review');
    if (action !== 'merge' && issue.auxiliary === true) {
      check(named(agent), '缺少辅助复核者；下一步：通过 --agent 指定复核代理类型');
      return errors;
    }
    check(issue.roleEvidence?.filter(r => r.role === 'legacy').every(r => named(r.agent) &&
      named(agent) && r.agent.trim().toLowerCase() !== agent.trim().toLowerCase()), '旧派工存在实施可能，评审不独立；下一步：改派与旧派工不同代理类型的独立评审');
    check(named(agent) && Array.isArray(issue.implementers) && issue.implementers.length &&
      issue.implementers.every(i => named(i.agent) && named(i.dispatch) &&
        i.agent.trim().toLowerCase() !== agent.trim().toLowerCase()), '评审不独立；下一步：改派与实现者不同代理类型的独立评审');
    if (action !== 'merge') return errors;
    check(!issue.running && !issue.claimed, '尚有执行者；下一步：等待工作区会话完全退出或释放后再执行 merge');

    check(issue.previousPreviewVerified === true, '上次预览未核对；下一步：先刷新 47632 预览并确认 previousPreviewVerified 为 true');
    check(issue.tests?.passed === true && issue.tests.sha === head, '验收提交不符；下一步：针对当前最新提交重跑测试并重新送审');
    check(review?.passed === true && review.sha === head && review.issue === number && review.readOnly === true &&
      named(workspace?.id) && review.workspaceId === workspace.id &&
      named(review.record) && sha(issue.main) && review.base === issue.main, '评审记录或基线不符；下一步：同步最新分支后重新 deliver、review 并重派评审');
    const plan = issue.reviewPlan;
    check(plan?.auxiliary === false && named(plan.round) && plan.round === review?.round && plan.sha === head && plan.base === issue.main &&
      plan.issue === number && plan.workspaceId === workspace?.id && plan.reviewer === review?.agent &&
      named(plan.after) && plan.after !== review?.dispatch && named(review?.verdictId) &&
      Number.isSafeInteger(plan.passedTests) && plan.passedTests > 0 &&
      plan.created < review.started && review.started <= review.completed && review.completed <= review.recorded,
    '送审计划、验收或评审时序不符；下一步：核对送审计划、通过测试数及评审时间先后后重新送审');
    check(named(review?.dispatch) && Array.isArray(issue.implementers) &&
      issue.implementers.every(i => i.dispatch?.trim() !== review.dispatch.trim()), '评审派工冲突；下一步：重新派发独立评审后重试');
  } else {
    check(issue.closed && issue.accepted === head && named(issue.acceptanceRecord), '缺少本轮人工验收；下一步：待阿杰验收通过并关单记录后再回收');
    check(workspace?.source === 'auto' && issue.running === false && issue.claimed === false, '现场不允许回收；下一步：确认自动工作区已完全停手退出后再回收');
    for (const key of ['localMainContains', 'remoteMainContains', 'clean', 'saved', 'pushed',
      'noTerminal', 'noOpenPR', 'noDependents', 'refsRechecked']) check(issue[key] === true, key + ' 未满足；下一步：逐项核实 ' + key + ' 后再回收');
    if (action === 'remove-remote') check(issue.authorizedBranch === branch, '无精确远端授权；下一步：核对 authorizedBranch 与分支名完全一致后再删远端分支');
  }
  return errors;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const warnings = [];
  const errors = checkWorkflow({ ...JSON.parse(readFileSync(process.argv[2] ?? 0, 'utf8')), warnings });
  if (warnings.length) console.warn('告警：\n' + warnings.join('\n'));
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  }
}
