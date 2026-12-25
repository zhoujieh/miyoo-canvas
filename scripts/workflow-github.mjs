import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest, isAncestor, requireFact } from './workflow-files.mjs';

export const repo = 'zhoujieh/miyoo-canvas';
export const project = 'PVT_kwHOALfIWM4BvaXL';
export const marker = 'miyoo-workflow ';
export const dispatchActions = ['claim', 'auto', 'resume', 'retry', 'review'];
export const usage = 'npm run workflow -- audit|legacy|claim|auto|resume|retry|review|files-before|files-after|files-check|code-review|rework|deliver|merge|in-review <单号> [--run 本轮ID] [--agent 类型] [--role review|verify] [--dispatch 派工ID] [--auxiliary]';
// #27 的授权评论由 GitHub 记时。只认这个不可后移的上界，不能从待审分支、
// 当前时间或补录评论指定切换日期。
export const boundary = { id: 7655588595, time: '2026-12-12T16:29:49Z' };

export const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 20);
export const same = (data, fields) => data && Object.entries(fields).every(([key, value]) => data[key] === value);
export const utc = value => Date.parse(value?.replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)$/, '$1T$2Z'));
export const beforeMigration = time => Number.isFinite(time) && time < Date.parse(boundary.time);
export const roster = roles => hash(roles.map(r => r.proof));
export const implementationIds = roles => roles.filter(r => r.role === 'implement').map(r => r.dispatch);
// 中途被 worker-stop 停止的实现派工，若同工作区其后已有成功实现覆盖则放行；
// 该派工仍保留在 implementers 清单中，维持独立评审异构代理约束。
export const implementCovered = (roles, index) => {
  const current = roles[index];
  return current.succeeded || (current.stopped &&
    roles.slice(0, index).some(next => next.role === 'implement' && next.succeeded && next.started >= current.completed));
};

export function reviewContext(issue, from) {
  // 仅回放开发到评审的合法切换。其它标签、正文及工作区仍须逐项匹配。
  const labels = issue.labels.map(label => from === 'in-progress' && label === 'code-review' ? from : label);
  return hash([issue.bodyHash, issue.workspace?.id, labels.sort()]);
}

export function reviewLink(plan, id) {
  return ['miyoo-review', '#' + plan.issue, plan.base, plan.sha, id, plan.round,
    plan.auxiliary ? 'auxiliary' : 'independent'].join(' ');
}

// 评审员仅在核对送审内容、验收结果并通过后使用该标题。
// worker_done 的 succeeded 仅代表完成；结论另由同派工的精确标题证明。
export function passSubject(issue, plan) {
  return 'MiYoo #' + issue.id + ' 评审通过 ' +
    hash([issue.id, issue.workspace.id, plan.id, plan.created, plan.digest]);
}

// 不透传外部命令的错误正文、路径、凭据或评论。所有外部查询均只读。
export function run(bin, args) {
  let env;
  if (bin === 'orca' && Object.hasOwn(process.env, 'ORCA_AGENT_SESSION_ID')) {
    env = { ...process.env };
    delete env.ORCA_AGENT_SESSION_ID;
  }
  return execFileSync(bin === 'orca' ? process.env.ORCA_CLI_COMMAND || 'orca' : bin, args, {
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 30000,
    ...(env ? { env } : {}),
  }).trimEnd();
}

export function lockOwner(common) {
  const dir = join(common, 'miyoo-dispatch.lock');
  const file = join(dir, 'owner');
  requireFact(lstatSync(dir).isDirectory() && lstatSync(file).isFile(),
    '认领锁类型异常；下一步：删除异常 miyoo-dispatch.lock 后用 mkdir 重新建锁并写入 owner');
  return readFileSync(file, 'utf8').replace(/\r?\n$/, '');
}

const query = `query($endCursor:String) {
  repository(owner:"zhoujieh",name:"miyoo-canvas") {
    issues(first:100,states:OPEN,after:$endCursor) {
      pageInfo {hasNextPage endCursor}
      nodes {number body lastEditedAt labels(first:100){nodes{name} pageInfo{hasNextPage}}
        projectItems(first:100){nodes{project{id} fieldValueByName(name:"Status"){
          ... on ProjectV2ItemFieldSingleSelectValue {name optionId}
        }} pageInfo{hasNextPage}}
      }
    }
  }
}`;

function parseSpec(body) {
  const sections = {};
  for (const part of body.split(/^#{1,6}[ \t]+/m).slice(1)) {
    const [title, ...lines] = part.split('\n');
    const key = ['目标', '范围', '验收标准'].find(name => title.startsWith(name));
    if (key) sections[key] = lines.join('\n').trim();
  }
  return { goal: sections.目标, scope: sections.范围, acceptance: sections.验收标准 };
}

export function workers(orca, runId) {
  const all = [], cursors = new Set(), ids = new Set();
  let total;
  let cursor;
  do {
    const scope = runId ? ['--run', runId, '--full'] : [];
    const page = orca('orchestration', 'worker-list', ...scope, '--limit', '100', ...(cursor ? ['--cursor', cursor] : []));
    requireFact(runId ? same(page.scope, { source: 'flag', run: runId }) : page.scope.source === 'all',
      'Worker 查询受当前 Run 限制（scope=' + page.scope?.source + '）；下一步：请从未绑定 Run 的本机终端执行，或使用 env -u ORCA_AGENT_SESSION_ID npm run workflow -- audit <单号>');
    requireFact((page.warnings ?? []).every(w => /^Showing \d+ of \d+ Dispatches,/.test(w) && page.nextCursor),
      'Worker 列表有未处理警告；下一步：核对 orca orchestration worker-list 输出后重试');
    for (const warning of page.warnings ?? []) {
      const count = Number(/ of (\d+) Dispatches/.exec(warning)?.[1]);
      total ??= count;
      requireFact(count === total, 'Worker 分页总数变化；下一步：等待派工变动稳定后重新运行');
    }
    requireFact(!page.truncated || page.nextCursor, 'Worker 分页不全；下一步：检查 Orca 服务状态后重试');
    for (const row of page.workers) {
      requireFact(row.dispatchId && !ids.has(row.dispatchId), 'Worker 分页出现重复或缺失派工标识；下一步：检查 Orca 派工记录后重试');
      ids.add(row.dispatchId);
      all.push(row);
    }
    cursor = page.nextCursor;
    requireFact(!cursors.has(cursor), 'Worker 分页游标重复；下一步：检查 Orca 分页状态后重试');
    cursors.add(cursor);
  } while (cursor);
  requireFact(total == null || total === all.length, 'Worker 派工记录分页不全；下一步：重新查询并核对派工总数');
  return all;
}

function active(row) {
  return !['stopped', 'succeeded', 'failed'].includes(row.state) ||
    row.liveness !== 'exited' || ['active', 'release_unknown', 'release_pending'].includes(row.terminalState);
}

// 资源在线只说明端点仍存在。保留原始行供角色核验，另算本轮占用。
export function retainedChat(orca, row, groupIds) {
  if (row.host !== 'local' || row.liveness !== 'live' ||
      !['retained', 'reclaimable'].includes(row.terminalState) ||
      !['ready', 'succeeded'].includes(row.state) || !row.terminal || !row.taskId) return;
  if (row.terminalState === 'reclaimable' && row.state !== 'succeeded') return;
  const info = orca('orchestration', 'worker-show', '--dispatch', row.dispatchId, '--full');
  const { dispatch: d, worker: w, terminalResource: resource, projection: p } = info;
  const id = /^structured:([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.exec(resource?.endpointIncarnation)?.[1];
  const pane = 'structured-agent-session-' + id + ':';
  const terminal = row.terminal;
  const agent = w?.startOptions?.launch?.effective?.agent ?? w?.startOptions?.agent;
  const validOwner = resource.ownerDispatchId === d.id || (groupIds?.has(resource.ownerDispatchId) ?? false);
  const validOrigin = resource.originDispatchId === d.id || (groupIds?.has(resource.originDispatchId) ?? false);
  const validPriors = Array.isArray(resource.priorOwnerDispatchIds) &&
    (resource.priorOwnerDispatchIds.length === 0 || (groupIds ? resource.priorOwnerDispatchIds.every(pid => groupIds.has(pid)) : false));
  const resourceMatch = row.terminalState === 'retained'
    ? resource.ownershipState === 'external' && resource.releaseState === 'not_requested' &&
      resource.retainedReason === 'external_terminal' && resource.autoReleaseAt === null &&
      same(p.resource, { id: resource.id, ownerDispatchId: resource.ownerDispatchId, state: 'external',
        terminalState: 'retained', releaseState: 'not_requested' })
    : resource.ownershipState === 'reclaimable' && resource.releaseState === 'not_requested' &&
      resource.retainedReason == null && resource.autoReleaseAt != null &&
      same(p.resource, { id: resource.id, ownerDispatchId: resource.ownerDispatchId, state: 'reclaimable',
        terminalState: 'reclaimable', releaseState: 'not_requested' });
  if (!id || !resource.endpointId || !resource.id || !agent || !row.workspace ||
      (w.startOptions.agent != null && w.startOptions.agent !== agent) ||
      (w.startOptions.terminal != null && w.startOptions.terminal !== terminal) ||
      (row.agent && row.agent.split('/')[0] !== agent) ||
      d.id !== row.dispatchId || d.taskId !== row.taskId || !d.runId ||
      w.dispatchId !== d.id || w.state !== row.state || w.worktreeId !== row.workspace ||
      w.startOptions.resolvedWorktreeId !== row.workspace || d.hostScope?.hostId !== 'local' ||
      d.assigneeHandle !== terminal || w.agentTerminalHandle !== terminal || resource.terminalHandle !== terminal ||
      d.processIncarnation !== resource.endpointIncarnation || !d.assigneePaneKey?.startsWith(pane) ||
      !validOrigin || !validOwner || !validPriors || resource.worktreeId !== row.workspace ||
      resource.releaseRequestedAt !== null || resource.releaseCompletedAt !== null || resource.releaseError !== null ||
      info.terminal !== null || info.handedOnTo !== null ||
      w.lastError || resource.recoveryAttemptCount !== 0 ||
      w.residualResources?.length !== 0 || w.effects?.filter(e => e.kind === 'terminal').length !== 1 ||
      !w.effects.some(e => e.kind === 'terminal' && e.role === 'agent' && e.id === terminal) ||
      !w.effects.some(e => e.kind === 'dispatch_input' && e.id === terminal && e.state === 'accepted') ||
      !same(info.observation, { exactWorker: true, addressable: true, status: 'live' }) ||
      p.dispatchId !== d.id || p.runId !== d.runId || p.taskId !== d.taskId || p.workspace?.id !== row.workspace ||
      p.host?.id !== 'local' || p.liveness?.verdict !== 'live' || p.provider?.id !== agent ||
      (row.outcome != null && row.outcome !== p.outcome) || !resourceMatch ||
      !same(p.stage, { worker: w.state, dispatch: d.status, detail: w.stage })) return;

  const list = orca('orchestration', 'task-list', '--run', d.runId, '--full');
  const tasks = list.tasks.filter(t => t.id === row.taskId);
  if (list.runId !== d.runId || list.truncated || list.nextCursor || list.count !== list.tasks.length ||
      tasks.length !== 1 || tasks[0].run_id !== d.runId) return;
  const task = tasks[0];
  const current = row.state === 'ready';
  if (current) {
    if (w.stage !== 'input_accepted' || d.status !== 'dispatched' || p.outcome !== 'in_progress' ||
        task.status !== 'dispatched' || task.result !== null || d.completedAt !== null ||
        !Number.isFinite(utc(d.dispatchedAt))) return;
  } else {
    if (w.stage !== 'settled' || d.status !== 'completed' || p.outcome !== 'succeeded' ||
        task.status !== 'completed' || !task.result || !Number.isFinite(utc(d.completedAt)) ||
        !(utc(d.dispatchedAt) <= utc(d.completedAt)) ||
        !(Math.abs(utc(task.completed_at) - utc(d.completedAt)) < 1000)) return;
    const report = JSON.parse(task.result);
    if (!same(report, { provenance: 'worker_report', outcome: 'succeeded', reportedBy: terminal, completedBy: terminal }) ||
        !report.messageId || !(Math.abs(utc(report.completedAt) - utc(d.completedAt)) < 1000)) return;
  }
  const chat = orca('agent', 'show', 'orca_session_id:' + id);
  const place = chat.places?.[0];
  if (chat.kind !== 'chat' || chat.orcaSessionId !== id || chat.places?.length !== 1 ||
      !same(place, { kind: 'chat', orcaSessionId: id, worktreeId: row.workspace, hostId: 'local', agent }) ||
      !place.paneKey?.startsWith(pane) || place.state !== p.stage.activity) return;
  return { row, id, place, current, endpoint: resource.endpointId, start: utc(d.dispatchedAt), end: utc(d.completedAt) };
}

function occupancy(orca, pool, trees, repoId) {
  const busy = new Set(pool.filter(active));
  const extra = new Map();
  const groups = new Map();
  for (const row of busy) {
    if (!row.workspace?.startsWith(repoId + '::') || !row.terminal) continue;
    if (!groups.has(row.terminal)) groups.set(row.terminal, []);
    groups.get(row.terminal).push(row);
  }
  const listed = new Map();
  for (const tree of trees.filter(t => t.linkedIssue && !t.isMainWorktree)) {
    const list = orca('agent', 'list', '--worktree', 'id:' + tree.id);
    requireFact(list.truncated === false && list.hostScope.omittedHostIds.length === 0 &&
      list.agents.every(a => a.hostId === 'local' && a.worktreeId === tree.id),
    '工作区会话列表不完整或归属不明；下一步：检查 Orca 会话列表与主机范围后重试');
    listed.set(tree.id, list.agents);
  }
  const confirmed = [];
  for (const group of groups.values()) {
    if (!group.some(w => w.state === 'succeeded' && ['retained', 'reclaimable'].includes(w.terminalState) && w.liveness === 'live')) continue;
    const groupIds = new Set(group.map(w => w.dispatchId));
    const proofs = group.map(row => retainedChat(orca, row, groupIds));
    const first = proofs[0];
    if (!first || !proofs.every(p => p && p.id === first.id && p.endpoint === first.endpoint &&
        p.row.workspace === first.row.workspace)) continue;
    const places = listed.get(first.row.workspace)?.filter(a => a.orcaSessionId === first.id);
    if (places && (places.length !== 1 || places[0].kind !== 'chat' || places[0].agent !== first.place.agent ||
        places[0].paneKey !== first.place.paneKey || places[0].state !== first.place.state)) continue;
    const ongoing = proofs.filter(p => p.current);
    // 同一聊天被续用后，旧派工也会显示 working。必须有真实的新执行者接替占位。
    const idle = first.place.state === 'done' && !ongoing.length;
    const reused = first.place.state === 'working' && ongoing.length === 1 && first.current &&
      proofs.slice(1).every(p => p.end <= first.start);
    if (idle || reused) confirmed.push(proofs);
  }
  for (const proofs of confirmed) {
    const [first] = proofs;
    if (confirmed.some(other => other !== proofs &&
        (other[0].id === first.id || other[0].endpoint === first.endpoint))) continue;
    for (const p of proofs) if (!p.current) busy.delete(p.row);
  }

  // 没有新派工的手动活动也占位，但不伪造派工历史。
  for (const [workspace, places] of listed) {
    const working = places.filter(p => p.state !== 'done');
    if (!working.length) continue;
    const known = new Set();
    for (const row of busy) {
      if (row.workspace !== workspace || !row.terminal || row.liveness !== 'live') continue;
      const { dispatch: d, worker: w } = orca('orchestration', 'worker-show', '--dispatch', row.dispatchId, '--full');
      if (d.id === row.dispatchId && d.assigneeHandle === row.terminal && w.worktreeId === workspace &&
          d.taskId === row.taskId && w.dispatchId === d.id && d.processIncarnation?.startsWith('structured:')) {
        known.add(d.processIncarnation);
      }
    }
    extra.set(workspace, working.filter(p => p.kind !== 'chat' || !p.orcaSessionId ||
      !known.has('structured:' + p.orcaSessionId)).length);
  }
  return { busy, extra };
}

// 最新仓主记录决定本轮。无法解析、同一评论多行或旧评论回改，都不得回落到先前的通过结论。
export function records(gh, number) {
  const pages = gh('repos/' + repo + '/issues/' + number + '/comments?per_page=100', '--paginate', '--slurp');
  const owner = pages.flat().filter(c => c.user.login === 'zhoujieh' && c.author_association === 'OWNER');
  const entries = [], files = [];
  let latest;
  for (const c of owner) {
    const evidence = c.body.split(/\r?\n/).map(line => line.trim()).filter(line => /^miyoo-files\b/.test(line));
    if (evidence.length) {
      let data;
      try { data = JSON.parse(evidence[0].slice('miyoo-files '.length)); } catch { /* 下方统一拒绝 */ }
      requireFact(evidence.length === 1 && ['before', 'after'].includes(data?.phase) && c.updated_at === c.created_at,
        '待核实：文件证据无效或经编辑，请对账原单；下一步：在原单重新采集并发布有效 miyoo-files 记录');
      files.push({ id: c.id, created: Date.parse(c.created_at), time: Date.parse(c.updated_at), data });
    }
    if (!evidence.length || c.body.includes(marker)) latest = c.id;
    const lines = c.body.split(/\r?\n/).map(line => line.trim()).filter(line => /^miyoo-workflow\b/.test(line));
    if (!lines.length) continue;
    let data;
    try {
      if (lines.length === 1 && lines[0].startsWith(marker)) data = JSON.parse(lines[0].slice(marker.length));
    } catch { /* 无效记录保留位置，禁止回退 */ }
    entries.push({ data, digest: hash(c.body), id: c.id, time: Date.parse(c.updated_at), created: Date.parse(c.created_at) });
  }
  const last = entries.at(-1);
  if (last && (last.created !== last.time || last.id !== latest || entries.some(e => e.time > last.time))) last.data = undefined;
  for (const e of entries) {
    const p = e.data;
    if (p?.action === 'review' && p.fileState) {
      files.push({ ...e, data: { phase: 'before', role: 'review', issue: p.issue, workspace: p.workspace,
        sha: p.sha, base: p.base, agent: p.reviewer, after: p.after, round: p.round, auxiliary: p.auxiliary, state: p.fileState } });
    }
  }
  return { entries, files: files.sort((a, b) => a.id - b.id) };
}

export function source(read) {
  const git = (...args) => read('git', args);
  const gh = (...args) => {
    const key = 'gh' + JSON.stringify(args);
    if (!cache.has(key)) cache.set(key, JSON.parse(read('gh', ['api', ...args])));
    return cache.get(key);
  };
  // 仅在一次命令内复用相同查询；下一次门禁必须重新读取。
  const cache = new Map();
  const orca = (...args) => {
    const key = JSON.stringify(args);
    if (cache.has(key)) return cache.get(key);
    const reply = JSON.parse(read('orca', [...args, '--environment', 'local', '--json']));
    requireFact(reply.ok && reply.result, 'Orca 未返回完整结果；下一步：确认 Orca 本地服务正常并重试');
    if (args[0] === 'agent') {
      const entries = reply.result.places ?? reply.result.agents;
      for (const item of entries) {
        delete item.lastAssistantMessage;
        delete item.title;
      }
    }
    cache.set(key, reply.result);
    return reply.result;
  };
  return { git, gh, orca };
}

// 无独立工作区时无法按单号归属主区执行者。仅在主区完全停手时接受仓主对账。
// 主区任何新活动使旧凭据失效，宁可暂时多计席，不根据自然语言猜测派工归属。
function sharedState(orca, main, pool) {
  requireFact(main.id && main.hostId === 'local', '共享主区身份缺失，暂停单保留占位；下一步：确认主工作区在 local 主机后重试');
  const list = orca('agent', 'list', '--worktree', 'id:' + main.id);
  requireFact(list.truncated === false && !list.nextCursor && !list.hostScope.omittedHostIds.length &&
    (list.totalCount == null || list.totalCount === list.agents.length) &&
    list.agents.every(a => a.hostId === 'local' && a.worktreeId === main.id &&
      a.orcaSessionId && Number.isFinite(a.updatedAt)), '共享主区会话缺证，暂停单保留占位；下一步：核对主区会话列表完整性后重试');
  const history = pool.filter(w => w.workspace === main.id);
  const latest = history[0];
  let ended = 0;
  if (latest) {
    const { dispatch, worker } = orca('orchestration', 'worker-show', '--dispatch', latest.dispatchId, '--full');
    ended = utc(dispatch.completedAt);
    requireFact(dispatch.id === latest.dispatchId && worker.dispatchId === dispatch.id &&
      worker.worktreeId === main.id && dispatch.taskId === latest.taskId && worker.state === latest.state &&
      ['failed', 'completed'].includes(dispatch.status) && Number.isFinite(ended), '共享主区最新派工未对清；下一步：等待主区最新派工完成后再对账');
  }
  return {
    idle: list.agents.every(a => a.state === 'done'),
    ended: Math.max(ended, ...list.agents.map(a => a.updatedAt)),
    proof: digest([main.id, ended, history.map(w => [w.dispatchId, w.taskId, w.state, w.liveness, w.terminalState]),
      list.agents.map(a => [a.orcaSessionId, a.updatedAt, a.state]).sort()]),
  };
}

function sharedPause(gh, issue, row, shared) {
  const pages = gh('repos/' + repo + '/issues/' + issue.id + '/events?per_page=100', '--paginate', '--slurp');
  requireFact(Array.isArray(pages) && pages.length && pages.every(Array.isArray), '暂停单缺少流转历史；下一步：核对 GitHub Issue 事件权限后重试');
  const events = pages.flat().filter(e => ['labeled', 'unlabeled', 'closed', 'reopened',
    'project_v2_item_status_changed'].includes(e.event));
  const lastBlock = events.findLast(e => e.label?.name === 'blocked');
  requireFact(lastBlock?.event === 'labeled' && events.every(e => Number.isSafeInteger(e.id) &&
    Number.isFinite(Date.parse(e.created_at))) && (row.lastEditedAt === null || Number.isFinite(Date.parse(row.lastEditedAt))),
    '暂停单状态时间缺证，保留占位；下一步：核对暂停单 blocked 标签历史后重试');
  const context = digest([reviewContext(issue), issue.board, issue.option, row.lastEditedAt, shared.proof,
    events.map(e => [e.id, e.event, e.created_at, e.label?.name])]);
  const required = { action: 'pause-shared', issue: issue.id, context, stopped: true, released: true, claimSettled: true };
  const latest = records(gh, issue.id).entries.at(-1);
  const data = latest?.data;
  const since = Math.max(shared.ended, row.lastEditedAt ? Date.parse(row.lastEditedAt) : 0, ...events.map(e => Date.parse(e.created_at)));
  const valid = shared.idle && same(data, required) && latest.created === latest.time && latest.created > since &&
    latest.created <= Date.now() && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/.test(data.expiresAt) &&
    Date.parse(data.expiresAt) > Date.now() &&
    Object.keys(data).every(k => Object.hasOwn(required, k) || ['cause', 'reason', 'resumeWhen', 'expiresAt'].includes(k)) &&
    ['technical', 'user'].includes(data.cause) && [data.reason, data.resumeWhen].every(v => typeof v === 'string' && v.trim());
  return { valid, template: { ...required, cause: 'technical 或 user', reason: '', resumeWhen: '', expiresAt: '' } };
}

export function snapshot({ git, gh, orca }, number) {
  const warnings = [];
  const pages = gh('graphql', '--paginate', '--slurp', '-f', 'query=' + query);
  const rows = pages.flatMap(page => {
    requireFact(!page.errors, 'GitHub 查询不完整；下一步：核对 gh auth 状态和网络后重试');
    return page.data.repository.issues.nodes;
  });
  requireFact(!pages.at(-1).data.repository.issues.pageInfo.hasNextPage, 'Issue 分页不完整；下一步：重新查询 GitHub 分页数据');
  const list = orca('worktree', 'list', '--repo', 'name:miyoo-canvas', '--limit', '500');
  requireFact(!list.truncated && list.totalCount === list.worktrees.length && !list.hostScope.omittedHostIds.length,
    '工作区范围不完整；下一步：检查 Orca 工作区列表是否截断或含离线主机');
  const trees = list.worktrees;
  const main = trees.filter(t => t.isMainWorktree);
  requireFact(main.length === 1 && main[0].workspaceStatus === 'todo' && main[0].branch === 'refs/heads/main',
    '主工作区应停在 main 和待办；下一步：将主工作区切回 refs/heads/main 并置为 todo');
  const pool = workers(orca);
  const { busy, extra } = occupancy(orca, pool, trees, main[0].repoId);
  const extraSeats = new Set();
  for (const worker of busy) {
    // 旧版已完成且工作区已回收的记录没有进程字段，不据此推断仍在派工。
    if (worker.state === 'succeeded' && worker.liveness === 'unverifiable' &&
        !worker.terminalState && !trees.some(t => t.id === worker.workspace)) continue;
    if (typeof worker.workspace !== 'string' || !worker.workspace) {
      warnings.push('存在无法定位的执行者（' + (worker.dispatchId || '未知派工') + '），仅告警；下一步：核对并释放无归属派工');
      extraSeats.add('unlocated:' + (worker.dispatchId || extraSeats.size));
      continue;
    }
    if (worker.workspace?.startsWith(main[0].repoId + '::')) {
      if (!trees.some(t => t.id === worker.workspace && t.linkedIssue)) {
        warnings.push('存在未绑定 Issue 的执行者（' + (worker.dispatchId || worker.workspace) + '），仅告警，不阻塞当前单；下一步：绑定对应 Issue 或确认停手');
        extraSeats.add('workspace:' + worker.workspace);
      }
    }
  }
  let shared;
  const issues = rows.map(row => {
    const id = row.number;
    const isTarget = id === number;
    requireFact(!row.labels.pageInfo.hasNextPage && !row.projectItems.pageInfo.hasNextPage,
      '标签或看板分页不完整；下一步：检查 Issue #' + id + ' 标签/看板分页后重试');
    const items = row.projectItems.nodes.filter(item => item.project.id === project);
    if (isTarget) requireFact(items.length === 1, '#' + id + ' 缺少唯一看板项；下一步：将 Issue #' + id + ' 加入唯一项目看板');
    else if (items.length !== 1) warnings.push('#' + id + ' 缺少唯一看板项（仅告警，不阻塞当前单）；下一步：为 #' + id + ' 补齐唯一看板项');
    const matches = trees.filter(t => t.linkedIssue === id);
    if (isTarget) requireFact(matches.length <= 1, '#' + id + ' 绑定多个工作区，须先对账；下一步：解绑多余工作区仅保留一个');
    else if (matches.length > 1) warnings.push('#' + id + ' 绑定多个工作区（仅告警，不阻塞当前单）；下一步：核对 #' + id + ' 工作区绑定');
    const tree = matches[0];
    const history = tree ? pool.filter(w => w.workspace === tree.id) : [];
    if (tree) {
      const validTree = !tree.parentWorktreeId && !tree.isArchived && tree.hostId === 'local';
      if (isTarget) requireFact(validTree, '#' + id + ' 工作区层级或来源异常；下一步：改用本机顶级未归档工作区');
      else if (!validTree) warnings.push('#' + id + ' 工作区层级或来源异常（仅告警，不阻塞当前单）；下一步：核对 #' + id + ' 工作区状态');
    }
    const labels = row.labels.nodes.map(l => l.name);
    const pending = history.filter(w => busy.has(w));
    const manual = extra.get(tree?.id) ?? 0;
    const running = pending.length > 0 || manual > 0;
    const claimed = pending.some(w => w.liveness !== 'live');
    const after = history[0]?.dispatchId ?? null;
    const issue = { id, closed: false, labels, board: items[0]?.fieldValueByName?.name, option: items[0]?.fieldValueByName?.optionId, running,
      claimed, after, history, pending, manual, spec: parseSpec(row.body), bodyHash: hash(row.body),
      workspace: tree && { id: tree.id, path: tree.path, issue: tree.linkedIssue, name: tree.displayName, status: tree.workspaceStatus, comment: tree.comment },
      branch: tree?.branch?.replace(/^refs\/heads\//, ''), head: tree?.head };
    if (!tree && labels.some(l => ['in-progress', 'code-review'].includes(l))) {
      const sameNum = trees.some(t => t.branch?.startsWith('refs/heads/issue-' + id + '-') ||
        t.displayName?.startsWith('issue-' + id + '-'));
      if (isTarget) requireFact(!sameNum, '同编号工作区绑定不符；下一步：将同名工作区绑定到 Issue #' + id);
      else if (sameNum) warnings.push('#' + id + ' 同编号工作区未绑定 Issue（仅告警，不阻塞当前单）；下一步：核对 #' + id + ' 工作区绑定');
      issue.claimed = true;
      if (labels.includes('blocked')) {
        shared ??= sharedState(orca, main[0], pool);
        issue.running = !shared.idle;
        issue.pause = sharedPause(gh, issue, row, shared);
        issue.claimed = !issue.pause.valid;
      }
    }
    // 没有停工证据的 blocked 保守占位。仅停工并由仓主确认只等用户时释放。
    if (labels.includes('blocked') && labels.some(l => ['in-progress', 'code-review'].includes(l)) && !running && after) {
      const pause = records(gh, id).entries.at(-1)?.data;
      issue.waitingForUser = pause?.action === 'pause' && pause.after === after &&
        pause.sha === issue.head && pause.waitingForUser === true && pause.stopped === true;
    }
    return issue;
  });
  const target = issues.find(i => i.id === number);
  requireFact(target, '目标不是本仓开放 Issue；下一步：确认 Issue #' + number + ' 为开放状态');
  for (const tree of trees) {
    if (tree.isMainWorktree) continue;
    if (tree.branch?.startsWith('refs/heads/issue-' + number + '-') || tree.displayName?.startsWith('issue-' + number + '-')) {
      requireFact(tree.linkedIssue === number, '同编号工作区绑定不符；下一步：在 Orca 中将该工作区绑定到 Issue #' + number);
    }
    if (extra.get(tree.id) || pool.some(w => w.workspace === tree.id && busy.has(w))) {
      if (!tree.linkedIssue) {
        warnings.push('工作区 ' + (tree.displayName || tree.id) + ' 未绑定 Issue（仅告警，不阻塞当前单）；下一步：为其绑定对应 Issue 或释放会话');
        extraSeats.add('workspace:' + tree.id);
      } else {
        requireFact(issues.some(i => i.id === tree.linkedIssue),
          '执行者未绑定开放 Issue（#' + tree.linkedIssue + '）；下一步：确认该已关闭单的工作区会话停手或释放后再试');
      }
    }
  }
  const local = git('for-each-ref', '--format=%(refname) %(objectname) %(upstream)', 'refs/heads').split('\n').map(l => l.split(' '));
  const remote = git('ls-remote', '--heads', 'origin').split('\n').map(l => l.split('\t').reverse());
  const base = remote.find(([ref]) => ref === 'refs/heads/main')?.[1];
  requireFact(/^[0-9a-f]{40}$/.test(base) && base === main[0].head && local.some(([ref, sha]) =>
    ref === 'refs/heads/main' && sha === base), '本地 main、Orca 与远端基线不同步；下一步：在主工作区同步 git pull --ff-only origin main 后重试');
  for (const issue of issues.filter(i => i.pause)) {
    const hasBranch = [...local, ...remote].some(([ref]) => ref.startsWith('refs/heads/issue-' + issue.id + '-'));
    if (issue.id === number) requireFact(!hasBranch, '#' + issue.id + ' 同编号分支未绑定工作区，暂停前须核对归属；下一步：绑定工作区或清理孤立分支后重试');
    else if (hasBranch) warnings.push('#' + issue.id + ' 同编号分支未绑定工作区（仅告警，不阻塞当前单）；下一步：核对 #' + issue.id + ' 分支归属');
  }
  target.main = base;
  // 复工按 Ready 重新取席，不能把已释放的无区单视为原区续派。
  if (!target.workspace && target.labels.includes('ready') &&
      records(gh, number).entries.some(e => e.data?.action === 'pause-shared')) {
    shared ??= sharedState(orca, main[0], pool);
    target.restart = shared;
  }
  target.activeBranches = [...new Set([...local, ...remote].map(([ref]) => ref.replace(/^refs\/heads\//, ''))
    .filter(b => b.startsWith('issue-' + number + '-')))];
  target.earlier = issues.filter(i => i.id < number && i.labels.includes('ready') &&
    !i.labels.includes('blocked')).map(i => i.id).sort((a, b) => a - b);
  // 用 Git 的实际检出关系反查目标，不依赖调用终端所在目录。
  const checkouts = git('worktree', 'list', '--porcelain', '-z').split('\0\0').filter(Boolean)
    .map(record => Object.fromEntries(record.split('\0').map(line => {
      const space = line.indexOf(' ');
      return space < 0 ? [line, true] : [line.slice(0, space), line.slice(space + 1)];
    })));
  if (target.workspace) {
    const tree = trees.find(t => t.id === target.workspace.id);
    const actual = checkouts.filter(w => w.worktree === tree.path);
    requireFact(tree.repoId === main[0].repoId && tree.id === tree.repoId + '::' + tree.path &&
      tree.git?.path === tree.path && tree.git.branch === tree.branch && tree.git.head === tree.head &&
      actual.length === 1 && !actual[0].prunable && actual[0].branch === tree.branch && actual[0].HEAD === tree.head &&
      checkouts.filter(w => w.branch === tree.branch).length === 1,
    'Git 工作树与 Orca 绑定、实际分支或提交不一致；下一步：检查工作区目录检出状态并同步分支后重试');
    const ref = 'refs/heads/' + target.branch;
    const localBranch = local.find(([name]) => name === ref);
    requireFact(localBranch && localBranch[1] === target.head, '工作区与本地分支不一致；下一步：核对本地分支 HEAD 与工作区一致后重试');
    target.upstream = localBranch[2]?.replace(/^refs\/remotes\//, '');
    target.remote = remote.find(([name]) => name === ref)?.[1];
    requireFact(localBranch[2] === 'refs/remotes/origin/' + target.branch,
      '上游缺失或跟踪分支错误；下一步：执行 git push -u origin ' + target.branch + ' 后重试');
    const rangeLog = !isAncestor(git, target.head, base) ? git('log', '--format=%B%x00', base + '..' + ref) : '';
    const msgs = rangeLog.split('\0').map(s => s.trim()).filter(Boolean);
    target.messages = msgs.length ? msgs : (target.head === base ? [] : [git('log', '-1', '--format=%B', ref).trim()].filter(Boolean));
    target.message = target.messages.join('\n');
    target.delivery = { branch: target.branch, sha: target.head, workspaceId: target.workspace.id };
  } else requireFact(!target.activeBranches.length && !checkouts.some(w =>
    w.branch?.startsWith('refs/heads/issue-' + number + '-')), '同编号分支未绑定工作区；下一步：为该分支绑定工作区或清理未认领残留分支');
  return { issues, target, warnings, extraSeats: extraSeats.size };
}
