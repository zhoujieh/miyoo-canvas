import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { checkWorkflow, limits } from './check-workflow.mjs';

const repo = 'zhoujieh/miyoo-ux-canvas';
const project = 'PVT_kwHOALfIWM4BvaXL';
const marker = 'miyoo-workflow ';
const dispatchActions = ['claim', 'auto', 'resume', 'retry', 'review'];
const usage = 'npm run workflow -- audit|claim|auto|resume|retry|review|code-review|rework|deliver|merge|in-review <单号> [--run 本轮ID] [--agent 评审类型] [--auxiliary]';
const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 20);
class Refusal extends Error {}
function requireFact(value, reason) {
  if (!value) throw new Refusal(reason);
}

// 不透传外部命令的错误正文、路径、凭据或评论。所有外部查询均只读。
function run(bin, args) {
  return execFileSync(bin === 'orca' ? process.env.ORCA_CLI_COMMAND || 'orca' : bin, args, {
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 30000,
  }).trim();
}

function lockOwner(common) {
  const dir = join(common, 'miyoo-dispatch.lock');
  const file = join(dir, 'owner');
  requireFact(lstatSync(dir).isDirectory() && lstatSync(file).isFile(), '认领锁类型异常');
  return readFileSync(file, 'utf8').replace(/\r?\n$/, '');
}

const query = `query($endCursor:String) {
  repository(owner:"zhoujieh",name:"miyoo-ux-canvas") {
    issues(first:100,states:OPEN,after:$endCursor) {
      pageInfo {hasNextPage endCursor}
      nodes {number body labels(first:100){nodes{name} pageInfo{hasNextPage}}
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

function workers(orca, runId) {
  const all = [], cursors = new Set(), ids = new Set();
  let total;
  let cursor;
  do {
    const scope = runId ? ['--run', runId, '--full'] : [];
    const page = orca('orchestration', 'worker-list', ...scope, '--limit', '100', ...(cursor ? ['--cursor', cursor] : []));
    requireFact(runId ? same(page.scope, { source: 'flag', run: runId }) : page.scope.source === 'all', 'Worker 查询受当前 Run 限制，请从未绑定 Run 的本机终端核对');
    requireFact((page.warnings ?? []).every(w => /^Showing \d+ of \d+ Dispatches,/.test(w) && page.nextCursor),
      'Worker 列表有未处理警告');
    for (const warning of page.warnings ?? []) {
      const count = Number(/ of (\d+) Dispatches/.exec(warning)?.[1]);
      total ??= count;
      requireFact(count === total, 'Worker 分页总数变化');
    }
    requireFact(!page.truncated || page.nextCursor, 'Worker 分页不全');
    for (const row of page.workers) {
      requireFact(row.dispatchId && !ids.has(row.dispatchId), 'Worker 分页出现重复或缺失派工标识');
      ids.add(row.dispatchId);
      all.push(row);
    }
    cursor = page.nextCursor;
    requireFact(!cursors.has(cursor), 'Worker 分页游标重复');
    cursors.add(cursor);
  } while (cursor);
  requireFact(total == null || total === all.length, 'Worker 派工记录分页不全');
  return all;
}

function active(row) {
  return !['stopped', 'succeeded', 'failed'].includes(row.state) ||
    row.liveness !== 'exited' || ['active', 'release_unknown', 'release_pending'].includes(row.terminalState);
}

// 资源在线只说明端点仍存在。保留原始行供角色核验，另算本轮占用。
function retainedChat(orca, row) {
  if (row.host !== 'local' || row.liveness !== 'live' || row.terminalState !== 'retained' ||
      !['ready', 'succeeded'].includes(row.state) || !row.terminal || !row.taskId) return;
  const info = orca('orchestration', 'worker-show', '--dispatch', row.dispatchId, '--full');
  const { dispatch: d, worker: w, terminalResource: resource, projection: p } = info;
  const id = /^structured:([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.exec(resource?.endpointIncarnation)?.[1];
  const pane = 'structured-agent-session-' + id + ':';
  const terminal = row.terminal;
  const agent = w?.startOptions?.launch?.effective?.agent ?? w?.startOptions?.agent;
  if (!id || !resource.endpointId || !resource.id || !agent || !row.workspace ||
      (w.startOptions.agent != null && w.startOptions.agent !== agent) ||
      (w.startOptions.terminal != null && w.startOptions.terminal !== terminal) ||
      (row.agent && row.agent.split('/')[0] !== agent) ||
      d.id !== row.dispatchId || d.taskId !== row.taskId || !d.runId ||
      w.dispatchId !== d.id || w.state !== row.state || w.worktreeId !== row.workspace ||
      w.startOptions.resolvedWorktreeId !== row.workspace || d.hostScope?.hostId !== 'local' ||
      d.assigneeHandle !== terminal || w.agentTerminalHandle !== terminal || resource.terminalHandle !== terminal ||
      d.processIncarnation !== resource.endpointIncarnation || !d.assigneePaneKey?.startsWith(pane) ||
      resource.originDispatchId !== d.id || resource.ownerDispatchId !== d.id ||
      resource.worktreeId !== row.workspace || resource.ownershipState !== 'external' ||
      resource.releaseState !== 'not_requested' || resource.retainedReason !== 'external_terminal' ||
      resource.releaseRequestedAt !== null || resource.releaseCompletedAt !== null || resource.releaseError !== null ||
      resource.autoReleaseAt !== null || info.terminal !== null || info.handedOnTo !== null ||
      w.lastError || resource.recoveryAttemptCount !== 0 || resource.priorOwnerDispatchIds?.length !== 0 ||
      w.residualResources?.length !== 0 || w.effects?.filter(e => e.kind === 'terminal').length !== 1 ||
      !w.effects.some(e => e.kind === 'terminal' && e.role === 'agent' && e.id === terminal) ||
      !w.effects.some(e => e.kind === 'dispatch_input' && e.id === terminal && e.state === 'accepted') ||
      !same(info.observation, { exactWorker: true, addressable: true, status: 'live' }) ||
      p.dispatchId !== d.id || p.runId !== d.runId || p.taskId !== d.taskId || p.workspace?.id !== row.workspace ||
      p.host?.id !== 'local' || p.liveness?.verdict !== 'live' || p.provider?.id !== agent ||
      (row.outcome != null && row.outcome !== p.outcome) ||
      !same(p.resource, { id: resource.id, ownerDispatchId: d.id, state: 'external',
        terminalState: 'retained', releaseState: 'not_requested' }) ||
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
      list.agents.every(a => a.hostId === 'local' && a.worktreeId === tree.id), '工作区会话列表不完整或归属不明');
    listed.set(tree.id, list.agents);
  }
  const confirmed = [];
  for (const group of groups.values()) {
    if (!group.some(w => w.state === 'succeeded' && w.terminalState === 'retained' && w.liveness === 'live')) continue;
    const proofs = group.map(row => retainedChat(orca, row));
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
function records(gh, number) {
  const pages = gh('repos/' + repo + '/issues/' + number + '/comments?per_page=100', '--paginate', '--slurp');
  const owner = pages.flat().filter(c => c.user.login === 'zhoujieh' && c.author_association === 'OWNER');
  const entries = [];
  for (const c of owner) {
    const lines = c.body.split(/\r?\n/).map(line => line.trim()).filter(line => /^miyoo-workflow\b/.test(line));
    if (!lines.length) continue;
    let data;
    try {
      if (lines.length === 1 && lines[0].startsWith(marker)) data = JSON.parse(lines[0].slice(marker.length));
    } catch { /* 无效记录保留位置，禁止回退 */ }
    entries.push({ data, digest: hash(c.body), id: c.id, time: Date.parse(c.updated_at), created: Date.parse(c.created_at) });
  }
  const last = entries.at(-1);
  if (last && (last.created !== last.time || last.id !== owner.at(-1).id || entries.some(e => e.time > last.time))) last.data = undefined;
  return { entries };
}

function source(read) {
  const git = (...args) => read('git', args);
  const gh = (...args) => JSON.parse(read('gh', ['api', ...args]));
  // 仅在一次命令内复用相同查询；下一次门禁必须重新读取。
  const cache = new Map();
  const orca = (...args) => {
    const key = JSON.stringify(args);
    if (cache.has(key)) return cache.get(key);
    const reply = JSON.parse(read('orca', [...args, '--environment', 'local', '--json']));
    requireFact(reply.ok && reply.result, 'Orca 未返回完整结果');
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

function snapshot({ git, gh, orca }, number) {
  const pages = gh('graphql', '--paginate', '--slurp', '-f', 'query=' + query);
  const rows = pages.flatMap(page => {
    requireFact(!page.errors, 'GitHub 查询不完整');
    return page.data.repository.issues.nodes;
  });
  requireFact(!pages.at(-1).data.repository.issues.pageInfo.hasNextPage, 'Issue 分页不完整');
  const list = orca('worktree', 'list', '--repo', 'name:miyoo-ux-canvas', '--limit', '500');
  requireFact(!list.truncated && list.totalCount === list.worktrees.length && !list.hostScope.omittedHostIds.length,
    '工作区范围不完整');
  const trees = list.worktrees;
  const main = trees.filter(t => t.isMainWorktree);
  requireFact(main.length === 1 && main[0].workspaceStatus === 'todo' && main[0].branch === 'refs/heads/main',
    '主工作区应停在 main 和待办');
  const pool = workers(orca);
  const { busy, extra } = occupancy(orca, pool, trees, main[0].repoId);
  for (const worker of busy) {
    // 旧版已完成且工作区已回收的记录没有进程字段，不据此推断仍在派工。
    if (worker.state === 'succeeded' && worker.liveness === 'unverifiable' &&
        !worker.terminalState && !trees.some(t => t.id === worker.workspace)) continue;
    requireFact(typeof worker.workspace === 'string' && worker.workspace, '存在无法定位的执行者');
    if (worker.workspace?.startsWith(main[0].repoId + '::')) {
      requireFact(trees.some(t => t.id === worker.workspace && t.linkedIssue), '存在无法归单的执行者，须先对账');
    }
  }
  const issues = rows.map(row => {
    const id = row.number;
    requireFact(!row.labels.pageInfo.hasNextPage && !row.projectItems.pageInfo.hasNextPage, '标签或看板分页不完整');
    const items = row.projectItems.nodes.filter(item => item.project.id === project);
    requireFact(items.length === 1, '#' + id + ' 缺少唯一看板项');
    const matches = trees.filter(t => t.linkedIssue === id);
    requireFact(matches.length <= 1, '#' + id + ' 绑定多个工作区，须先对账');
    const tree = matches[0];
    const history = tree ? pool.filter(w => w.workspace === tree.id) : [];
    if (tree) requireFact(!tree.parentWorktreeId && !tree.isArchived && tree.hostId === 'local', '#' + id + ' 工作区层级或来源异常');
    const labels = row.labels.nodes.map(l => l.name);
    const pending = history.filter(w => busy.has(w));
    const manual = extra.get(tree?.id) ?? 0;
    const running = pending.length > 0 || manual > 0;
    const claimed = pending.some(w => w.liveness !== 'live');
    const after = history[0]?.dispatchId ?? null;
    const issue = { id, closed: false, labels, board: items[0].fieldValueByName?.name, option: items[0].fieldValueByName?.optionId, running,
      claimed, after, history, pending, manual, spec: parseSpec(row.body), bodyHash: hash(row.body),
      workspace: tree && { id: tree.id, issue: tree.linkedIssue, name: tree.displayName, status: tree.workspaceStatus, comment: tree.comment },
      branch: tree?.branch?.replace(/^refs\/heads\//, ''), head: tree?.head };
    // 没有停工证据的 blocked 保守占位。仅停工并由仓主确认只等用户时释放。
    if (labels.includes('blocked') && labels.some(l => ['in-progress', 'code-review'].includes(l)) && !running && after) {
      const pause = records(gh, id).entries.at(-1)?.data;
      issue.waitingForUser = pause?.action === 'pause' && pause.after === after &&
        pause.sha === issue.head && pause.waitingForUser === true && pause.stopped === true;
    }
    return issue;
  });
  const target = issues.find(i => i.id === number);
  requireFact(target, '目标不是本仓开放 Issue');
  for (const tree of trees) {
    if (tree.isMainWorktree) continue;
    if (tree.branch?.startsWith('refs/heads/issue-' + number + '-') || tree.displayName?.startsWith('issue-' + number + '-')) {
      requireFact(tree.linkedIssue === number, '同编号工作区绑定不符');
    }
    if (extra.get(tree.id) || pool.some(w => w.workspace === tree.id && busy.has(w))) {
      requireFact(issues.some(i => i.id === tree.linkedIssue), '执行者未绑定开放 Issue');
    }
  }
  const local = git('for-each-ref', '--format=%(refname) %(objectname) %(upstream)', 'refs/heads').split('\n').map(l => l.split(' '));
  const remote = git('ls-remote', '--heads', 'origin').split('\n').map(l => l.split('\t').reverse());
  const base = remote.find(([ref]) => ref === 'refs/heads/main')?.[1];
  requireFact(/^[0-9a-f]{40}$/.test(base) && base === main[0].head && local.some(([ref, sha]) =>
    ref === 'refs/heads/main' && sha === base), '本地 main、Orca 与远端基线不同步');
  target.main = base;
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
      checkouts.filter(w => w.branch === tree.branch).length === 1, 'Git 工作树与 Orca 绑定、实际分支或提交不一致');
    const ref = 'refs/heads/' + target.branch;
    const localBranch = local.find(([name]) => name === ref);
    requireFact(localBranch && localBranch[1] === target.head, '工作区与本地分支不一致');
    target.upstream = localBranch[2]?.replace(/^refs\/remotes\//, '');
    target.remote = remote.find(([name]) => name === ref)?.[1];
    requireFact(localBranch[2] === 'refs/remotes/origin/' + target.branch, '上游缺失或跟踪分支错误');
    target.message = git('log', '-1', '--format=%B', ref);
    target.delivery = { branch: target.branch, sha: target.head, workspaceId: target.workspace.id };
  } else requireFact(!target.activeBranches.length && !checkouts.some(w =>
    w.branch?.startsWith('refs/heads/issue-' + number + '-')), '同编号分支未绑定工作区');
  return { issues, target };
}

// 仅失败历史需要回读同 Run 的完整资源记录。精简列表没有 endpointId，
// 单用 worker-show 自身的字段无法排除整份资源来自另一端点。
function failedRelease(orca, issue, details, agent) {
  const { dispatch: d, worker: w, terminalResource: r } = details;
  const row = issue.history.find(item => item.dispatchId === d.id);
  const terminal = d.assigneeHandle;
  const workspace = issue.workspace.id;
  const reason = d.id + ' 失败评审的退出、释放证据缺失或归属冲突';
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

function receipt(orca, issue, dispatch) {
  requireFact(/^ctx_[a-z0-9]+$/.test(dispatch) && issue.history.some(w => w.dispatchId === dispatch),
    '派工回执不属于目标工作区');
  const details = orca('orchestration', 'worker-show', '--dispatch', dispatch, '--full');
  const { dispatch: d, worker } = details;
  const requested = worker.startOptions.agent;
  const agent = worker.startOptions.launch?.effective?.agent ?? requested;
  requireFact(d.id === dispatch && worker.dispatchId === dispatch && worker.worktreeId === issue.workspace.id &&
    typeof agent === 'string' && /^[a-z0-9-]+$/.test(agent) && (requested == null || requested === agent),
    '无法核实回执或 Agent');
  // Orca 的旧派工时间为 UTC SQLite 文本，结束时间为 ISO 8601。
  const stopped = worker.state === 'stopped' && d.status === 'failed';
  const neverStarted = stopped && d.dispatchedAt === null && d.assigneeHandle === null && worker.effects?.length === 0;
  const launched = worker.stage === 'input_accepted' && worker.state === 'ready' && d.status === 'dispatched';
  const failed = worker.state === 'failed' && d.status === 'failed';
  const releaseProof = failed && failedRelease(orca, issue, details, agent);
  return { dispatch, agent, stopped, neverStarted, launched, ...(failed ? { failed, releaseProof } : {}),
    started: utc(neverStarted ? d.createdAt : d.dispatchedAt), completed: utc(d.completedAt),
    run: d.runId, task: d.taskId, sender: d.assigneeHandle,
    succeeded: worker.state === 'succeeded' && d.status === 'completed' };
}

// 角色来自目标工作区历次派工的原始任务、回执与候选提交；评论只作受限的历史补证。
const utc = value => Date.parse(value?.replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)$/, '$1T$2Z'));

function dispatchRoles(source, issue, base, entries, starting = false) {
  const { git, orca } = source;
  const scope = { issue: issue.id, workspace: hash(issue.workspace.id), base, sha: issue.head };
  requireFact(/^[a-f0-9]{40}$/.test(base), '缺少对应原单的合入前通过记录');
  const changes = git('log', '--format=%H %ct', base + '..' + issue.head).split('\n').filter(Boolean);
  requireFact(changes.length && changes.every(line => /^[a-f0-9]{40} \d+$/.test(line)), '候选提交历史缺失');
  const commits = changes.map(line => Number(line.split(' ')[1]) * 1000);
  // 以仓内协议首次出现的提交为界，避免给新派工借用历史例外。
  const intro = git('log', '--reverse', '--format=%ct', '-Smiyoo-role', issue.head, '--', 'scripts/workflow.mjs');
  const cutoff = Number(intro.split('\n')[0]) * 1000;
  requireFact(cutoff > 0, '无法核实角色协议起点，请核对候选 Git 历史');
  const runs = new Map();
  const seen = new Set();
  const roles = issue.history.map(row => {
    const r = receipt(orca, issue, row.dispatchId);
    const key = r.run + '/' + r.task;
    requireFact(/^run_[\w-]+$/.test(r.run) && /^task_[\w-]+$/.test(r.task) &&
      row.taskId === r.task && !seen.has(key), r.dispatch + ' 任务归属缺失或重复');
    seen.add(key);
    if (!runs.has(r.run)) {
      const list = orca('orchestration', 'task-list', '--run', r.run, '--full');
      requireFact(list.runId === r.run && list.count === list.tasks.length && !list.truncated && !list.nextCursor,
        '任务列表不完整或跨 Run');
      runs.set(r.run, list.tasks);
    }
    const matches = runs.get(r.run).filter(t => t.id === r.task);
    requireFact(matches.length === 1 && matches[0].run_id === r.run && matches[0].spec?.trim(),
      r.dispatch + ' 缺少可核实的原任务书');
    const task = matches[0];
    const result = task.result && JSON.parse(task.result);
    const failedStop = row.state === 'stopped' && r.stopped && task.status === 'blocked' && !result;
    const reported = typeof r.sender === 'string' && r.sender && typeof result?.messageId === 'string' &&
      result.provenance === 'worker_report' && result.reportedBy === r.sender &&
      result.completedBy === r.sender && result.messageId && Array.isArray(result.filesModified) &&
      Math.abs(utc(result.completedAt) - r.completed) < 1000;
    const done = row.state === 'succeeded' && r.succeeded && task.status === 'completed' &&
      reported && result.outcome === 'succeeded';
    // 保留失败历史。既核实进程已退出，也核对失败结果与原任务，不能仅凭失败状态排除写入。
    const failedExit = r.releaseProof &&
      ((task.status === 'blocked' && task.result === null) ||
        (task.status === 'failed' && reported && result.outcome === 'failed'));
    const live = starting && row === issue.history[0] && r.launched && row.state === 'ready' &&
      row.liveness === 'live' && task.status === 'dispatched' && !result;
    requireFact((live || ((done || failedStop || failedExit) && r.started <= r.completed)) && utc(task.created_at) <= r.started,
      r.dispatch + ' 派工尚未结束、任务和回执冲突或缺证');
    const window = commits.filter(time => time >= r.started && (live || time <= r.completed));
    const binding = { ...scope, dispatch: r.dispatch, taskProof: hash([task.id, task.task_title, task.spec]),
      receiptProof: hash([r, result, window]) };
    const role = classifyRole(task, result, r, binding, entries, window.length, cutoff);
    if (failedExit) requireFact(role === 'review' && !window.length && !result?.filesModified.length,
      r.dispatch + ' 失败派工缺少明确的只读评审与无写入依据');
    const links = task.spec.split(/\r?\n/).filter(line => line.startsWith('miyoo-review '));
    return { ...r, role: failedExit ? 'failed-review' : role, live, link: links.length === 1 ? links[0] : null,
      proof: hash([binding, role]), message: result?.messageId };
  });
  for (const [index, failed] of roles.entries()) {
    if (failed.role !== 'failed-review') continue;
    requireFact(roles.slice(0, index).some(r => r.role === 'implement' && r.succeeded && r.started >= failed.completed),
      failed.dispatch + ' 失败只读评审后尚无可核实的成功返修，请核对原区后续实现及时间');
  }
  return roles;
}

// 在本次指令的动作位置识别职责。引用资料和核对对象本身不授予读写角色。
const readDuty = /(?:^|[：:，。；\s]|负责|执行|进行|仅做|只做|仅限|作为|请|本次)(?:全新|本轮)?(?:只读(?:独立|辅助)?(?:评审|审查|复核|复审|核验|验证)?|独立只读评审)(?=$|[：:，。；、\s])/;
const noWrite = /(?:不得|禁止|不允许|不能|不许|不要|请勿|不)(?:在[^，。；\n]{1,12})?(?:新建或)?(?:写入|改动|改|修改)(?:任何)?(?:文件|代码|脚本|仓库|工作区|[^，。；\n]{1,38}(?:代码|脚本))/;
const changeObject = /(?:调整|修改|改写|修订|更新|重构|补写|新建|编写|改动|改|修复|完善|修正|重写|编辑)(?:了|本单|对应|相关|现有|原有|工作流|测试|检查|这些|的|\s)*(?:脚本|代码|源码|程序|实现|组件|接口|[\w./-]+\.(?:m?js|jsx|tsx?))/g;
const objectFirst = /(?:把|将|对)[^，。；\n]{0,24}(?:脚本|代码|源码|组件|接口|\.[cm]?[jt]sx?)[^，。；\n]{0,12}(?:调整|修改|改写|重构|更新|修复|改好|改完)/g;
const actionParts = text => text.split(/[。；，,;\n]|(?:然后|随后|接着|并且|同时|但是|但|并|再|且|却)/);
const denied = /(?:禁止|不得|不能|不允许|无需|无须|不许|请勿|不要|没有|并未|未曾|从未|没|未|不|勿)(?:直接|实际|自行|再|进行|做|作|\s)*$/;

function assignsChanges(text) {
  return actionParts(text).some(part => {
    for (const m of [...part.matchAll(changeObject), ...part.matchAll(objectFirst)]) {
      const before = part.slice(0, m.index).trimEnd();
      if (denied.test(before) || /(?:禁止|不许|不得|未|不)(?:在|对|把|将)[^，；。]{0,25}$/.test(before) ||
          /(?:检查|验证|复核|核对|确认|是否|查看|审查)(?:过|了|一下|\s)*$/.test(before)) continue;
      if (/(?:实现者|开发者|他人|对方|上一位)(?:已|已经|负责)?$/.test(before)) continue;
      return true;
    }
    return false;
  });
}

const attributed = /(?:引用|转述|原话|写道|原文|引文|反例|例句|输入样例|(?:实现者|开发者|作者|对方|他|她|报告)(?:称|说|表示|回报|回复|告诉))(?:是|为|了)?[：:]?\s*$/;
function withoutQuotations(text) {
  return text.replace(/[“「『"][^”」』"\n]*[”」』"]/g,
    (quote, index) => attributed.test(text.slice(0, index)) ? '〈引文〉' : quote);
}

// 回报的自然语言仅能提出写入冲突，不能代替独立的只读、文件和提交证据。
function reportsOwnChange(text) {
  const actions = /修改|调整|提交|写入|修复|改动|改写|重写|更改|编辑|改了|改过|改的|改完|改好|改成|改脚本|补写|新增|推送/g;
  const speaker = /本人|我(?:们)?/;
  const direct = withoutQuotations(text);
  for (const sentence of direct.split(/[。；;\n]/)) {
    let self = false;
    for (const part of actionParts(sentence)) {
      const who = speaker.exec(part);
      if (who) {
        const lead = part.slice(0, who.index);
        self = !attributed.test(lead) && !/(?:不是|非|未由|并非)(?:由)?$/.test(lead);
        const reversed = /(?:修改|调整|提交|写入|修复|改动).{0,24}(?:的|的人|的执行者)是$/.test(lead);
        if (self && (reversed || /(?:修改|调整|提交|写入|修复|改动)(?:是|由|归)?(?:我|本人)(?:做|完成|负责|提交|写入|的)/.test(part))) {
          return true;
        }
      }
      if (!self) continue;
      for (const m of part.matchAll(actions)) {
        if (who && m.index < who.index) continue;
        const prefix = part.slice(who ? who.index + who[0].length : 0, m.index).trim()
          .replace(/^.*(?:之后|以后|后)(?=已经|已|实际|又|直接|$)/, '');
        if (/(?:实现者|对方|原作者|他人|上一位|前人)(?:已|已经|负责|实际)?$/.test(prefix) ||
            /^(?:候选|旧版|原版)(?:版本|提交|代码)?(?:已|已经)?$/.test(prefix)) { self = false; break; }
        if (denied.test(prefix) || /(?:没有|从未|未曾|未做|未对|并未|未作|没做|没有做|无需|未进行|不曾|不会|不负责|未(?:修改|改动|提交|写入|调整)(?:或|和))/.test(prefix)) continue;
        if (/(?:检查|验证|复核|核对|确认|查看|观察|发现|看到|经查|转述|引用|审阅|审查|仅做了?只读)/.test(prefix)) continue;
        return true;
      }
    }
  }
  return false;
}

function classifyRole(task, result, r, binding, entries, committed, cutoff) {
  const title = task.task_title ?? '';
  const spec = task.spec.trim();
  const lines = spec.split(/\r?\n/);
  const markers = lines.filter(line => /^\s*miyoo-role\b/.test(line));
  const tag = /^miyoo-role (implement|review|verify)$/.exec(markers[0]?.trim())?.[1];
  const legacy = !markers.length && r.started < cutoff;
  const label = r.dispatch + ' 角色证据';
  requireFact(legacy || (tag && markers.length === 1 &&
    (lines[0] === markers[0] || (/^选用/.test(lines[0]) && lines.filter(l => l.trim())[1] === markers[0]))),
    label + '缺失或标记冲突；原任务书首行或选用行后应有 miyoo-role implement、review 或 verify');
  const issues = [title.trim(), ...lines.slice(0, 3)].map(text => /^(?:Issue\s*)?#(\d+)\b/i.exec(text)?.[1]).filter(Boolean);
  requireFact((legacy || issues.length) && issues.every(n => Number(n) === binding.issue), label + '与单号冲突或缺少任务标题 #编号');
  // 已修复等结论可能描述被审提交。写入证据取自提交与文件回执；职责取自派工指令。
  const written = committed || result?.filesModified.length > 0;
  const duties = withoutQuotations(title + '\n' + spec);
  const purpose = duties.slice(0, title.length + 221);
  const readOnly = actionParts(duties).some(part => {
    const role = readDuty.exec(part);
    return role && !/(?:参照|参考|依据|根据|对照|查看|引用|读取|查阅|沿用|使用|另派|另行)/.test(part.slice(0, role.index));
  }) || noWrite.test(duties);
  const review = /(?:只读(?:独立|辅助)?|独立(?:只读|代码)?)(?:复核|评审|复审|审查)(?=$|[：:，。；、\s])/.test(purpose);
  const verify = /外置探测|核验访问证据|证据复核|只读验证|只读核验/.test(purpose);
  const assignment = /实现功能|原实现者接续|仅修|修复并提交|请实做|续做实现|开发实现|修改并提交/.test(purpose) ||
    assignsChanges(duties);
  const restricted = readOnly && (review || verify);
  const claimsEdit = reportsOwnChange([result?.subject, result?.body].join('\n'));
  requireFact(!claimsEdit || (!restricted && tag !== 'review' && tag !== 'verify'),
    label + '冲突：回报自述改动与只读职责不一致，须核实写入归属');
  const supplements = entries.filter(e => e.data?.action === 'role' && e.data.dispatch === r.dispatch &&
    e.data.base === binding.base && e.data.sha === binding.sha);
  if (r.neverStarted) {
    requireFact(!written && !result && !supplements.length, label + '未启动记录与实际活动冲突');
    return 'not-started';
  }
  requireFact(!(restricted && (written || assignment || tag === 'implement')) &&
    !((tag === 'review' || tag === 'verify') && (written || assignment || !readOnly || (tag === 'review' && !review))),
    label + '冲突：只读与实际写入、实现任务或原始限制不一致');
  let role;
  if (written || assignment || tag === 'implement') role = 'implement';
  else if (tag || restricted) role = tag ?? (review ? 'review' : 'verify');
  if (role) {
    requireFact(!supplements.length, label + '已可独立判定，禁止补录覆盖');
    return role;
  }
  const entry = supplements[0];
  const data = entry?.data;
  const example = { action: 'role', ...binding, role: 'implement 或 verify', taskLine: 1, reportLine: 1 };
  const reason = label + '不足。仅历史任务可核对原文后按行号逐项补证，勿公开正文\n' + marker + JSON.stringify(example);
  requireFact(legacy && result && supplements.length === 1 && entry.time === entry.created &&
    entry.created >= r.completed && same(data, binding) &&
    Number.isSafeInteger(data.taskLine) && Number.isSafeInteger(data.reportLine), reason);
  const taskLine = lines[data.taskLine - 1] ?? '';
  const reportLine = result.body?.split(/\r?\n/)[data.reportLine - 1] ?? '';
  const implementation = data.role === 'implement' && /实现|修改|修复|开发/.test(taskLine) &&
    /(?:本人|我|本次|本轮)已(?:实现|修改|修复|提交)/.test(reportLine);
  const verification = data.role === 'verify' && !claimsEdit && (readDuty.test(taskLine) || /(?:^|[，。；])(?:禁止修改|不得改动)$/.test(taskLine)) &&
    /只读|未修改|未写入/.test(reportLine) && !/(?:本人|我|本次|本轮)已(?:实现|修改|修复|提交)/.test(result.body);
  requireFact(implementation || verification, reason);
  return data.role;
}

const roster = roles => hash(roles.map(r => r.proof));
const implementationIds = roles => roles.filter(r => r.role === 'implement').map(r => r.dispatch);

function deliveryEvidence(entries, issue, base, roles) {
  const delivery = entries.findLast(e => e.data?.action === 'deliver');
  const index = roles.findIndex(r => r.dispatch === delivery?.data.after);
  requireFact(index >= 0 && delivery.time === delivery.created &&
    roles.slice(0, index).every(r => r.role !== 'implement' && r.started > delivery.created) &&
    roles.slice(index).every(r => r.completed <= delivery.created) &&
    same(delivery.data, { issue: issue.id, base, sha: issue.head, publishable: true, roster: roster(roles.slice(index)) }) &&
    JSON.stringify(delivery.data.implementations) === JSON.stringify(implementationIds(roles)),
    '交付角色记录缺失、已改写或不覆盖完整实现集合，请先重新核实 deliver');
  return delivery;
}

function same(data, fields) {
  return data && Object.entries(fields).every(([key, value]) => data[key] === value);
}

function reviewContext(issue, from) {
  // 仅回放开发到评审的合法切换。其它标签、正文及工作区仍须逐项匹配。
  const labels = issue.labels.map(label => from === 'in-progress' && label === 'code-review' ? from : label);
  return hash([issue.bodyHash, issue.workspace?.id, labels.sort()]);
}

function reviewLink(plan, id) {
  return ['miyoo-review', '#' + plan.issue, plan.base, plan.sha, id, plan.round,
    plan.auxiliary ? 'auxiliary' : 'independent'].join(' ');
}

function evidence(source, issue, action, runId, reviewer, auxiliary) {
  const { entries } = records(source.gh, issue.id);
  const last = entries.at(-1);
  const data = last?.data;
  const { id, after, head, main } = issue;
  if (action === 'code-review') {
    requireFact(!issue.manual && !issue.pending.some(w => w !== issue.history[0]), '原区还有未确认退出的执行者');
    requireFact(data?.action === 'review' && data.base === main && data.sha === head,
      '缺少本轮送审计划或基线、提交已变化');
    const roles = dispatchRoles(source, issue, main, entries, true);
    return validateReview(source, issue, data, last, entries.slice(0, -1), '', roles, true);
  }
  const launching = dispatchActions.includes(action);
  const required = { action, base: main, sha: head ?? null, after };
  if (launching) {
    required.round = hash([id, runId]);
    required.context = reviewContext(issue);
    required.dependenciesMet = true;
    required.conflictFree = true;
  }
  if (action === 'auto' && issue.earlier.length) required.earlierChecked = issue.earlier.join(',');
  if (action === 'resume') required.notRetry = true;
  if (action === 'review') Object.assign(required, { issue: id, reviewer, testsPassed: true,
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
  const merging = action === 'merge' || action === 'in-review';
  const bound = merging || action === 'review' || action === 'deliver';
  const roles = bound ? dispatchRoles(source, issue,
    action === 'in-review' ? entries.at(-2)?.data?.base : main, entries) : [];
  if (bound) Object.assign(required, { issue: id, roster: roster(roles) });
  const example = { ...required };
  if (action === 'in-review') example.scene = '填写已实测的场景和结果';
  if (bound) {
    requireFact(roles.every(r => r.role !== 'implement' || r.succeeded), '存在未成功结束的实现派工，请先核实执行状态');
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
  const hint = '\n原单仓主另起一行，核实后填写（不得照抄未核实结论）\n' + marker + JSON.stringify(example);
  requireFact(same(data, required), '缺少本轮有效的原单记录或最新记录与动作不一致' + hint);
  if (action === 'in-review') requireFact(typeof data.scene === 'string' && data.scene.trim() &&
    data.scene.trim() !== example.scene, '须先刷新 47632 并在原单记录实测场景与结果' + hint);
  if (bound) {
    requireFact(roles.some(r => r.role === 'implement') &&
      JSON.stringify(data.implementations) === JSON.stringify(implementationIds(roles)) &&
      roles.every(r => r.completed <= last.created), '实现者遗漏、角色冲突或记录早于派工完成' + hint);
  }
  if (required.earlierChecked) requireFact(issue.earlier.every(i => ['依赖', '冲突'].includes(data.skipped?.[i])),
    '须核实编号更小的 Ready；每单只能填「依赖」或「冲突」' + hint);
  const prior = entries.slice(0, -1);
  if (launching) requireFact(!prior.some(e => e.data?.round === required.round && e.data.after !== after),
    '本轮已有后续派工，禁止重复启动');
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
      '缺少对应原单的合入前通过记录');
    source.git('merge-base', '--is-ancestor', gate.base, main);
    return validateReview(source, issue, gate, prior.at(-1), prior.slice(0, -1), hint, roles);
  }
  if (action === 'review' || action === 'merge') {
    return validateReview(source, issue, data, last, prior, hint, roles);
  }
  return fields;
}

// 评审员仅在核对送审内容、验收结果并通过后使用该标题。
// worker_done 的 succeeded 仅代表完成；结论另由同派工的精确标题证明。
function passSubject(issue, plan) {
  return 'MiYoo #' + issue.id + ' 评审通过 ' +
    hash([issue.id, issue.workspace.id, plan.id, plan.created, plan.digest]);
}

function verifyVerdict(orca, review, subject) {
  requireFact(/^run_[a-z0-9]+$/.test(review.run) && /^task_[a-z0-9]+$/.test(review.task) &&
    typeof review.sender === 'string' && review.sender, '评审派工缺少来源');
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
    '未查到本次派工唯一匹配的独立评审通过回执');
  return verdict.msg.id;
}

function validateReview(source, issue, data, last, prior, hint, roles, starting = false) {
  const { after, id, workspace, history } = issue;
  const merging = data.action === 'merge';
  const dispatched = merging || starting;
  const record = merging ? prior.at(-1) : last;
  const plan = record?.data;
  const ids = data.implementations;
  requireFact(Array.isArray(ids) && ids.length && new Set(ids).size === ids.length, '缺少唯一实现派工清单' + hint);
  requireFact(record && Number.isSafeInteger(record.id) && record.time === record.created &&
    same(plan, { action: 'review', issue: id, base: data.base, sha: issue.head, context: reviewContext(issue, plan?.from),
      publishable: true, dependenciesMet: true, conflictFree: true, testsPassed: true }) &&
    /^[0-9a-f]{20}$/.test(plan.round) && Number.isSafeInteger(plan.passedTests) && plan.passedTests > 0 &&
    ['in-progress', 'code-review'].includes(plan.from) && typeof plan.auxiliary === 'boolean' &&
    (issue.labels.includes(plan.from) || (plan.from === 'in-progress' && issue.labels.includes('code-review'))) &&
    plan.after === history[dispatched ? 1 : 0]?.dispatchId && plan.after &&
    JSON.stringify(plan.implementations) === JSON.stringify(ids),
    '缺少本轮同版本、同工作区及相同实现清单的有效送审和验收记录' + hint);
  const planned = dispatched ? roles.slice(1) : roles;
  const delivery = deliveryEvidence(prior, issue, data.base, planned);
  requireFact(plan.roster === roster(planned) && delivery.created <= record.created && delivery.id < record.id &&
    planned.every(r => r.completed <= record.created), '角色记录与交付或送审不一致');
  const implementers = roles.filter(r => r.role === 'implement');
  const fields = { implementers, roleEvidence: roles, declared: ids, localOnly: !data.publishable,
    dependenciesMet: data.dependenciesMet, conflictFree: data.conflictFree };
  requireFact(implementers.every(i => i.succeeded && i.completed <= record.created),
    '实施派工未成功结束或晚于送审');
  const subject = passSubject(issue, record);
  const link = reviewLink(plan, record.id);
  if (!dispatched) return { ...fields, auxiliary: plan.auxiliary, link, subject: plan.auxiliary ? null : subject };
  const review = roles[0];
  requireFact(review.role === 'review' && review.link === link && review.agent === plan.reviewer &&
    record.created < review.started && (review.live || review.succeeded), '评审类型、启动时间、原任务绑定或评审派工不符');
  if (starting) return { ...fields, review, reviewStarted: true, auxiliary: plan.auxiliary };
  requireFact(!plan.auxiliary, '辅助复核不能放行');
  requireFact(data.plan === record.id && data.round === plan.round && record.id < last.id &&
    last.created === last.time && !prior.slice(0, -1).some(e => e.data?.action === 'merge' && e.data.after === after),
    '合入记录未绑定本轮送审或回执已用' + hint);
  requireFact(history[0]?.state === 'succeeded' && review.succeeded && review.agent === plan.reviewer && after !== plan.after &&
    record.created < review.started && review.started <= review.completed && review.completed <= last.created,
    '评审类型或时序错误，评审停止或记录早于评审完成');
  const verdictId = verifyVerdict(source.orca, review, subject);
  requireFact(verdictId === review.message, '评审结果与任务回执不一致');
  return { ...fields, previousPreviewVerified: data.previousPreviewVerified,
    tests: { passed: plan.testsPassed, sha: plan.sha },
    reviewPlan: { ...plan, workspaceId: workspace.id, created: record.created },
    review: { ...review, verdictId, round: data.round, recorded: last.created, passed: true, issue: id, record: String(last.id),
      workspaceId: workspace.id, readOnly: data.readOnly, sha: plan.sha, base: plan.base } };
}

export function workflow(argv, read = run, owner = lockOwner) {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true,
    options: { run: { type: 'string' }, agent: { type: 'string' }, auxiliary: { type: 'boolean', default: false } } });
  const [action, raw] = positionals;
  const number = Number(raw), runId = values.run, reviewer = values.agent;
  const launching = dispatchActions.includes(action);
  requireFact(positionals.length === 2 && /^[1-9]\d*$/.test(raw) && Number.isSafeInteger(number) &&
    (launching || ['audit', 'deliver', 'code-review', 'rework', 'merge', 'in-review'].includes(action)), usage);
  requireFact(!values.auxiliary || action === 'review', usage);
  if (action === 'review') requireFact(['antigravity', 'claude', 'codex'].includes(reviewer), usage);
  const src = source(read);
  const checkLock = () => {
    if (!launching) return;
    requireFact(runId?.trim() && !/[\r\n]/.test(runId), '请传 --run 本轮ID');
    let held;
    try { held = owner(src.git('rev-parse', '--path-format=absolute', '--git-common-dir')); }
    catch { throw new Refusal('无法核对 miyoo-dispatch.lock/owner'); }
    requireFact(held === runId, '认领锁不属于本轮');
  };
  checkLock();
  const { issues, target } = snapshot(src, number);
  const audit = checkWorkflow({ issues, action: 'audit', number });
  requireFact(!audit.length, audit.join('，'));
  if (action === 'audit') {
    let result = '#' + number + ' 三处状态一致，开放 ' + issues.length +
      '，当前工作区活跃派工 ' + target.pending.length + '，未匹配派工的活动会话 ' + target.manual;
    if (target.labels.includes('blocked') && target.labels.some(l => ['in-progress', 'code-review'].includes(l)) && !target.running &&
        target.after && !target.waitingForUser) {
      result += '\n仍占席，仅确认全员停手且只等用户时由仓主补录\n' + marker +
        JSON.stringify({ action: 'pause', after: target.after, sha: target.head, waitingForUser: true, stopped: true });
    }
    return result;
  }
  if (launching || action === 'deliver' || action === 'merge' || action === 'in-review') {
    requireFact(!target.running, '同一工作区已有执行者或未确认退出，禁止重复操作');
  }
  if (['review', 'resume', 'retry', 'merge', 'deliver', 'code-review', 'rework', 'in-review'].includes(action)) {
    requireFact(target.workspace && target.after, '缺少原工作区或派工记录');
  }
  if (action === 'in-review') {
    requireFact(target.labels.includes('code-review') && !target.labels.includes('blocked') &&
      target.head === target.remote && target.upstream === 'origin/' + target.branch, '待验收状态或交付分支不符');
    src.git('merge-base', '--is-ancestor', target.head, target.main);
  }
  Object.assign(target, evidence(src, target, action, runId, reviewer, values.auxiliary));
  const actualMain = target.main;
  if (action === 'in-review') {
    // 合入后 main 已推进，复核原来通过时的基线和同一评审回执。
    target.main = target.review.base;
  }
  if (['merge', 'in-review'].includes(action)) src.git('merge-base', '--is-ancestor', target.main, target.head);
  const decision = action === 'auto' ? 'claim' : action === 'in-review' ? 'merge' : action;
  const errors = checkWorkflow({ issues, action: decision, number,
    manual: action === 'claim', reviewer, runId, lockOwner: runId });
  requireFact(!errors.length, errors.join('，'));
  checkLock();
  const binding = target.link ? '\n在评审任务书选用行后放入以下两行，正文明确只读评审\nmiyoo-role review\n' + target.link : '';
  const roleHint = ['claim', 'auto', 'resume', 'retry'].includes(action) ?
    '\n实现任务书首行或选用行后写 miyoo-role implement；仅验证写 miyoo-role verify 并明确只读。任务标题以 #' + number + ' 开头。' : '';
  const instruction = target.subject ? '\n评审员仅在核对本轮验收依据且独立通过时，worker_done 使用精确标题\n' + target.subject : '';
  return '#' + number + ' ' + action + ' 核对通过，主线 ' + actualMain +
    (target.head ? '，任务提交 ' + target.head : '') + binding + instruction + roleHint;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    console.log(workflow(process.argv.slice(2)));
  } catch (error) {
    console.error('拒绝执行。' + (error instanceof Refusal ? error.message : '查询失败、返回不完整或参数错误。' + usage));
    process.exitCode = 1;
  }
}
