import { digest, scope, fileState, fileSnapshot, verifyFiles, Refusal, requireFact, isAncestor } from './workflow-files.mjs';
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
const usage = 'npm run workflow -- audit|legacy|claim|auto|resume|retry|review|files-before|files-after|files-check|code-review|rework|deliver|merge|in-review <单号> [--run 本轮ID] [--agent 类型] [--role review|verify] [--dispatch 派工ID] [--auxiliary]';
const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 20);
// 不透传外部命令的错误正文、路径、凭据或评论。所有外部查询均只读。
function run(bin, args) {
  return execFileSync(bin === 'orca' ? process.env.ORCA_CLI_COMMAND || 'orca' : bin, args, {
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 30000,
  }).trimEnd();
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
  const entries = [], files = [];
  let latest;
  for (const c of owner) {
    const evidence = c.body.split(/\r?\n/).map(line => line.trim()).filter(line => /^miyoo-files\b/.test(line));
    if (evidence.length) {
      let data;
      try { data = JSON.parse(evidence[0].slice('miyoo-files '.length)); } catch { /* 下方统一拒绝 */ }
      requireFact(evidence.length === 1 && ['before', 'after'].includes(data?.phase) && c.updated_at === c.created_at,
        '待核实：文件证据无效或经编辑，请对账原单');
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

function source(read) {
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

// 无独立工作区时无法按单号归属主区执行者。仅在主区完全停手时接受仓主对账。
// 主区任何新活动使旧凭据失效，宁可暂时多计席，不根据自然语言猜测派工归属。
function sharedState(orca, main, pool) {
  requireFact(main.id && main.hostId === 'local', '共享主区身份缺失，暂停单保留占位');
  const list = orca('agent', 'list', '--worktree', 'id:' + main.id);
  requireFact(list.truncated === false && !list.nextCursor && !list.hostScope.omittedHostIds.length &&
    (list.totalCount == null || list.totalCount === list.agents.length) &&
    list.agents.every(a => a.hostId === 'local' && a.worktreeId === main.id &&
      a.orcaSessionId && Number.isFinite(a.updatedAt)), '共享主区会话缺证，暂停单保留占位');
  const history = pool.filter(w => w.workspace === main.id);
  const latest = history[0];
  let ended = 0;
  if (latest) {
    const { dispatch, worker } = orca('orchestration', 'worker-show', '--dispatch', latest.dispatchId, '--full');
    ended = utc(dispatch.completedAt);
    requireFact(dispatch.id === latest.dispatchId && worker.dispatchId === dispatch.id &&
      worker.worktreeId === main.id && dispatch.taskId === latest.taskId && worker.state === latest.state &&
      ['failed', 'completed'].includes(dispatch.status) && Number.isFinite(ended), '共享主区最新派工未对清');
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
  requireFact(Array.isArray(pages) && pages.length && pages.every(Array.isArray), '暂停单缺少流转历史');
  const events = pages.flat().filter(e => ['labeled', 'unlabeled', 'closed', 'reopened',
    'project_v2_item_status_changed'].includes(e.event));
  const lastBlock = events.findLast(e => e.label?.name === 'blocked');
  requireFact(lastBlock?.event === 'labeled' && events.every(e => Number.isSafeInteger(e.id) &&
    Number.isFinite(Date.parse(e.created_at))) && (row.lastEditedAt === null || Number.isFinite(Date.parse(row.lastEditedAt))),
    '暂停单状态时间缺证，保留占位');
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
  let shared;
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
      workspace: tree && { id: tree.id, path: tree.path, issue: tree.linkedIssue, name: tree.displayName, status: tree.workspaceStatus, comment: tree.comment },
      branch: tree?.branch?.replace(/^refs\/heads\//, ''), head: tree?.head };
    if (!tree && labels.some(l => ['in-progress', 'code-review'].includes(l))) {
      requireFact(!trees.some(t => t.branch?.startsWith('refs/heads/issue-' + id + '-') ||
        t.displayName?.startsWith('issue-' + id + '-')), '同编号工作区绑定不符');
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
  for (const issue of issues.filter(i => i.pause)) {
    requireFact(![...local, ...remote].some(([ref]) => ref.startsWith('refs/heads/issue-' + issue.id + '-')),
      '#' + issue.id + ' 同编号分支未绑定工作区，暂停前须核对归属');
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

// #27 的授权评论由 GitHub 记时。只认这个不可后移的上界，不能从待审分支、
// 当前时间或补录评论指定切换日期。
const boundary = { id: 7655588595, time: '2026-12-12T16:29:49Z' };
const beforeMigration = time => Number.isFinite(time) && time < Date.parse(boundary.time);

function migrationAnchor(source) {
  const anchor = source.gh('repos/' + repo + '/issues/comments/' + boundary.id);
  requireFact(anchor.id === boundary.id && anchor.issue_url === 'https://api.github.com/repos/' + repo + '/issues/27' &&
    anchor.user?.login === 'zhoujieh' && anchor.author_association === 'OWNER' &&
    anchor.created_at === boundary.time && anchor.updated_at === boundary.time &&
    typeof anchor.body === 'string' && anchor.body.trim(), '旧派工切换依据缺失或已改变');
  return digest(anchor.body);
}

// 迁移不授予只读身份。即使失败、停止或没有文件清单，也须核实原始归属与最终占用。
function legacyReceipt(orca, issue, row, details, agent) {
  const { dispatch: d, worker: w, projection: p, terminalResource: resource } = details;
  const error = row.dispatchId + ' 旧派工身份、退出或资源归属缺证';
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

function replacedStop(orca, issue, r, task, result) {
  const peers = workers(orca, r.run).filter(w => w.taskId === r.task && w.dispatchId !== r.dispatch);
  if (peers.length !== 1 || !issue.history.some(w => w.dispatchId === peers[0].dispatchId)) return false;
  const next = receipt(orca, issue, peers[0].dispatchId, true);
  return next.run === r.run && next.task === r.task && r.completed <= next.started &&
    next.started <= next.completed && Math.abs(utc(result.completedAt) - next.completed) < 1000 &&
    next.sender === result.reportedBy && next.sender === result.completedBy &&
    result.provenance === 'worker_report' && result.messageId && Array.isArray(result.filesModified) &&
    ((next.succeeded && task.status === 'completed' && result.outcome === 'succeeded') ||
      (next.failed && task.status === 'failed' && result.outcome === 'failed'));
}

function legacyRole(source, issue, r, task, binding, entries, window, changes) {
  const required = { action: 'legacy', boundary: boundary.id, anchor: migrationAnchor(source), ...binding, run: r.run, task: r.task, agent: r.agent,
    original: digest([task.id, task.run_id, task.created_at, task.task_title, task.spec, task.status, task.result]),
    commits: digest(changes) };
  const matches = entries.filter(e => e.data?.action === 'legacy' && e.data.dispatch === r.dispatch &&
    e.data.base === binding.base && e.data.sha === binding.sha);
  const record = matches.at(-1);
  const reason = r.dispatch + ' 待核实：逐笔对照原始任务书、回执和候选差异，仅保守排除该类型，不追认为只读。' +
    (r.succeeded && window.length ? '确有本人实施提交时可另填 commit 完整 SHA。' : '') +
    '\n' + marker + JSON.stringify(required);
  requireFact(matches.length === 1 && record.created === record.time &&
    record.created > Math.max(Date.parse(boundary.time), r.completed) && record.created <= Date.now() &&
    Number.isSafeInteger(record.id) && same(record.data, required) &&
    Object.keys(record.data).every(k => k === 'commit' || Object.hasOwn(required, k)), reason);
  let role = 'legacy';
  if (record.data.commit !== undefined) {
    const commit = window.find(c => c.sha === record.data.commit);
    requireFact(r.succeeded && commit &&
      source.git('diff-tree', '--root', '--no-commit-id', '-r', '-m', '--raw', '-z', commit.sha).length,
    '旧派工提交缺少成功执行、同期差异或提交依据');
    role = 'implement';
  }
  return { ...r, role, reconciled: record.created, proof: hash([required, record.id, record.created, record.digest]) };
}

function receipt(orca, issue, dispatch, migrating = false) {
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
  const historical = migrating ? legacyReceipt(orca, issue, issue.history.find(w => w.dispatchId === dispatch), details, agent) : null;
  const releaseProof = failed && !migrating && failedRelease(orca, issue, details, agent);
  return { dispatch, agent, stopped, neverStarted, launched, ...(historical ? { historical } : {}), ...(failed ? { failed, releaseProof } : {}),
    started: utc(neverStarted ? d.createdAt : d.dispatchedAt), completed: utc(d.completedAt),
    run: d.runId, task: d.taskId, sender: d.assigneeHandle,
    endpoint: d.processIncarnation && worker.agentTerminalHandle === d.assigneeHandle &&
      worker.startOptions.resolvedWorktreeId === issue.workspace.id &&
      details.terminalResource?.endpointIncarnation === d.processIncarnation &&
      details.terminalResource.worktreeId === issue.workspace.id && details.terminalResource.terminalHandle === d.assigneeHandle &&
      details.terminalResource.ownerDispatchId === d.id && details.terminalResource.endpointId
      ? digest([d.processIncarnation, details.terminalResource.endpointId]) : null,
    succeeded: worker.state === 'succeeded' && d.status === 'completed' };
}

// 角色来自目标工作区历次派工的原始任务、回执与候选提交；评论只作受限的历史补证。
const utc = value => Date.parse(value?.replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)$/, '$1T$2Z'));

function dispatchRoles(source, issue, base, evidence, { starting, capture, inspect, migrate } = {}) {
  const { git, orca } = source;
  const { entries, files: captures } = evidence;
  const version = { ...scope(issue), base, sha: issue.head };
  requireFact(/^[a-f0-9]{40}$/.test(base), '缺少对应原单的合入前通过记录');
  const changes = git('log', '--format=%H %ct', base + '..' + issue.head).split('\n').filter(Boolean);
  requireFact(changes.length && changes.every(line => /^[a-f0-9]{40} \d+$/.test(line)), '候选提交历史缺失');
  const commits = changes.map(line => {
    const [sha, time] = line.split(' ');
    return { sha, time: Number(time) * 1000 };
  });
  let state;
  const current = () => state ??= fileSnapshot(git, issue);
  // 原有的实现提交补证沿用仓内协议起点，并受固定迁移上界限制。
  const intro = git('log', '--reverse', '--format=%ct', '-Smiyoo-role', issue.head, '--', 'scripts/workflow.mjs');
  const cutoff = Math.min(Number(intro.split('\n')[0]) * 1000, Date.parse(boundary.time));
  requireFact(Number.isFinite(cutoff) && cutoff >= 0, '无法核实角色协议起点，请核对候选 Git 历史');
  const runs = new Map();
  const seen = new Set();
  const start = inspect ? issue.history.findIndex(w => w.dispatchId === inspect) : 0;
  requireFact(start >= 0, '待核实：派工不属于本工作区');
  const hasLegacy = row => entries.some(e => e.data?.action === 'legacy' && e.data.dispatch === row.dispatchId &&
    e.data.base === base && e.data.sha === issue.head);
  const lookup = row => receipt(orca, issue, row.dispatchId, hasLegacy(row) || migrate === row.dispatchId);
  let nextStart = start && !migrate ? lookup(issue.history[start - 1]).started : Infinity;
  const selected = capture || inspect ? issue.history.slice(start, start + 1) : issue.history;
  const roles = selected.map((row, index) => {
    const pos = index + start;
    const r = lookup(row);
    const key = r.run + '/' + r.task;
    requireFact(/^run_[\w-]+$/.test(r.run) && /^task_[\w-]+$/.test(r.task) &&
      row.taskId === r.task, r.dispatch + ' 任务归属缺失或重复');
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
    // 同一任务停止后重派时 task-list 只保留最终结果。逐笔查全，同任务的
    // 后继必须独立匹配回执，否则旧派工既不能借用结果也不能忽略重复。
    const replaced = r.historical && r.stopped && result && replacedStop(orca, issue, r, task, result);
    requireFact(!seen.has(key) || replaced, r.dispatch + ' 任务归属缺失或重复');
    seen.add(key);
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
      r.dispatch + ' 派工尚未结束、任务和回执冲突或缺证');
    const window = commits.filter(({ time }) => time >= r.started && (live || time <= r.completed));
    const lines = task.spec.trim().split(/\r?\n/);
    const links = lines.filter(line => line.startsWith('miyoo-review '));
    const markers = lines.filter(line => /^\s*miyoo-role\b/.test(line));
    const tag = /^miyoo-role (implement|review|verify)$/.exec(markers[0]?.trim())?.[1];
    const legacy = !markers.length && r.started < cutoff;
    const label = r.dispatch + ' 角色证据';
    requireFact(legacy || (r.historical && !markers.length) || (tag && markers.length === 1 && (lines[0] === markers[0] ||
      (/^选用/.test(lines[0]) && lines.filter(l => l.trim())[1] === markers[0]))), label + '缺失或标记冲突' +
        (beforeMigration(r.started) ? '，请逐笔核对 legacy ' + issue.id + ' --dispatch ' + r.dispatch : ''));
    // 仅检查显式单号字段和协议行。不读取标题及正文的语义。
    const declared = /^(?:Issue\s*)?#(\d+)\b/i.exec(task.task_title?.trim())?.[1];
    requireFact((!declared || Number(declared) === issue.id) && links.length <= 1, label + '与单号或任务绑定冲突');
    r.link = links[0] ?? null;
    r.message = replaced ? null : result?.messageId;
    const files = replaced ? [] : result?.filesModified ?? [];
    const binding = { ...version, dispatch: r.dispatch,
      taskProof: digest([r.run, r.task, task.created_at, markers, links]),
      receiptProof: digest([r, task.status, files, window]) };
    if (r.historical) {
      nextStart = r.started;
      const captured = captures.some(e => e.data.dispatch === r.dispatch || (e.data.phase === 'before' &&
        e.data.after === (issue.history[pos + 1]?.dispatchId ?? null)));
      const assigned = entries.some(e => e.data?.action === 'role' && e.data.dispatch === r.dispatch &&
        e.data.sha === issue.head && e.data.base === base);
      requireFact(!live && !r.neverStarted && !(tag === 'implement' && r.succeeded) && !captured && !assigned,
        '旧派工补证冲突，请先核对原角色和同期文件记录');
      return legacyRole(source, issue, r, task, binding, entries, tag ? [] : window, changes);
    }
    const role = classifyRole(git, tag, r, binding, entries, window, files, label);
    if (failedExit) requireFact(role === 'review', label + '冲突：失败派工不是只读评审');
    const readOnly = role === 'review' || role === 'verify';
    const evidence = readOnly ? verifyFiles({ issue, receipt: r, base, records: captures,
      role, live, capture, current, git, nextStart,
      priorEnd: issue.history[pos + 1] ? lookup(issue.history[pos + 1]).completed : -Infinity }) : {};
    nextStart = r.started;
    return { ...r, role: failedExit ? 'failed-review' : role, live, seal: evidence.seal,
      proof: hash([binding, role, evidence.proof]) };
  });
  if (inspect) return roles[0].role;
  if (capture) {
    requireFact(roles[0]?.seal, '待核实：只能采集上一笔已结束的只读派工');
    return roles[0].seal;
  }
  for (const [index, failed] of roles.entries()) {
    if (failed.role !== 'failed-review' && !(failed.role === 'legacy' && !failed.succeeded)) continue;
    requireFact(roles.slice(0, index).some(r => r.role === 'implement' && r.succeeded && r.started >= failed.completed),
      failed.dispatch + (failed.role === 'legacy' ? ' 历史失败或停止' : ' 失败只读评审') +
        '后尚无可核实的成功返修，请核对原区后续实现及时间');
  }
  return roles;
}

function classifyRole(git, tag, r, binding, entries, window, files, label) {
  const supplements = entries.filter(e => e.data?.action === 'role' && e.data.dispatch === r.dispatch &&
    e.data.base === binding.base && e.data.sha === binding.sha);
  const changes = window.length || files.length;
  if (r.neverStarted) {
    requireFact(!changes && !r.message && !supplements.length, label + '未启动记录与实际活动冲突');
    return 'not-started';
  }
  if (tag) {
    requireFact(!supplements.length, label + '已声明职责，不得补证覆盖');
    requireFact(tag === 'implement' || !changes, label + '冲突：提交或文件记录与只读职责不一致，须核实归属');
    return tag;
  }

  // 旧任务没有结构化角色。人工只能补入实现集合，不能以补证排除某个 Agent。
  const record = supplements[0];
  const commit = window.find(c => c.sha === record?.data.commit);
  const example = { action: 'role', ...binding, role: 'implement', commit: '核实后填写派工期内的实际提交 SHA' };
  const reason = label + '不足，待核实：请对照原始派工和 Git 差异核实提交归属；无同期证据不得追补只读' +
    (window.length ? '\n' + marker + JSON.stringify(example) : '，缺少可关联的提交，请人工对账');
  requireFact(r.succeeded && r.endpoint && commit && supplements.length === 1 &&
    record.created === record.time && record.created >= r.completed &&
    same(record.data, { ...binding, role: 'implement' }), reason);
  const delta = git('diff-tree', '--root', '--no-commit-id', '-r', '-m', '--raw', '-z', commit.sha);
  requireFact(delta.length > 0, reason);
  return 'implement';
}

const roster = roles => hash(roles.map(r => r.proof));
const implementationIds = roles => roles.filter(r => r.role === 'implement').map(r => r.dispatch);

function deliveryEvidence(entries, issue, base, roles) {
  const delivery = entries.findLast(e => e.data?.action === 'deliver');
  const index = roles.findIndex(r => r.dispatch === delivery?.data.after);
  requireFact(index >= 0 && delivery.time === delivery.created &&
    roles.slice(0, index).every(r => !['legacy', 'implement'].includes(r.role) && r.started > delivery.created) &&
    roles.slice(index).every(r => r.completed <= delivery.created && (!r.reconciled || r.reconciled <= delivery.created)) &&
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
  const archive = records(source.gh, issue.id);
  const { entries } = archive;
  const last = entries.at(-1);
  const data = last?.data;
  const { id, after, head, main } = issue;
  if (action === 'code-review') {
    requireFact(!issue.manual && !issue.pending.some(w => w !== issue.history[0]), '原区还有未确认退出的执行者');
    requireFact(data?.action === 'review' && data.sha === head && isAncestor(source.git, data.base, main),
      '缺少本轮送审计划或基线、提交已变化；请核对原单送审记录，若提交变更或主线已改写，请先同步分支后重新 deliver、review 并重派评审');
    const roles = dispatchRoles(source, issue, data.base, archive, { starting: true });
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
  if (['claim', 'auto'].includes(action) && issue.restart) {
    requireFact(issue.restart.idle, '共享主区仍有活动，复工前须先核实没有重复执行');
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
    const reviewEntry = data?.action === 'merge' ? prior.at(-1) : entries.findLast(e => e.data?.action === 'review');
    if (reviewEntry?.data?.action === 'review') {
      requireFact(isAncestor(source.git, reviewEntry.data.base, main),
        '待核实：送审基线 ' + reviewEntry.data.base + ' 不是当前主线 ' + main +
        ' 的祖先（主线可能已改写）；请先同步分支后重新 deliver、review 并重派评审');
    }
    if (/^[a-f0-9]{40}$/.test(reviewEntry?.data?.base)) roleBase = reviewEntry.data.base;
  } else if (action === 'in-review') {
    const reviewEntry = data?.action === 'in-review' ? entries.at(-3) : entries.at(-2);
    const gateEntry = data?.action === 'in-review' ? entries.at(-2) : entries.at(-1);
    roleBase = reviewEntry?.data?.action === 'review' ? reviewEntry.data.base : gateEntry?.data?.base;
  }
  const roles = bound ? dispatchRoles(source, issue, roleBase, archive) : [];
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
      roles.every(r => r.completed <= last.created && (!r.reconciled || r.reconciled <= last.created)), '实现者遗漏、角色冲突或记录早于派工完成' + hint);
  }
  if (required.earlierChecked) requireFact(issue.earlier.every(i => ['依赖', '冲突'].includes(data.skipped?.[i])),
    '须核实编号更小的 Ready；每单只能填「依赖」或「冲突」' + hint);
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
    options: { run: { type: 'string' }, agent: { type: 'string' }, role: { type: 'string' }, dispatch: { type: 'string' }, auxiliary: { type: 'boolean', default: false } } });
  const [action, raw] = positionals;
  const number = Number(raw), runId = values.run, reviewer = values.agent;
  const launching = dispatchActions.includes(action);
  requireFact(positionals.length === 2 && /^[1-9]\d*$/.test(raw) && Number.isSafeInteger(number) &&
    (launching || ['audit', 'legacy', 'files-before', 'files-after', 'files-check', 'deliver', 'code-review', 'rework', 'merge', 'in-review'].includes(action)), usage);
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
  const unresolved = issues.filter(i => i.pause && !i.pause.valid);
  if (action === 'audit' && unresolved.length) {
    const hints = unresolved.map(i => i.running ? '#' + i.id + ' 共享主区仍有活动，不可释放' :
      '#' + i.id + ' 未核实停手和释放，保留占位。仓主核对所有认领和派工后补实际原因、恢复条件及有效期：\n' +
        marker + JSON.stringify(i.pause.template));
    throw new Refusal([...audit, ...hints].join('\n'));
  }
  requireFact(!audit.length, audit.join('，'));
  if (action === 'audit') {
    let result = '#' + number + ' 三处状态一致，开放 ' + issues.length +
      (target.pause?.valid ? '，无区暂停已核实释放' : '') +
      '，当前工作区活跃派工 ' + target.pending.length + '，未匹配派工的活动会话 ' + target.manual;
    if (target.labels.includes('blocked') && target.labels.some(l => ['in-progress', 'code-review'].includes(l)) && !target.running &&
        target.after && !target.waitingForUser) {
      result += '\n仍占席，仅确认全员停手且只等用户时由仓主补录\n' + marker +
        JSON.stringify({ action: 'pause', after: target.after, sha: target.head, waitingForUser: true, stopped: true });
    }
    return result;
  }
  if (action === 'legacy') {
    requireFact(target.workspace && /^ctx_[a-z0-9]+$/.test(values.dispatch), '请传 --dispatch 目标派工ID');
    const role = dispatchRoles(src, target, target.main, records(src.gh, number),
      { inspect: values.dispatch, migrate: values.dispatch });
    return '该笔旧派工已核对：' + role + '，不代替交付、验收或独立放行';
  }
  if (action === 'files-check') {
    requireFact(target.workspace && /^ctx_[a-z0-9]+$/.test(values.dispatch), '请传 --dispatch 目标派工ID');
    const role = dispatchRoles(src, target, target.main, records(src.gh, number), { inspect: values.dispatch });
    return '仅核对该派工的文件证据：' + role + '，不代替完整历史或放行检查';
  }
  if (action === 'files-before' || action === 'files-after') {
    requireFact(!target.running && target.workspace && !target.labels.includes('blocked'), '会话尚在工作、原区未绑定或存在阻塞');
    if (action === 'files-after') {
      const seal = dispatchRoles(src, target, target.main, records(src.gh, number), { capture: true });
      return 'miyoo-files ' + JSON.stringify(seal);
    }
    requireFact(['antigravity', 'claude', 'codex'].includes(reviewer) && runId?.trim() && ['review', 'verify'].includes(values.role), '须传 --agent、--run 和 --role review|verify');
    return 'miyoo-files ' + JSON.stringify({ phase: 'before', ...scope(target), base: target.main, sha: target.head,
      role: values.role, agent: reviewer, after: target.after, round: hash([number, runId]), state: fileState(src.git, target) });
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
  const errors = checkWorkflow({ issues, action: decision, number,
    manual: action === 'claim', reviewer, runId, lockOwner: runId });
  requireFact(!errors.length, errors.join('，'));
  checkLock();
  const binding = target.link ? '\n评审结束后、下一次派工前运行 npm run workflow -- files-after ' + number + ' 并将输出原样记录在原单。\n在评审任务书选用行后放入以下两行，正文明确只读评审\nmiyoo-role review\n' + target.link : '';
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
