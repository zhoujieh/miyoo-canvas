import { digest, fileSnapshot, isAncestor, Refusal, requireFact, scope, verifyFiles } from './workflow-files.mjs';
import {
  boundary,
  hash,
  implementCovered,
  marker,
  passSubject,
  repo,
  reviewContext,
  reviewLink,
  roster,
  same,
  utc,
} from './workflow-github.mjs';
import { failedRelease, legacyReceipt, legacyRole, replacedStop } from './workflow-migration.mjs';

export function receipt(orca, issue, dispatch, migrating = false) {
  requireFact(/^ctx_[a-z0-9]+$/.test(dispatch) && issue.history.some(w => w.dispatchId === dispatch),
    '派工回执不属于目标工作区；下一步：核对当前工作区绑定的派工 ID 后重试');
  const details = orca('orchestration', 'worker-show', '--dispatch', dispatch, '--full');
  const { dispatch: d, worker } = details;
  const requested = worker.startOptions.agent;
  const agent = worker.startOptions.launch?.effective?.agent ?? requested;
  requireFact(d.id === dispatch && worker.dispatchId === dispatch && worker.worktreeId === issue.workspace.id &&
    typeof agent === 'string' && /^[a-z0-9-]+$/.test(agent) && (requested == null || requested === agent),
    '无法核实回执或 Agent；下一步：用 worker-show 核对派工代理类型与工作区绑定');
  // Orca 的旧派工时间为 UTC SQLite 文本，结束时间为 ISO 8601。
  const stopped = worker.state === 'stopped' && d.status === 'failed';
  const neverStarted = stopped && d.dispatchedAt === null && d.assigneeHandle === null && worker.effects?.length === 0;
  const launched = worker.stage === 'input_accepted' && worker.state === 'ready' && d.status === 'dispatched';
  const failed = worker.state === 'failed' && d.status === 'failed';
  const historical = migrating ? legacyReceipt(orca, issue, issue.history.find(w => w.dispatchId === dispatch), details, agent) : null;
  const releaseProof = failed && !migrating && failedRelease(orca, issue, details, agent);
  const ownerMatched = details.terminalResource?.ownerDispatchId === d.id ||
    (Array.isArray(details.terminalResource?.priorOwnerDispatchIds) &&
      details.terminalResource.priorOwnerDispatchIds.includes(d.id));
  return { dispatch, agent, stopped, neverStarted, launched, ...(historical ? { historical } : {}), ...(failed ? { failed, releaseProof } : {}),
    started: utc(neverStarted ? d.createdAt : d.dispatchedAt), completed: utc(d.completedAt),
    run: d.runId, task: d.taskId, sender: d.assigneeHandle,
    incarnation: d.processIncarnation ?? null,
    endpointId: details.terminalResource?.endpointId ?? null,
    originDispatch: details.terminalResource?.originDispatchId ?? null,
    priorOwners: Array.isArray(details.terminalResource?.priorOwnerDispatchIds) ? details.terminalResource.priorOwnerDispatchIds : [],
    handedOnTo: details.handedOnTo ?? null,
    endpoint: d.processIncarnation && worker.agentTerminalHandle === d.assigneeHandle &&
      worker.startOptions.resolvedWorktreeId === issue.workspace.id &&
      details.terminalResource?.endpointIncarnation === d.processIncarnation &&
      details.terminalResource.worktreeId === issue.workspace.id && details.terminalResource.terminalHandle === d.assigneeHandle &&
      ownerMatched && details.terminalResource.endpointId
      ? digest([d.processIncarnation, details.terminalResource.endpointId]) : null,
    succeeded: worker.state === 'succeeded' && d.status === 'completed' };
}

function sameSession(current, prior) {
  if (current.agent !== prior.agent) return false;
  if (prior.handedOnTo === current.dispatch || current.priorOwners.includes(prior.dispatch)) return true;
  return Boolean(current.incarnation && prior.incarnation === current.incarnation &&
    current.sender && prior.sender === current.sender &&
    (!current.endpointId || !prior.endpointId || current.endpointId === prior.endpointId));
}

// 角色来自目标工作区历次派工的原始任务、回执与候选提交；评论只作受限的历史补证。
export function dispatchRoles(source, issue, base, evidence, { starting, capture, inspect, migrate } = {}) {
  const { git, orca } = source;
  const { entries, files: captures } = evidence;
  const version = { ...scope(issue), base, sha: issue.head };
  requireFact(/^[a-f0-9]{40}$/.test(base), '缺少对应原单的合入前通过记录；下一步：核对原单记录并按提示补齐合入前通过记录');
  const changes = git('log', '--format=%H %ct', base + '..' + issue.head).split('\n').filter(Boolean);
  requireFact(changes.length && changes.every(line => /^[a-f0-9]{40} \d+$/.test(line)),
    '候选提交历史缺失；下一步：确认当前分支在基线之上存在有效提交后重试');
  const commits = changes.map(line => {
    const [sha, time] = line.split(' ');
    return { sha, time: Number(time) * 1000 };
  });
  let state;
  const current = () => state ??= fileSnapshot(git, issue);
  // 原有的实现提交补证沿用仓内协议起点，并受固定迁移上界限制。
  const intro = git('log', '--reverse', '--format=%ct', '-Smiyoo-role', issue.head, '--', 'scripts/workflow.mjs');
  const cutoff = Math.min(Number(intro.split('\n')[0]) * 1000, Date.parse(boundary.time));
  requireFact(Number.isFinite(cutoff) && cutoff >= 0, '无法核实角色协议起点，请核对候选 Git 历史；下一步：确认分支包含完整的 scripts/workflow.mjs 历史');
  const historyIds = new Set(issue.history.map(w => w.dispatchId));
  const strayRoles = entries.filter(e => e.data?.action === 'role' &&
    e.data.base === base && e.data.sha === issue.head && !historyIds.has(e.data.dispatch));
  const strayHint = strayRoles.length
    ? '（评论 ID：' + strayRoles.map(e => e.id).join(',') + '）；下一步：删除该评论或换新提交后重试（执行 gh api -X DELETE repos/' +
      repo + '/issues/comments/' + strayRoles[0].id + '，或 git commit --allow-empty -m "chore: 刷新提交 Refs #' + issue.id +
      '" && git push 后核对本工作区实际派工 ID 重新补登）'
    : '';
  requireFact(!strayRoles.length, '待核实：原单存在指向未知派工 ' + strayRoles.map(e => e.data?.dispatch).join(',') +
    ' 的角色补登记录' + strayHint);
  const runs = new Map();
  const seen = new Set();
  const start = inspect ? issue.history.findIndex(w => w.dispatchId === inspect) : 0;
  requireFact(start >= 0, '待核实：派工不属于本工作区；下一步：通过 worker-list 核对本工作区派工 ID 后重试');
  const hasLegacy = row => entries.some(e => e.data?.action === 'legacy' && e.data.dispatch === row.dispatchId &&
    e.data.base === base && e.data.sha === issue.head);
  const receipts = new Map();
  const lookup = row => {
    if (!receipts.has(row.dispatchId)) {
      receipts.set(row.dispatchId, receipt(orca, issue, row.dispatchId, hasLegacy(row) || migrate === row.dispatchId));
    }
    return receipts.get(row.dispatchId);
  };
  const prepared = new Map();
  const prepareEntry = (pos, trackSeen = false) => {
    if (prepared.has(pos)) return prepared.get(pos);
    const row = issue.history[pos];
    const r = lookup(row);
    const key = r.run + '/' + r.task;
    requireFact(/^run_[\w-]+$/.test(r.run) && /^task_[\w-]+$/.test(r.task) &&
      row.taskId === r.task, r.dispatch + ' 任务归属缺失或重复；下一步：用 task-list 核对任务与派工绑定');
    if (!runs.has(r.run)) {
      const list = orca('orchestration', 'task-list', '--run', r.run, '--full');
      requireFact(list.runId === r.run && list.count === list.tasks.length && !list.truncated && !list.nextCursor,
        '任务列表不完整或跨 Run；下一步：检查 Orca task-list 查询范围后重试');
      runs.set(r.run, list.tasks);
    }
    const matches = runs.get(r.run).filter(t => t.id === r.task);
    requireFact(matches.length === 1 && matches[0].run_id === r.run && matches[0].spec?.trim(),
      r.dispatch + ' 缺少可核实的原任务书；下一步：用 task-list 核对原任务书内容');
    const task = matches[0];
    const result = task.result && JSON.parse(task.result);
    // 同一任务停止后重派时 task-list 只保留最终结果。逐笔查全，同任务的
    // 后继必须独立匹配回执，否则旧派工既不能借用结果也不能忽略重复。
    const replaced = r.historical && r.stopped && result && replacedStop(orca, issue, r, task, result, receipt);
    if (trackSeen) {
      requireFact(!seen.has(key) || replaced, r.dispatch + ' 任务归属缺失或重复；下一步：核对是否存在同任务重复派工');
      seen.add(key);
    }
    const failedStop = row.state === 'stopped' && r.stopped &&
      ((task.status === 'blocked' && !result) || replaced);
    const reported = typeof r.sender === 'string' && r.sender && typeof result?.messageId === 'string' &&
      result.provenance === 'worker_report' && result.reportedBy === r.sender &&
      result.completedBy === r.sender && result.messageId && Array.isArray(result.filesModified) &&
      Math.abs(utc(result.completedAt) - r.completed) < 1000;
    const done = row.state === 'succeeded' && r.succeeded && task.status === 'completed' &&
      reported && result.outcome === 'succeeded';
    // 保留失败历史。既核实进程已退出，也核对失败结果与原任务，不能仅凭失败状态排除写入。
    const failedExit = (r.releaseProof || (r.historical && r.failed)) &&
      ((task.status === 'blocked' && task.result === null) ||
        (task.status === 'failed' && reported && result.outcome === 'failed'));
    const live = starting && row === issue.history[0] && r.launched && row.state === 'ready' &&
      row.liveness === 'live' && task.status === 'dispatched' && !result;
    requireFact((live || ((done || failedStop || failedExit) && r.started <= r.completed)) && utc(task.created_at) <= r.started,
      r.dispatch + ' 派工尚未结束、任务和回执冲突或缺证；下一步：等待派工完成并核对 task-list 与 worker-show 回执');
    const window = commits.filter(({ time }) => time >= r.started && (live || time <= r.completed));
    const lines = task.spec.trim().split(/\r?\n/);
    const links = lines.filter(line => line.startsWith('miyoo-review '));
    const markers = lines.filter(line => /^\s*miyoo-role\b/.test(line));
    const tag = /^miyoo-role (implement|review|verify)$/.exec(markers[0]?.trim())?.[1];
    const legacy = !markers.length && r.started < cutoff;
    const label = r.dispatch + ' 角色证据';
    const validPlacement = Boolean(tag && markers.length === 1 && (lines[0] === markers[0] ||
      (/^选用/.test(lines[0]) && lines.filter(l => l.trim())[1] === markers[0])));
    if (!r.historical) {
      requireFact(markers.length <= 1,
        label + '缺失或标记冲突；下一步：核对任务书 miyoo-role 标记，必要时按提示在原单补登或重派');
    } else {
      requireFact(!markers.length || validPlacement,
        label + '缺失或标记冲突，请逐笔核对 legacy ' + issue.id + ' --dispatch ' + r.dispatch);
    }
    // 仅检查显式单号字段和协议行。不读取标题及正文的语义。
    const declared = /^(?:Issue\s*)?#(\d+)\b/i.exec(task.task_title?.trim())?.[1];
    requireFact((!declared || Number(declared) === issue.id) && links.length <= 1,
      label + '与单号或任务绑定冲突；下一步：确认任务标题以 #' + issue.id + ' 开头且最多含一条 miyoo-review 行');
    r.link = links[0] ?? null;
    r.message = replaced ? null : result?.messageId;
    const files = replaced ? [] : result?.filesModified ?? [];
    const binding = { ...version, dispatch: r.dispatch,
      taskProof: digest([r.run, r.task, task.created_at, markers, links]),
      receiptProof: digest([r, task.status, files, window]) };
    const item = { pos, row, r, task, failedExit, live, window, markers, tag, legacy, validPlacement, label, files, binding };
    prepared.set(pos, item);
    return item;
  };

  const count = capture || inspect ? 1 : issue.history.length - start;
  for (let i = 0; i < count; i++) prepareEntry(start + i, true);

  const resolved = new Map();
  const resolveAt = pos => {
    if (resolved.has(pos)) return resolved.get(pos);
    const entry = prepareEntry(pos, false);
    const { r, task, failedExit, live, window, markers, tag, legacy, validPlacement, label, files, binding } = entry;
    const nextStart = pos > 0 && !(pos === start && migrate) ? lookup(issue.history[pos - 1]).started : Infinity;
    if (r.historical) {
      const captured = captures.some(e => e.data.dispatch === r.dispatch || (e.data.phase === 'before' &&
        e.data.after === (issue.history[pos + 1]?.dispatchId ?? null)));
      const assigned = entries.some(e => e.data?.action === 'role' && e.data.dispatch === r.dispatch &&
        e.data.sha === issue.head && e.data.base === base);
      requireFact(!live && !r.neverStarted && !(tag === 'implement' && r.succeeded) && !captured && !assigned,
        '旧派工补证冲突，请先核对原角色和同期文件记录；下一步：核对历史派工是否已存在同期快照或补登冲突');
      const res = legacyRole(source, issue, r, task, binding, entries, tag ? [] : window, changes);
      resolved.set(pos, res);
      return res;
    }
    const supplements = entries.filter(e => e.data?.action === 'role' && e.data.dispatch === r.dispatch &&
      e.data.base === binding.base && e.data.sha === binding.sha);
    let classified;
    if (!markers.length && !legacy && !supplements.length && !r.neverStarted) {
      for (let pos2 = pos + 1; pos2 < issue.history.length; pos2++) {
        const priorEntry = prepareEntry(pos2, false);
        if (!sameSession(r, priorEntry.r) || priorEntry.r.neverStarted) continue;
        let parent;
        try {
          parent = resolveAt(pos2);
        } catch (error) {
          throw new Refusal(r.dispatch + ' 追加任务无法继承原派工 ' + priorEntry.r.dispatch + ' 的角色：' +
            (error instanceof Refusal ? error.message : '原派工角色未就绪'));
        }
        if (parent.role === 'legacy') {
          const example = { action: 'role', ...binding, role: 'implement', reason: '填写核实后的补登理由（如：旧派工追加任务）' };
          throw new Refusal(r.dispatch + ' 为旧派工 ' + priorEntry.r.dispatch +
            ' 的追加任务，不能自动继承 legacy 角色；下一步：核实后在原单仓主评论补登：\n' + marker + JSON.stringify(example));
        }
        const inheritedRole = parent.role === 'failed-review' ? 'review' : parent.role;
        if (inheritedRole !== 'implement' && (window.length || files.length)) {
          const example = { action: 'role', ...binding, role: 'implement', reason: '填写核实后的补登理由（如：追加任务实际修改代码）' };
          throw new Refusal(r.dispatch + ' 追加任务继承了只读角色（' + inheritedRole +
            '），但检测到提交或文件修改；下一步：若属实现改动请在原单仓主评论补登为 implement：\n' + marker + JSON.stringify(example));
        }
        classified = { role: inheritedRole, reconciled: parent.reconciled, inherited: true, backRegistered: false };
        break;
      }
    }
    classified ??= classifyRole(git, tag, r, binding, entries, window, files, label, { validPlacement, legacy, issueId: issue.id, live });
    const role = classified.role;
    if (failedExit) requireFact(role === 'review', label + '冲突：失败派工不是只读评审；下一步：核对失败派工职责或补登记录');
    const readOnly = role === 'review' || role === 'verify';
    const evidenceData = readOnly ? verifyFiles({ issue, receipt: r, base, records: captures,
      role, live, capture, current, git, nextStart,
      priorEnd: issue.history[pos + 1] ? lookup(issue.history[pos + 1]).completed : -Infinity }) : {};
    const beforeCapture = readOnly ? captures.filter(e => e.data?.phase === 'before' &&
      e.data.after === (issue.history[pos + 1]?.dispatchId ?? null) &&
      e.created < r.started && e.data.issue === issue.id).at(-1) : null;
    const res = { ...r, role: failedExit ? 'failed-review' : role, live, seal: evidenceData.seal,
      reconciled: classified.reconciled, backRegistered: classified.backRegistered, inherited: classified.inherited,
      beforeAuxiliary: beforeCapture?.data?.auxiliary === true,
      proof: hash([binding, role, evidenceData.proof]) };
    resolved.set(pos, res);
    return res;
  };

  const roles = Array.from({ length: count }, (_, i) => resolveAt(start + i));
  if (!inspect && !capture) {
    for (const rev of roles) {
      if ((rev.role === 'review' || rev.role === 'failed-review') && (rev.backRegistered || rev.inherited) && !rev.beforeAuxiliary) {
        requireFact(!roles.some(impl => ['implement', 'legacy'].includes(impl.role) &&
          impl.agent.toLowerCase() === rev.agent.toLowerCase()),
        rev.dispatch + ' 角色补登冲突：不能将实现者或其同类型代理补登为本提交的独立评审；下一步：改派与实现者不同代理类型的独立评审');
      }
    }
  }
  if (inspect) return roles[0].role;
  if (capture) {
    requireFact(roles[0]?.seal, '待核实：只能采集上一笔已结束的只读派工；下一步：确认上一笔为已结束的 review/verify 派工并有前置 files-before 后重试');
    return roles[0].seal;
  }
  for (const [index, failed] of roles.entries()) {
    if (failed.role !== 'failed-review' && !(failed.role === 'legacy' && !failed.succeeded)) continue;
    requireFact(roles.slice(0, index).some(r => r.role === 'implement' && r.succeeded && r.started >= failed.completed),
      failed.dispatch + (failed.role === 'legacy' ? ' 历史失败或停止' : ' 失败只读评审') +
        '后尚无可核实的成功返修，请核对原区后续实现及时间；下一步：完成返修实现后再交付');
  }
  return roles;
}

function retryCommentHint(supplements, issueId) {
  const ids = supplements.map(e => e.id).filter(Boolean);
  const del = ids.length ? 'gh api -X DELETE repos/' + repo + '/issues/comments/' + ids[0] : '删除原单冲突的 action=role 评论';
  return '删除该评论或换新提交后重试（评论 ID：' + (ids.join(',') || '无') +
    '；执行 ' + del + '，或 git commit --allow-empty -m "chore: 刷新提交 Refs #' + issueId + '" && git push）';
}

function classifyRole(git, tag, r, binding, entries, window, files, label, { validPlacement, legacy, issueId, live } = {}) {
  const supplements = entries.filter(e => e.data?.action === 'role' && e.data.dispatch === r.dispatch &&
    e.data.base === binding.base && e.data.sha === binding.sha);
  const changes = window.length || files.length;
  if (r.neverStarted) {
    requireFact(!changes && !r.message && !supplements.length, label + '未启动记录与实际活动冲突；下一步：' +
      (supplements.length ? retryCommentHint(supplements, issueId) : '核对派工是否实际执行并清理冲突补登'));
    return { role: 'not-started', backRegistered: false };
  }
  if (tag && validPlacement) {
    requireFact(!supplements.length, label + '已声明职责，不得补证覆盖；下一步：' + retryCommentHint(supplements, issueId));
    requireFact(tag === 'implement' || !changes, label + '冲突：提交或文件记录与只读职责不一致，须核实归属；下一步：核对变更归属并退回重做');
    return { role: tag, backRegistered: false };
  }
  if (legacy) {
    // 协议起点前的历史任务没有结构化角色。人工只能补入实现集合，不能以补证排除某个 Agent。
    const record = supplements[0];
    const commit = window.find(c => c.sha === record?.data.commit);
    const example = { action: 'role', ...binding, role: 'implement', commit: '核实后填写派工期内的实际提交 SHA' };
    const reason = label + '不足，待核实：请对照原始派工和 Git 差异核实提交归属；无同期证据不得追补只读。下一步：' +
      (supplements.length ? retryCommentHint(supplements, issueId) + '，并按以下模板重新补登' : '核实后在原单仓主评论补登') +
      (window.length ? '\n' + marker + JSON.stringify(example) : '（当前缺少可关联的提交，请人工对账或运行 legacy ' + issueId + ' --dispatch ' + r.dispatch + '）');
    requireFact(r.succeeded && r.endpoint && commit && supplements.length === 1 &&
      record.created === record.time && record.created >= r.completed &&
      same(record.data, { ...binding, role: 'implement' }), reason);
    const delta = git('diff-tree', '--root', '--no-commit-id', '-r', '-m', '--raw', '-z', commit.sha);
    requireFact(delta.length > 0, reason);
    return { role: 'implement', reconciled: record.created, backRegistered: true };
  }

  // #48: 首行格式错误或缺少标记时，允许仓主在原单按派工 ID、角色与理由补登，不能覆盖已知只读或无前置证据伪补只读。
  const record = supplements[0];
  const example = {
    action: 'role',
    ...binding,
    role: tag || 'implement',
    reason: '核实后填写补登理由（如：首行格式错误）',
  };
  const nextFix = supplements.length
    ? '下一步：已存在无效、编辑或重复的补登评论，请' + retryCommentHint(supplements, issueId)
    : '下一步：请在原单仓主评论补登该次派工的角色（写明 dispatch、role、reason）';
  const reason = label + '缺失或首行格式不符，待核实：' + nextFix +
    '；只读角色仍须原有同期 files-before/after 证据，且不可将实现者补登为评审。\n' + marker + JSON.stringify(example);
  const minTime = live ? r.started : r.completed;
  const roleValue = record?.data?.role;
  const validRole = ['implement', 'review', 'verify'].includes(roleValue) && (!tag || roleValue === tag);
  const validReason = typeof record?.data?.reason === 'string' && record.data.reason.trim() &&
    record.data.reason.trim() !== example.reason;
  const allowedKeys = record?.data && Object.keys(record.data).every(k =>
    ['action', 'role', 'reason', 'commit'].includes(k) || Object.hasOwn(binding, k));
  requireFact(supplements.length === 1 && record.created === record.time &&
    record.created >= minTime && record.created <= Date.now() &&
    same(record.data, binding) && validRole && validReason && allowedKeys, reason);
  if (record.data.commit !== undefined) {
    const commit = window.find(c => c.sha === record.data.commit);
    requireFact(r.succeeded && commit &&
      git('diff-tree', '--root', '--no-commit-id', '-r', '-m', '--raw', '-z', commit.sha).length > 0,
    label + '补登记录的 commit 无效或无实际差异；下一步：' + retryCommentHint(supplements, issueId) + '，核对派工期内真实非空提交 SHA 后重新补登');
  }
  requireFact(roleValue === 'implement' || !changes,
    label + '冲突：该派工存在代码提交或文件变更，不能补登为只读角色（' + roleValue + '）；下一步：' +
    retryCommentHint(supplements, issueId) + '，改为补登 implement 或退回重做');
  return { role: roleValue, reconciled: record.created, backRegistered: true };
}

export function deliveryEvidence(entries, issue, base, roles) {
  const delivery = entries.findLast(e => e.data?.action === 'deliver');
  const index = roles.findIndex(r => r.dispatch === delivery?.data.after);
  const implIds = roles.filter(r => r.role === 'implement').map(r => r.dispatch);
  requireFact(index >= 0 && delivery.time === delivery.created &&
    roles.slice(0, index).every(r => !['legacy', 'implement'].includes(r.role) && r.started > delivery.created) &&
    roles.slice(index).every(r => r.completed <= delivery.created && (!r.reconciled || r.reconciled <= delivery.created)) &&
    same(delivery.data, { issue: issue.id, base, sha: issue.head, publishable: true, roster: roster(roles.slice(index)) }) &&
    JSON.stringify(delivery.data.implementations) === JSON.stringify(implIds),
    '交付角色记录缺失、已改写或不覆盖完整实现集合，请先重新核实 deliver；下一步：运行 npm run workflow -- deliver ' + issue.id + ' 并在原单补齐最新交付记录');
  return delivery;
}

export function verifyVerdict(orca, review, subject) {
  requireFact(/^run_[a-z0-9]+$/.test(review.run) && /^task_[a-z0-9]+$/.test(review.task) &&
    typeof review.sender === 'string' && review.sender,
  '评审派工缺少来源；下一步：用 worker-show 核对评审派工的 run/task/sender 后重试');
  const mailbox = 'run:' + review.run;
  const { messages } = orca('orchestration', 'inbox', '--terminal', mailbox, '--limit', '100', '--full');
  const verdicts = [];
  for (const msg of messages) {
    if (msg.type !== 'worker_done' || msg.run_id !== review.run || msg.to_handle !== mailbox ||
        msg.from_handle !== review.sender) continue;
    const payload = JSON.parse(msg.payload);
    if (payload.dispatchId === review.dispatch) verdicts.push({ msg, payload });
  }
  const verdict = verdicts[0];
  requireFact(verdicts.length === 1 && verdict.payload.taskId === review.task &&
    verdict.payload.outcome === 'succeeded' && verdict.msg.subject === subject &&
    Math.floor(review.completed / 1000) === Math.floor(Date.parse(verdict.msg.created_at) / 1000),
  '未查到本次派工唯一匹配的独立评审通过回执；下一步：确认评审员已发送精确标题的 worker_done，若未通过请执行 rework 退回开发');
  return verdict.msg.id;
}

export function validateReview(source, issue, data, last, prior, hint, roles, starting = false) {
  const { after, id, workspace, history } = issue;
  const merging = data.action === 'merge';
  const dispatched = merging || starting;
  const reviewIdx = merging ? prior.findLastIndex(e => e.data?.action === 'review') : -1;
  const onlyRolesBetween = !merging || (reviewIdx >= 0 &&
    prior.slice(reviewIdx + 1).every(e => e.data?.action === 'role' && e.created === e.time));
  const record = merging ? (onlyRolesBetween ? prior[reviewIdx] : null) : last;
  const plan = record?.data;
  const ids = data.implementations;
  requireFact(Array.isArray(ids) && ids.length && new Set(ids).size === ids.length, '缺少唯一实现派工清单' + hint);
  requireFact(record && Number.isSafeInteger(record.id) && record.time === record.created &&
    /^[a-f0-9]{40}$/.test(plan?.base) &&
    same(plan, { action: 'review', issue: id, sha: issue.head, context: reviewContext(issue, plan?.from),
      publishable: true, dependenciesMet: true, conflictFree: true, testsPassed: true }) &&
    /^[0-9a-f]{20}$/.test(plan.round) && Number.isSafeInteger(plan.passedTests) && plan.passedTests > 0 &&
    ['in-progress', 'code-review'].includes(plan.from) && typeof plan.auxiliary === 'boolean' &&
    (issue.labels.includes(plan.from) || (plan.from === 'in-progress' && issue.labels.includes('code-review'))) &&
    plan.after === history[dispatched ? 1 : 0]?.dispatchId && plan.after &&
    JSON.stringify(plan.implementations) === JSON.stringify(ids),
    '缺少本轮同版本、同工作区及相同实现清单的有效送审和验收记录' + hint);
  requireFact(merging ? isAncestor(source.git, plan.base, data.base) : plan.base === data.base,
    '待核实：送审基线 ' + plan.base + ' 不是合入目标基线 ' + data.base +
    ' 的祖先（主线可能已改写或送审基线无效）；请核对主线与原单基线，若主线已改写须同步分支后重新 deliver、review 并重派评审' + hint);
  const planned = dispatched ? roles.slice(1) : roles;
  const delivery = deliveryEvidence(prior, issue, plan.base, planned);
  requireFact(plan.roster === roster(planned) && delivery.created <= record.created && delivery.id < record.id &&
    planned.every(r => r.completed <= record.created),
  '角色记录与交付或送审不一致；下一步：按当前派工清单重新执行 deliver 与 review 送审');
  const implementers = roles.filter(r => r.role === 'implement');
  const fields = { implementers, roleEvidence: roles, declared: ids, localOnly: !data.publishable,
    dependenciesMet: data.dependenciesMet, conflictFree: data.conflictFree };
  requireFact(roles.every((r, index) => r.role !== 'implement' || (implementCovered(roles, index) && r.completed <= record.created)),
    '实施派工未成功结束或晚于送审；下一步：等待实施派工完成后重新送审');
  const subject = passSubject(issue, record);
  const link = reviewLink(plan, record.id);
  if (!dispatched) return { ...fields, auxiliary: plan.auxiliary, link, subject: plan.auxiliary ? null : subject };
  const review = roles[0];
  requireFact(review.role === 'review' && review.link === link && review.agent === plan.reviewer &&
    record.created < review.started && (review.live || review.succeeded),
  '评审类型、启动时间、原任务绑定或评审派工不符；下一步：核对评审任务书 miyoo-role/miyoo-review 绑定并确认在送审后派工');
  if (starting) return { ...fields, review, reviewStarted: true, auxiliary: plan.auxiliary };
  requireFact(!plan.auxiliary, '辅助复核不能放行；下一步：改派异构独立评审后再执行 merge');
  requireFact(data.plan === record.id && data.round === plan.round && record.id < last.id &&
    last.created === last.time && !prior.slice(0, -1).some(e => e.data?.action === 'merge' && e.data.after === after),
    '合入记录未绑定本轮送审或回执已用' + hint);
  requireFact(history[0]?.state === 'succeeded' && review.succeeded && review.agent === plan.reviewer && after !== plan.after &&
    record.created < review.started && review.started <= review.completed && review.completed <= last.created,
  '评审类型或时序错误，评审停止或记录早于评审完成；下一步：确认评审派工成功结束并在完成后于原单补录 merge 记录');
  const verdictId = verifyVerdict(source.orca, review, subject);
  requireFact(verdictId === review.message, '评审结果与任务回执不一致；下一步：核对评审员 worker_done 回执 messageId 后重试');
  return { ...fields, previousPreviewVerified: data.previousPreviewVerified,
    tests: { passed: plan.testsPassed, sha: plan.sha },
    reviewPlan: { ...plan, workspaceId: workspace.id, created: record.created },
    review: { ...review, verdictId, round: data.round, recorded: last.created, passed: true, issue: id, record: String(last.id),
      workspaceId: workspace.id, readOnly: data.readOnly, sha: plan.sha, base: plan.base } };
}
