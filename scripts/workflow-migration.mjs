import { digest, requireFact } from './workflow-files.mjs';
import {
  beforeMigration,
  boundary,
  hash,
  marker,
  repo,
  retainedChat,
  same,
  utc,
  workers,
} from './workflow-github.mjs';

// 仅失败历史需要回读同 Run 的完整资源记录。精简列表没有 endpointId，
// 单用 worker-show 自身的字段无法排除整份资源来自另一端点。
export function failedRelease(orca, issue, details, agent) {
  const { dispatch: d, worker: w, terminalResource: r } = details;
  const row = issue.history.find(item => item.dispatchId === d.id);
  const terminal = d.assigneeHandle;
  const workspace = issue.workspace.id;
  const reason = d.id + ' 失败评审的退出、释放证据缺失或归属冲突；下一步：用 worker-show 与 worker-list 核对派工退出及终端释放状态后重试';
  const present = value => typeof value === 'string' && value.trim().length > 0;
  requireFact(/^run_[\w-]+$/.test(d.runId) && present(terminal) && present(d.processIncarnation) &&
    d.task_id === d.taskId && d.hostScope?.hostId === 'local' && row.taskId === d.taskId &&
    row.state === 'failed' && row.terminal === terminal && row.host === 'local' &&
    row.liveness === 'exited' && row.terminalState === 'released' &&
    w.agentTerminalHandle === terminal && w.startOptions.resolvedWorktreeId === workspace &&
    w.stage === 'settled' && w.residualResources?.length === 0 &&
    present(r?.id) && present(r.endpointId) && Number.isFinite(utc(r.releaseCompletedAt)), reason);

  const matches = workers(orca, d.runId).filter(item => item.dispatchId === d.id);
  const full = matches[0];
  const ids = { dispatchId: d.id, runId: d.runId, taskId: d.taskId };
  requireFact(matches.length === 1 && same(full, { ...ids, workerState: 'failed', dispatchStatus: 'failed',
    agentTerminalHandle: terminal, terminalState: 'released' }), reason);
  const resource = { id: r.id, worktreeId: workspace, terminalHandle: terminal,
    originDispatchId: d.id, ownerDispatchId: d.id, endpointId: r.endpointId,
    endpointIncarnation: d.processIncarnation, ownershipState: 'released', releaseState: 'released',
    releaseCompletedAt: r.releaseCompletedAt, releaseError: null };
  for (const item of [r, full.resource]) {
    requireFact(same(item, resource) && item.priorOwnerDispatchIds?.length === 0, reason);
  }
  for (const p of [details.projection, full.projection]) {
    requireFact(same(p, { ...ids, id: d.id, outcome: 'failed' }) &&
      p.host?.id === 'local' && p.workspace?.id === workspace && p.provider?.id === agent &&
      p.liveness?.verdict === 'exited' && !['working', 'waiting', 'blocked'].includes(p.stage?.activity) &&
      same(p.stage, { worker: 'failed', dispatch: 'failed', detail: 'settled' }) &&
      same(p.resource, { id: r.id, ownerDispatchId: d.id, state: 'released',
        releaseState: 'released', terminalState: 'released' }), reason);
  }
  return hash([ids, resource, agent]);
}

function migrationAnchor(source) {
  const anchor = source.gh('repos/' + repo + '/issues/comments/' + boundary.id);
  requireFact(anchor.id === boundary.id && anchor.issue_url === 'https://api.github.com/repos/' + repo + '/issues/27' &&
    anchor.user?.login === 'zhoujieh' && anchor.author_association === 'OWNER' &&
    anchor.created_at === boundary.time && anchor.updated_at === boundary.time &&
    typeof anchor.body === 'string' && anchor.body.trim(), '旧派工切换依据缺失或已改变；下一步：核对 #27 原始锚点评论是否完整');
  return digest(anchor.body);
}

// 迁移不授予只读身份。即使失败、停止或没有文件清单，也须核实原始归属与最终占用。
export function legacyReceipt(orca, issue, row, details, agent) {
  const { dispatch: d, worker: w, projection: p, terminalResource: resource } = details;
  const error = row.dispatchId + ' 旧派工身份、退出或资源归属缺证；下一步：核对派工记录、工作区绑定与终端释放状态';
  requireFact(/^run_[\w-]+$/.test(d.runId) && /^task_[\w-]+$/.test(d.taskId), error);
  const full = workers(orca, d.runId).find(x => x.dispatchId === d.id);
  const ids = { dispatchId: d.id, runId: d.runId, taskId: d.taskId };
  const workspace = issue.workspace.id;
  const handle = d.assigneeHandle;
  const transferred = resource?.ownerDispatchId !== d.id;
  // 创建新工作区的首派没有预先解析的 id，须用实际建区效果回查。
  const created = w.startOptions.resolvedWorktreeId == null &&
    w.effects?.some(e => e.kind === 'worktree' && e.id === workspace) &&
    w.residualResources?.some(e => e.kind === 'worktree' && e.id === workspace);
  requireFact(beforeMigration(utc(d.dispatchedAt)) && utc(d.createdAt) <= utc(d.dispatchedAt) &&
    d.task_id === d.taskId && row.taskId === d.taskId && row.host === 'local' && d.hostScope?.hostId === 'local' &&
    typeof handle === 'string' && handle && w.agentTerminalHandle === handle && (created || w.startOptions.resolvedWorktreeId === workspace) &&
    w.state === row.state && (transferred ? row.terminal == null && full?.resource === null : row.terminal === handle) &&
    (!row.agent || row.agent.split('/')[0] === agent) &&
    w.stage === (w.state === 'stopped' ? 'process_stopped' : 'settled') &&
    same(full, { ...ids, dispatchStatus: d.status, workerState: w.state, agentTerminalHandle: transferred ? null : handle }) &&
    resource?.id && resource.endpointId && d.processIncarnation &&
    resource.endpointIncarnation === d.processIncarnation && resource.worktreeId === workspace &&
    resource.terminalHandle === handle && resource.releaseError === null &&
    !issue.pending?.some(item => item.dispatchId === d.id), error);
  const retained = row.liveness === 'live' && row.terminalState === 'retained';
  if (retained) {
    requireFact(row.state === 'succeeded' && !transferred && issue.pending &&
      retainedChat(orca, row)?.place.state === 'done', error);
  } else {
    requireFact(row.liveness === 'exited' && resource.releaseState === 'released' &&
      resource.ownershipState === 'released' && Number.isFinite(utc(resource.releaseCompletedAt)) &&
      (transferred ? row.terminalState == null : row.terminalState === 'released') &&
      Array.isArray(w.residualResources) && w.residualResources.every(e =>
        (e.kind === 'terminal' && e.role === 'agent' && e.id === handle) ||
        (e.kind === 'worktree' && e.id === workspace)), error);
  }
  requireFact(Array.isArray(resource.priorOwnerDispatchIds), error);
  const chain = [...resource.priorOwnerDispatchIds, resource.ownerDispatchId];
  requireFact(chain[0] === resource.originDispatchId && chain.includes(d.id) && new Set(chain).size === chain.length &&
    (!transferred || details.handedOnTo === chain[chain.indexOf(d.id) + 1]), error);
  for (const dispatch of chain) {
    const peer = issue.history.find(h => h.dispatchId === dispatch);
    requireFact(peer && !issue.pending?.includes(peer), error);
    const other = orca('orchestration', 'worker-show', '--dispatch', dispatch, '--full');
    requireFact(other.dispatch.id === dispatch && other.dispatch.taskId === peer.taskId &&
      other.worker.worktreeId === workspace && other.dispatch.processIncarnation === d.processIncarnation &&
      other.terminalResource?.id === resource.id && other.terminalResource.endpointId === resource.endpointId &&
      other.terminalResource.ownerDispatchId === resource.ownerDispatchId &&
      other.terminalResource.originDispatchId === resource.originDispatchId &&
      other.worker.dispatchId === dispatch && other.terminalResource.endpointIncarnation === d.processIncarnation &&
      other.terminalResource.worktreeId === workspace && other.terminalResource.terminalHandle === handle &&
      other.terminalResource.releaseError === null && other.terminalResource.releaseState === resource.releaseState &&
      other.terminalResource.releaseCompletedAt === resource.releaseCompletedAt &&
      JSON.stringify(other.terminalResource.priorOwnerDispatchIds) === JSON.stringify(resource.priorOwnerDispatchIds), error);
  }
  if (!transferred) requireFact(full.resource && ['id', 'ownerDispatchId', 'originDispatchId', 'endpointId',
    'endpointIncarnation', 'terminalHandle', 'worktreeId', 'ownershipState', 'releaseState', 'releaseCompletedAt',
    'releaseError'].every(k => full.resource[k] === resource[k]) &&
    JSON.stringify(full.resource.priorOwnerDispatchIds) === JSON.stringify(resource.priorOwnerDispatchIds), error);
  // worker-list 的 projection.resource 只保证 state，详细资源另在 full.resource。
  const state = transferred ? 'transferred' : retained ? 'external' : 'released';
  const expected = { state, id: resource.id, ownerDispatchId: resource.ownerDispatchId,
    releaseState: resource.releaseState, terminalState: row.terminalState ?? null };
  requireFact(same(p.resource, expected) && full.terminalState === expected.terminalState, error);
  for (const projection of [p, full.projection]) {
    requireFact(same(projection, { ...ids, id: d.id }) && projection.workspace?.id === workspace &&
      projection.liveness?.verdict === row.liveness && projection.host?.id === 'local' &&
      (!projection.provider?.id || projection.provider.id === agent) &&
      same(projection.stage, { worker: w.state, dispatch: d.status, detail: w.stage }) &&
      projection.outcome === row.state && !['working', 'waiting', 'blocked'].includes(projection.stage.activity) &&
      projection.resource.state === state && Object.entries(expected).every(([k, v]) =>
        !Object.hasOwn(projection.resource, k) || projection.resource[k] === v), error);
  }
  return digest([ids, agent, d.createdAt, d.dispatchedAt, d.completedAt, d.status, w.state, handle,
    resource.id, resource.endpointId, d.processIncarnation, chain, resource.releaseState, resource.releaseCompletedAt]);
}

export function replacedStop(orca, issue, r, task, result, getReceipt) {
  const peers = workers(orca, r.run).filter(w => w.taskId === r.task && w.dispatchId !== r.dispatch);
  if (peers.length !== 1 || !issue.history.some(w => w.dispatchId === peers[0].dispatchId)) return false;
  const next = getReceipt(orca, issue, peers[0].dispatchId, true);
  return next.run === r.run && next.task === r.task && r.completed <= next.started &&
    next.started <= next.completed && Math.abs(utc(result.completedAt) - next.completed) < 1000 &&
    next.sender === result.reportedBy && next.sender === result.completedBy &&
    result.provenance === 'worker_report' && result.messageId && Array.isArray(result.filesModified) &&
    ((next.succeeded && task.status === 'completed' && result.outcome === 'succeeded') ||
      (next.failed && task.status === 'failed' && result.outcome === 'failed'));
}

export function legacyRole(source, issue, r, task, binding, entries, window, changes) {
  const required = { action: 'legacy', boundary: boundary.id, anchor: migrationAnchor(source), ...binding, run: r.run, task: r.task, agent: r.agent,
    original: digest([task.id, task.run_id, task.created_at, task.task_title, task.spec, task.status, task.result]),
    commits: digest(changes) };
  const matches = entries.filter(e => e.data?.action === 'legacy' && e.data.dispatch === r.dispatch &&
    e.data.base === binding.base && e.data.sha === binding.sha);
  const record = matches.at(-1);
  const reason = r.dispatch + ' 待核实：逐笔对照原始任务书、回执和候选差异，仅保守排除该类型，不追认为只读。' +
    (r.succeeded && window.length ? '确有本人实施提交时可另填 commit 完整 SHA。' : '') +
    '下一步：核实后在原单仓主评论补录：\n' + marker + JSON.stringify(required);
  requireFact(matches.length === 1 && record.created === record.time &&
    record.created > Math.max(Date.parse(boundary.time), r.completed) && record.created <= Date.now() &&
    Number.isSafeInteger(record.id) && same(record.data, required) &&
    Object.keys(record.data).every(k => k === 'commit' || Object.hasOwn(required, k)), reason);
  let role = 'legacy';
  if (record.data.commit !== undefined) {
    const commit = window.find(c => c.sha === record.data.commit);
    requireFact(r.succeeded && commit &&
      source.git('diff-tree', '--root', '--no-commit-id', '-r', '-m', '--raw', '-z', commit.sha).length,
    '旧派工提交缺少成功执行、同期差异或提交依据；下一步：确认该 commit 为派工期内非空提交并更新原单 legacy 记录');
    role = 'implement';
  }
  return { ...r, role, reconciled: record.created, proof: hash([required, record.id, record.created, record.digest]) };
}
