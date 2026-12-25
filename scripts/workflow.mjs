import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { checkWorkflow, limits } from './check-workflow.mjs';
import { fileState, isAncestor, Refusal, requireFact, scope } from './workflow-files.mjs';
import {
  dispatchActions,
  hash,
  implementCovered,
  implementationIds,
  lockOwner,
  marker,
  records,
  repo,
  reviewContext,
  roster,
  run,
  same,
  snapshot,
  source,
  usage,
} from './workflow-github.mjs';
import { dispatchRoles, validateReview } from './workflow-roles.mjs';

function evidence(source, issue, action, runId, reviewer, auxiliary) {
  const archive = records(source.gh, issue.id);
  const { entries } = archive;
  const last = entries.at(-1);
  const data = last?.data;
  const { id, after, head, main } = issue;
  if (action === 'code-review') {
    const others = issue.pending.filter(w => w !== issue.history[0]);
    const otherIds = others.map(w => w.dispatchId).join(', ');
    requireFact(!issue.manual && !others.length,
      '原区还有未确认退出的执行者（' +
      (otherIds ? '派工：' + otherIds : '未匹配活动会话：' + issue.manual) +
      '）；下一步：' + (otherIds
        ? '等待停手或运行 orca orchestration worker-release --dispatch ' + others[0].dispatchId + ' 释放后重试'
        : '等待活动会话结束（done）后再切换 code-review'));
    const reviewIdx = entries.findLastIndex(e => e.data?.action === 'review');
    const reviewEntry = reviewIdx >= 0 ? entries[reviewIdx] : null;
    const onlyRolesAfter = reviewIdx >= 0 && entries.slice(reviewIdx + 1).every(e =>
      e.data?.action === 'role' && e.created === e.time);
    requireFact(onlyRolesAfter && reviewEntry.data.sha === head && isAncestor(source.git, reviewEntry.data.base, main),
      '缺少本轮送审计划或基线、提交已变化；请核对原单送审记录，若提交变更或主线已改写，请先同步分支后重新 deliver、review 并重派评审；下一步：运行 npm run workflow -- deliver ' + id + ' 重新走送审流程');
    if (issue.workspace && /^[a-f0-9]{40}$/.test(reviewEntry.data.base)) {
      const branchMsgs = source.git('log', '--format=%B%x00', reviewEntry.data.base + '..' + head).split('\0').map(s => s.trim()).filter(Boolean);
      if (branchMsgs.length) {
        issue.messages = branchMsgs;
        issue.message = branchMsgs.join('\n');
      }
    }
    const roles = dispatchRoles(source, issue, reviewEntry.data.base, archive, { starting: true });
    return validateReview(source, issue, reviewEntry.data, reviewEntry, entries.slice(0, reviewIdx), '', roles, true);
  }
  const launching = dispatchActions.includes(action);
  const required = { action, base: main, sha: head ?? null, after };
  if (launching) {
    required.round = hash([id, runId]);
    required.context = reviewContext(issue);
    required.dependenciesMet = true;
    required.conflictFree = true;
  }
  if (['claim', 'auto'].includes(action) && issue.restart) {
    requireFact(issue.restart.idle, '共享主区仍有活动，复工前须先核实没有重复执行；下一步：等待主区所有会话进入 done 后重试');
    required.restart = issue.restart.proof;
  }
  if (action === 'auto' && issue.earlier.length) required.earlierChecked = issue.earlier.join(',');
  if (action === 'resume') required.notRetry = true;
  if (action === 'review') Object.assign(required, { ...scope(issue), fileState: fileState(source.git, issue), reviewer, testsPassed: true,
    from: issue.labels.includes('code-review') ? 'code-review' : 'in-progress', auxiliary });
  if (action === 'rework') Object.assign(required, {
    issue: id, context: reviewContext(issue),
    reason: issue.labels.includes('code-review') ? 'review-failed' : 'acceptance-feedback',
  });
  if (['review', 'merge', 'deliver'].includes(action)) required.publishable = true;
  if (action === 'merge') Object.assign(required, {
    testsPassed: true, reviewPassed: true, readOnly: true, previousPreviewVerified: true,
  });
  if (action === 'in-review') Object.assign(required, { previewVerified: true, previewPort: 47632, sceneVerified: true });
  const prior = entries.slice(0, -1);
  const merging = action === 'merge' || action === 'in-review';
  const bound = merging || action === 'review' || action === 'deliver';
  let roleBase = main;
  if (action === 'merge') {
    const reviewEntry = data?.action === 'merge' ? prior.findLast(e => e.data?.action === 'review') : entries.findLast(e => e.data?.action === 'review');
    if (reviewEntry?.data?.action === 'review') {
      requireFact(isAncestor(source.git, reviewEntry.data.base, main),
        '待核实：送审基线 ' + reviewEntry.data.base + ' 不是当前主线 ' + main +
        ' 的祖先（主线可能已改写）；请先同步分支后重新 deliver、review 并重派评审');
    }
    if (/^[a-f0-9]{40}$/.test(reviewEntry?.data?.base)) roleBase = reviewEntry.data.base;
  } else if (action === 'in-review') {
    const scopeEntries = data?.action === 'in-review' ? prior : entries;
    const reviewEntry = scopeEntries.findLast(e => e.data?.action === 'review');
    const gateEntry = data?.action === 'in-review' ? prior.at(-1) : last;
    roleBase = reviewEntry?.data?.action === 'review' ? reviewEntry.data.base : gateEntry?.data?.base;
  }
  if (bound && issue.workspace && /^[a-f0-9]{40}$/.test(roleBase)) {
    const branchMsgs = source.git('log', '--format=%B%x00', roleBase + '..' + head).split('\0').map(s => s.trim()).filter(Boolean);
    if (branchMsgs.length) {
      issue.messages = branchMsgs;
      issue.message = branchMsgs.join('\n');
    }
  }
  const roles = bound ? dispatchRoles(source, issue, roleBase, archive) : [];
  if (bound) Object.assign(required, { issue: id, roster: roster(roles) });
  const example = { ...required };
  if (action === 'in-review') example.scene = '填写已实测的场景和结果';
  if (bound) {
    requireFact(roles.every((r, index) => r.role !== 'implement' || implementCovered(roles, index)),
      '存在未成功结束的实现派工，请先核实执行状态；下一步：确认实现派工成功完成或重新派工完成实现后再交付');
    example.implementations = implementationIds(roles);
  }
  if (action === 'retry' && Number.isSafeInteger(data?.retries) && data.retries >= limits.retries) {
    example.approvedRound = data.retries + 1;
    example.approvedByAjie = true;
    example.approval = '本单仓主单独记录的本轮特批评论 URL';
  }
  if (required.earlierChecked) example.skipped = Object.fromEntries(issue.earlier.map(i => [i, '依赖或冲突']));
  if (action === 'retry') example.retries = '核对后填已用自动返工次数（整数）';
  if (action === 'review') Object.assign(example, {
    passedTests: '本提交实测通过项数（正整数）',
  });
  if (action === 'merge') {
    const plan = entries.findLast(e => e.data?.action === 'review');
    if (plan && /^[0-9a-f]{20}$/.test(plan.data.round) && Array.isArray(plan.data.implementations) &&
        plan.data.implementations.every(id => /^ctx_[a-z0-9]+$/.test(id))) {
      Object.assign(example, { plan: plan.id, round: plan.data.round });
    }
  }
  const hint = '\n下一步：原单仓主另起一行，核实后填写（不得照抄未核实结论）\n' + marker + JSON.stringify(example);
  requireFact(same(data, required), '缺少本轮有效的原单记录或最新记录与动作不一致' + hint);
  if (action === 'in-review') requireFact(typeof data.scene === 'string' && data.scene.trim() &&
    data.scene.trim() !== example.scene, '须先刷新 47632 并在原单记录实测场景与结果' + hint);
  if (bound) {
    requireFact(roles.some(r => r.role === 'implement') &&
      JSON.stringify(data.implementations) === JSON.stringify(implementationIds(roles)) &&
      roles.every(r => r.completed <= last.created && (!r.reconciled || r.reconciled <= last.created)), '实现者遗漏、角色冲突或记录早于派工完成' + hint);
  }
  if (required.earlierChecked) requireFact(issue.earlier.every(i => ['依赖', '冲突'].includes(data.skipped?.[i])),
    '须核实编号更小的 Ready；每单只能填「依赖」或「冲突」' + hint);
  if (launching) requireFact(!prior.some(e => e.data?.round === required.round && e.data.after !== after),
    '本轮已有后续派工，禁止重复启动；下一步：使用新的 --run ID 或切回 resume/retry 核对');
  const conflict = prior.findLast(e => e.data?.action === action &&
    e.data.after === after && e.data.sha === required.sha && e.data.round === required.round);
  if (conflict && JSON.stringify(conflict.data) !== JSON.stringify(data)) {
    requireFact(data.supersedes === conflict.id, '同轮记录冲突，请核实后显式追加 supersedes 数值 ' + conflict.id + hint);
  }
  requireFact(Number.isFinite(last.created) && last.time === last.created, '记录经过编辑，请在原单追加当前证据' + hint);
  const fields = { dependenciesMet: data.dependenciesMet, conflictFree: data.conflictFree, localOnly: !data.publishable };
  if (action === 'retry') {
    const previous = entries.slice(0, -1).map(e => e.data).filter(d => d?.action === 'retry' &&
      d.after !== after && Number.isSafeInteger(d.retries));
    requireFact(Number.isSafeInteger(data.retries) && data.retries >= 0 &&
      previous.every(d => d.retries < data.retries), '返工轮次缺失或回退' + hint);
    fields.retries = data.retries;
    if (data.retries >= limits.retries) {
      const grant = { action: 'approve-retry', issue: id, base: main, sha: head, after,
        context: required.context, round: required.round, approvedRound: data.retries + 1, approvedByAjie: true };
      const approval = prior.at(-1);
      const reference = 'https://github.com/' + repo + '/issues/' + id + '#issuecomment-';
      requireFact(approval && same(approval.data, grant) && approval.created === approval.time &&
        approval.created < last.created && approval.id < last.id &&
        data.approval === reference + approval.id && data.approvedByAjie === true &&
        data.approvedRound === grant.approvedRound &&
        !prior.some(e => e.data?.approval === data.approval),
        '超限须先在原单另发本轮专项授权，复核阿杰原始授权后再填，不可引用普通评论或重复使用\n' +
        marker + JSON.stringify(grant) + hint);
      fields.approvedRound = data.approvedRound;
      fields.approval = data.approval;
      fields.approvedByAjie = data.approvedByAjie;
    }
  }
  if (action === 'deliver') return { ...fields, implementers: roles.filter(r => r.role === 'implement'),
    roleEvidence: roles, declared: data.implementations };
  if (action === 'in-review') {
    const gate = prior.at(-1)?.data;
    requireFact(gate?.action === 'merge' && gate.base !== main && gate.roster === roster(roles) && gate.issue === id && gate.sha === head && gate.after === after &&
      gate.testsPassed === true && gate.readOnly === true && gate.reviewPassed === true &&
      gate.previousPreviewVerified === true && gate.publishable === true && /^[a-f0-9]{40}$/.test(gate.base),
      '缺少对应原单的合入前通过记录；下一步：先完成评审通过与 merge 核验记录并合入 main 后重试');
    try {
      source.git('merge-base', '--is-ancestor', gate.base, main);
    } catch {
      throw new Refusal('待核实：主线不包含送审基线 ' + gate.base + '；下一步：同步分支并重新走 deliver、review 流程');
    }
    return validateReview(source, issue, gate, prior.at(-1), prior.slice(0, -1), hint, roles);
  }
  if (action === 'review' || action === 'merge') {
    return validateReview(source, issue, data, last, prior, hint, roles);
  }
  return fields;
}

export function workflow(argv, read = run, owner = lockOwner) {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true,
    options: { run: { type: 'string' }, agent: { type: 'string' }, role: { type: 'string' }, dispatch: { type: 'string' }, auxiliary: { type: 'boolean', default: false } } });
  const [action, raw] = positionals;
  const number = Number(raw), runId = values.run, reviewer = values.agent;
  const launching = dispatchActions.includes(action);
  requireFact(positionals.length === 2 && /^[1-9]\d*$/.test(raw) && Number.isSafeInteger(number) &&
    (launching || ['audit', 'legacy', 'files-before', 'files-after', 'files-check', 'deliver', 'code-review', 'rework', 'merge', 'in-review'].includes(action)),
  '参数错误；下一步：按格式执行 ' + usage);
  requireFact(!values.auxiliary || action === 'review', '--auxiliary 仅可用于 review；下一步：改用 ' + usage);
  if (action === 'review') requireFact(['antigravity', 'claude', 'codex'].includes(reviewer),
    '请通过 --agent 指定评审代理（antigravity|claude|codex）；下一步：执行 npm run workflow -- review ' + number + ' --run <本轮ID> --agent claude');
  const src = source(read);
  const checkLock = () => {
    if (!launching) return;
    requireFact(runId?.trim() && !/[\r\n]/.test(runId), '请传 --run 本轮ID；下一步：加上 --run <本轮ID> 后重试');
    let held;
    try { held = owner(src.git('rev-parse', '--path-format=absolute', '--git-common-dir')); }
    catch { throw new Refusal('无法核对 miyoo-dispatch.lock/owner；下一步：在 Git 公用目录用 mkdir 建锁并写入 --run ID'); }
    requireFact(held === runId, '认领锁不属于本轮；下一步：确认当前未有他人持锁，并写入本轮 --run ID 到 miyoo-dispatch.lock/owner');
  };
  checkLock();
  const { issues, target, warnings, extraSeats } = snapshot(src, number);
  const audit = checkWorkflow({ issues, action: 'audit', number, warnings, extraSeats });
  const unresolved = issues.filter(i => i.pause && !i.pause.valid);
  if (action === 'audit' && unresolved.length) {
    const hints = unresolved.map(i => i.running ? '#' + i.id + ' 共享主区仍有活动，不可释放；下一步：等待主区会话停手后再对账' :
      '#' + i.id + ' 未核实停手和释放，保留占位。下一步：仓主核对所有认领和派工后补实际原因、恢复条件及有效期：\n' +
        marker + JSON.stringify(i.pause.template));
    throw new Refusal([...audit, ...hints].join('\n'));
  }
  requireFact(!audit.length, audit.join('，'));
  const formatWarnings = extra => {
    const unique = [...new Set([...warnings, ...extra])];
    return unique.length ? '\n告警：\n' + unique.map(w => '- ' + w).join('\n') : '';
  };
  if (action === 'audit') {
    let result = '#' + number + ' 三处状态一致，开放 ' + issues.length +
      (target.pause?.valid ? '，无区暂停已核实释放' : '') +
      '，当前工作区活跃派工 ' + target.pending.length + '，未匹配派工的活动会话 ' + target.manual +
      formatWarnings([]);
    if (target.labels.includes('blocked') && target.labels.some(l => ['in-progress', 'code-review'].includes(l)) && !target.running &&
        target.after && !target.waitingForUser) {
      result += '\n仍占席，仅确认全员停手且只等用户时由仓主补录\n' + marker +
        JSON.stringify({ action: 'pause', after: target.after, sha: target.head, waitingForUser: true, stopped: true });
    }
    return result;
  }
  if (action === 'legacy') {
    requireFact(target.workspace && /^ctx_[a-z0-9]+$/.test(values.dispatch),
      '请传 --dispatch 目标派工ID；下一步：执行 npm run workflow -- legacy ' + number + ' --dispatch <ctx_...>');
    const role = dispatchRoles(src, target, target.main, records(src.gh, number),
      { inspect: values.dispatch, migrate: values.dispatch });
    return '该笔旧派工已核对：' + role + '，不代替交付、验收或独立放行' + formatWarnings([]);
  }
  if (action === 'files-check') {
    requireFact(target.workspace && /^ctx_[a-z0-9]+$/.test(values.dispatch),
      '请传 --dispatch 目标派工ID；下一步：执行 npm run workflow -- files-check ' + number + ' --dispatch <ctx_...>');
    const role = dispatchRoles(src, target, target.main, records(src.gh, number), { inspect: values.dispatch });
    return '仅核对该派工的文件证据：' + role + '，不代替完整历史或放行检查' + formatWarnings([]);
  }
  const runningHint = () => {
    const pendingIds = target.pending.map(w => w.dispatchId).join(', ');
    return (pendingIds ? '（未退出派工：' + pendingIds + '）' : '') +
      (target.manual ? '（未匹配活动会话：' + target.manual + '）' : '') +
      '；下一步：' + (pendingIds
        ? '等待会话停手；若任务已跑完仅终端未释放，执行 orca orchestration worker-release --dispatch ' + target.pending[0].dispatchId + ' 后重试'
        : '等待工作区活动会话进入 done 或关闭后再重试');
  };
  if (action === 'files-before' || action === 'files-after') {
    requireFact(!target.running && target.workspace && !target.labels.includes('blocked'),
      '会话尚在工作、原区未绑定或存在阻塞' + runningHint());
    if (action === 'files-after') {
      const seal = dispatchRoles(src, target, target.main, records(src.gh, number), { capture: true });
      return 'miyoo-files ' + JSON.stringify(seal);
    }
    requireFact(['antigravity', 'claude', 'codex'].includes(reviewer) && runId?.trim() && ['review', 'verify'].includes(values.role),
      '须传 --agent、--run 和 --role review|verify；下一步：补充完整参数后重试');
    return 'miyoo-files ' + JSON.stringify({ phase: 'before', ...scope(target), base: target.main, sha: target.head,
      role: values.role, agent: reviewer, after: target.after, round: hash([number, runId]), state: fileState(src.git, target) });
  }
  if (launching || action === 'deliver' || action === 'merge' || action === 'in-review') {
    requireFact(!target.running, '同一工作区已有执行者或未确认退出，禁止重复操作' + runningHint());
  }
  if (['review', 'resume', 'retry', 'merge', 'deliver', 'code-review', 'rework', 'in-review'].includes(action)) {
    requireFact(target.workspace && target.after,
      '缺少原工作区或派工记录；下一步：先通过 claim 认领并完成派工后再执行 ' + action);
  }
  if (action === 'in-review') {
    requireFact(target.labels.includes('code-review') && !target.labels.includes('blocked') &&
      target.head === target.remote && target.upstream === 'origin/' + target.branch,
      '待验收状态或交付分支不符；下一步：确认处于 code-review 且已推送分支到 origin 后再执行 in-review');
    try {
      src.git('merge-base', '--is-ancestor', target.head, target.main);
    } catch {
      throw new Refusal('待核实：主线不包含分支提交 ' + target.head + '；下一步：先将分支合入本地与远端 main 后再执行 in-review');
    }
  }
  Object.assign(target, evidence(src, target, action, runId, reviewer, values.auxiliary));
  const actualMain = target.main;
  if (['merge', 'in-review'].includes(action)) {
    // 评审期间或合入后 main 可能已推进，复核送审时的基线和同一评审回执。
    target.main = target.review.base;
    try {
      src.git('merge-base', '--is-ancestor', target.main, target.head);
    } catch {
      throw new Refusal('待核实：主线不包含送审基线 ' + target.main + '（分支提交 ' + target.head +
        ' 未包含该基线）；请先同步分支后重新 deliver、review 并重派评审');
    }
  }
  const decision = action === 'auto' ? 'claim' : action === 'in-review' ? 'merge' : action;
  const checkWarnings = [];
  const errors = checkWorkflow({ issues, action: decision, number,
    manual: action === 'claim', reviewer, runId, lockOwner: runId, warnings: checkWarnings, extraSeats });
  requireFact(!errors.length, errors.join('，'));
  checkLock();
  const binding = target.link ? '\n评审结束后、下一次派工前运行 npm run workflow -- files-after ' + number + ' 并将输出原样记录在原单。\n在评审任务书选用行后放入以下两行，正文明确只读评审\nmiyoo-role review\n' + target.link : '';
  const roleHint = ['claim', 'auto', 'resume', 'retry'].includes(action) ?
    '\n实现任务书首行或选用行后写 miyoo-role implement；仅验证写 miyoo-role verify 并明确只读。任务标题以 #' + number + ' 开头。' : '';
  const instruction = target.subject ? '\n评审员仅在核对本轮验收依据且独立通过时，worker_done 使用精确标题\n' + target.subject : '';
  return '#' + number + ' ' + action + ' 核对通过，主线 ' + actualMain +
    (target.head ? '，任务提交 ' + target.head : '') + formatWarnings(checkWarnings) + binding + instruction + roleHint;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    console.log(workflow(process.argv.slice(2)));
  } catch (error) {
    console.error('拒绝执行。' + (error instanceof Refusal ? error.message : '查询失败、返回不完整或参数错误；下一步：检查命令参数、网络及 gh/orca 登录状态。' + usage));
    process.exitCode = 1;
  }
}
