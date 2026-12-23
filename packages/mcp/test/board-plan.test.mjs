import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { expectedOrcaAgentId } from '../../server/src/agents.mjs';
import { getGroupSessionId, readAgentSessions } from '../../server/src/agent-sessions.mjs';
import { profileDirFor, projectIdFor } from '../../server/src/project-location.mjs';
import { start } from '../../server/src/server.mjs';
import { serve } from '../src/server.mjs';
import { isolateProcessAgentEnv } from './helpers/test-utils.mjs';

async function sendRpc(input, output, message) {
  return new Promise(resolve => {
    let buffer = '';
    const onData = chunk => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const parsed = JSON.parse(line);
        if (parsed.id === message.id) {
          output.off('data', onData);
          resolve(parsed);
          return;
        }
      }
    };
    output.on('data', onData);
    input.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  });
}

async function fetchPresence(app) {
  const res = await fetch(new URL('/' + app.slug + '/api/presence', app.origin));
  assert.equal(res.status, 200);
  return (await res.json()).agents;
}

async function waitFor(check, { timeoutMs = 3000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(intervalMs);
  }
  if (lastError) throw lastError;
  return check();
}

async function setupProject(t, { groups = [], scenes = [], nodes = {}, sessionId = null } = {}) {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-224-plan-'));
  const miyooHome = path.join(temp, 'home');
  isolateProcessAgentEnv(t, { MIYOO_HOME: miyooHome });
  const projRaw = path.join(temp, 'proj');
  await mkdir(path.join(projRaw, 'canvas'), { recursive: true });
  await writeFile(path.join(projRaw, 'canvas', 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: '渐进搭建测试项目',
    groups,
    scenes,
  }, null, 2));
  await writeFile(path.join(projRaw, 'canvas', 'layout.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    nodes,
  }, null, 2));
  const proj = await realpath(projRaw);
  const app = await start({ project: proj, port: 0, miyooHome });
  t.after(async () => {
    app.server.closeAllConnections();
    await app.close();
    await rm(temp, { recursive: true, force: true });
  });

  const input = new PassThrough();
  const output = new PassThrough();
  const agentId = sessionId ? expectedOrcaAgentId(sessionId) : 'claude-224-planner';
  const session = serve({
    input,
    output,
    project: proj,
    server: app.origin,
    miyooHomeDir: miyooHome,
    agentId,
    ...(sessionId ? { sessionId } : {}),
    heartbeatMs: 500,
    agentTtlMs: 10_000,
  });
  t.after(() => { input.end(); session.close?.(); });

  const initRes = await sendRpc(input, output, {
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', clientInfo: { name: 'Claude Code' }, capabilities: {} },
  });

  let rpcId = 2;
  const callTool = async (name, args = {}) => {
    const res = await sendRpc(input, output, {
      id: rpcId++,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    if (res.result?.isError) {
      throw new Error(res.result.content[0].text);
    }
    const text = res.result.content[0].text;
    return name === 'miyoo_guide' ? text : JSON.parse(text);
  };

  return { proj, miyooHome, app, agentId, initRes, callTool };
}

test('[MCP] miyoo_plan_boards：批量原子落盘、顺序排布不重叠、自动绑定分组与已有真实画板保护（#224）', async t => {
  const sessionId = 'orca_session_id:11112222-3333-4444-8555-666677778888';
  const { proj, miyooHome, callTool } = await setupProject(t, {
    groups: [
      { id: 'scene-shop', title: '商城核心', kind: 'free', nav: true },
    ],
    scenes: [
      {
        id: 'existing-real',
        parent: 'scene-shop',
        title: '已有真实页',
        source: { kind: 'url', url: 'https://example.com/existing' },
        device: 'mobile',
        'x-agent-status': 'ready',
      },
    ],
    nodes: {
      'existing-real': { x: 40, y: 80 },
    },
    sessionId,
  });

  // 重复 boardId 应报错拒绝
  await assert.rejects(
    () => callTool('miyoo_plan_boards', {
      parent: 'scene-shop',
      boards: [{ boardId: 'dup-a' }, { boardId: 'dup-a' }],
    }),
    /重复/,
  );

  // 批量规划：包含 1 个已有真实板（应受保护）+ 3 个新空画板
  const planned = await callTool('miyoo_plan_boards', {
    parent: 'scene-shop',
    mode: 'sequential',
    boards: [
      { boardId: 'existing-real', title: '试图覆盖', x: 999, y: 999 },
      { boardId: 'plan-home', title: '首页', device: 'mobile', theme: 'light' },
      { boardId: 'plan-list', title: '列表页', device: 'mobile' },
      { boardId: 'plan-detail', title: '详情页', device: 'mobile' },
    ],
  });

  assert.equal(planned.mode, 'sequential');
  assert.equal(planned.boards.length, 4);
  assert.match(planned.nextStepHint, /plan-home/);
  assert.match(planned.nextStepHint, /miyoo_upsert_board/);

  // 1) 已有真实画板保护：source、x-agent-status 与坐标原封不动，并产出 warning
  const existing = planned.boards.find(b => b.id === 'existing-real');
  assert.deepEqual(existing.source, { kind: 'url', url: 'https://example.com/existing' });
  assert.equal(existing['x-agent-status'], 'ready');
  assert.deepEqual(planned.positions['existing-real'], { x: 40, y: 80 });
  assert.ok(planned.warnings.some(w => w.code === 'EXISTING_BOARD_PROTECTED'));
  assert.ok(planned.warnings.some(w => w.code === 'POSITION_IGNORED'));

  // 2) 新建 3 块空画板均为 placeholder + building，且依次整齐排开互不重叠
  for (const id of ['plan-home', 'plan-list', 'plan-detail']) {
    const board = planned.boards.find(b => b.id === id);
    assert.deepEqual(board.source, { kind: 'placeholder' });
    assert.equal(board['x-agent-status'], 'building');
    assert.equal(board.parent, 'scene-shop');
  }
  const p0 = planned.positions['existing-real'];
  const p1 = planned.positions['plan-home'];
  const p2 = planned.positions['plan-list'];
  const p3 = planned.positions['plan-detail'];
  assert.ok(p1.x > p0.x, `plan-home (${p1.x}) should be right of existing-real (${p0.x})`);
  assert.ok(p2.x > p1.x, `plan-list (${p2.x}) should be right of plan-home (${p1.x})`);
  assert.ok(p3.x > p2.x, `plan-detail (${p3.x}) should be right of plan-list (${p2.x})`);

  // 3) 确认已记入 layout-write-journal 且自动绑定会话分组
  const projectId = projectIdFor(proj);
  const profileDir = profileDirFor(projectId, miyooHome);
  const journalRaw = JSON.parse(await readFile(path.join(profileDir, 'layout-write-journal.json'), 'utf8'));
  assert.ok(Array.isArray(journalRaw.entries) && journalRaw.entries.length >= 1);
  const bindings = await readAgentSessions({ projectDir: proj, profileDir, projectId });
  assert.equal(getGroupSessionId(bindings, 'scene-shop'), sessionId);
});

test('[MCP] miyoo_plan_boards(sequential)：仅点亮首板、单板完工自动接力下一块与删板清理队列（#224）', async t => {
  const { app, callTool } = await setupProject(t, {
    groups: [{ id: 'scene-flow', title: '结账流', kind: 'flow', nav: true }],
  });

  // 1) sequential 摆好 3 块空板 -> 仅第 1 块点亮 generating + buildingLease
  await callTool('miyoo_plan_boards', {
    parent: 'scene-flow',
    mode: 'sequential',
    boards: [
      { boardId: 'step-1', title: '第一步' },
      { boardId: 'step-2', title: '第二步' },
      { boardId: 'step-3', title: '第三步' },
    ],
  });

  let agents = await waitFor(async () => {
    const list = await fetchPresence(app);
    return list.length === 1 && list[0].targets?.length === 1 ? list : null;
  });
  assert.equal(agents[0].boardId, 'step-1');
  assert.equal(agents[0].action, 'generating');
  assert.equal(agents[0].targets.length, 1);
  assert.equal(agents[0].targets[0].boardId, 'step-1');
  assert.equal(agents[0].targets[0].buildingLease, true);

  // 2) 中途删掉计划中的 step-2 -> 同步从 plannedQueue 移除
  await callTool('miyoo_remove', { id: 'step-2', targetType: 'board' });

  // 3) step-1 完工点亮 -> step-1 转 done(2.5s)，同时光标跳过已删的 step-2 自动接力点亮 step-3！
  await callTool('miyoo_upsert_board', {
    boardId: 'step-1',
    source: { kind: 'url', url: 'https://example.com/step-1' },
    'x-agent-status': 'ready',
  });
  agents = await waitFor(async () => {
    const list = await fetchPresence(app);
    const t1 = list[0]?.targets?.find(x => x.boardId === 'step-1');
    const t3 = list[0]?.targets?.find(x => x.boardId === 'step-3');
    return t1?.action === 'done' && t3?.action === 'generating' ? list : null;
  });
  assert.equal(agents[0].boardId, 'step-3');
  assert.equal(agents[0].action, 'generating');
  assert.equal(agents[0].targets.find(x => x.boardId === 'step-1').action, 'done');
  assert.equal(agents[0].targets.find(x => x.boardId === 'step-3').buildingLease, true);
  assert.equal(agents[0].targets.find(x => x.boardId === 'step-2'), undefined);

  // 4) step-3 完工点亮 -> 全部完工，step-3 转 done，无新 generating 目标
  await callTool('miyoo_upsert_board', {
    boardId: 'step-3',
    source: { kind: 'url', url: 'https://example.com/step-3' },
  });
  agents = await waitFor(async () => {
    const list = await fetchPresence(app);
    const t3 = list[0]?.targets?.find(x => x.boardId === 'step-3');
    return t3?.action === 'done' ? list : null;
  });
  assert.equal(agents[0].targets.filter(x => x.action === 'generating').length, 0);
  assert.equal(agents[0].targets.find(x => x.boardId === 'step-3').action, 'done');
});

test('[MCP] miyoo_upsert_board：无 plannedQueue 时按同父场景剩余 building 占位板兜底接力（#224）', async t => {
  const { app, callTool } = await setupProject(t, {
    groups: [{ id: 'scene-fallback', title: '兜底场景', kind: 'free', nav: true }],
    scenes: [
      { id: 'fb-1', parent: 'scene-fallback', title: '兜底1', source: { kind: 'placeholder' }, 'x-agent-status': 'building' },
      { id: 'fb-2', parent: 'scene-fallback', title: '兜底2', source: { kind: 'placeholder' }, 'x-agent-status': 'building' },
    ],
    nodes: { 'fb-1': { x: 0, y: 0 }, 'fb-2': { x: 560, y: 0 } },
  });

  await callTool('miyoo_upsert_board', {
    boardId: 'fb-1',
    source: { kind: 'url', url: 'https://example.com/fb-1' },
    'x-agent-status': 'ready',
  });
  const agents = await waitFor(async () => {
    const list = await fetchPresence(app);
    const t1 = list[0]?.targets?.find(x => x.boardId === 'fb-1');
    const t2 = list[0]?.targets?.find(x => x.boardId === 'fb-2');
    return t1?.action === 'done' && t2?.action === 'generating' ? list : null;
  });
  assert.equal(agents[0].boardId, 'fb-2');
  assert.equal(agents[0].action, 'generating');
  assert.equal(agents[0].targets.find(x => x.boardId === 'fb-2').buildingLease, true);
});

test('[MCP] miyoo_plan_boards(parallel)：一次性点亮全部计划画板目标（#224）', async t => {
  const { app, callTool } = await setupProject(t, {
    groups: [{ id: 'scene-par', title: '并行场景', kind: 'free', nav: true }],
  });

  const res = await callTool('miyoo_plan_boards', {
    parent: 'scene-par',
    mode: 'parallel',
    boards: [
      { boardId: 'par-a', title: '页面 A' },
      { boardId: 'par-b', title: '页面 B' },
      { boardId: 'par-c', title: '页面 C' },
    ],
  });
  assert.equal(res.mode, 'parallel');
  assert.match(res.nextStepHint, /并行/);

  let agents = await waitFor(async () => {
    const list = await fetchPresence(app);
    return list.length === 1 && list[0].targets?.length === 3 ? list : null;
  });
  assert.deepEqual(agents[0].targets.map(x => x.boardId), ['par-a', 'par-b', 'par-c']);
  assert.ok(agents[0].targets.every(x => x.action === 'generating' && x.buildingLease === true));

  // par-a 完工后转 done，par-b 与 par-c 继续保持 generating
  await callTool('miyoo_upsert_board', {
    boardId: 'par-a',
    source: { kind: 'url', url: 'https://example.com/a' },
    'x-agent-status': 'ready',
  });
  agents = await waitFor(async () => {
    const list = await fetchPresence(app);
    return list[0]?.targets?.find(x => x.boardId === 'par-a')?.action === 'done' ? list : null;
  });
  assert.equal(agents[0].targets.find(x => x.boardId === 'par-a').action, 'done');
  assert.equal(agents[0].targets.find(x => x.boardId === 'par-b').action, 'generating');
  assert.equal(agents[0].targets.find(x => x.boardId === 'par-c').action, 'generating');
});

test('[MCP] miyoo_get_state.workflowHint（含空场景识别）与 SERVER_INSTRUCTIONS / guide.md 一致性（#224）', async t => {
  const { initRes, callTool } = await setupProject(t, {
    groups: [
      { id: 'scene-empty-1', title: '空场景一', kind: 'free', nav: true },
      { id: 'scene-empty-2', title: '空场景二', kind: 'free', nav: true },
    ],
  });

  // 1) initialize.instructions 与 miyoo_guide 均包含串行与并行两种标准节奏
  const instructions = initRes.result.instructions;
  assert.match(instructions, /miyoo_plan_boards/);
  assert.match(instructions, /sequential/);
  assert.match(instructions, /parallel/);
  assert.match(instructions, /x-agent-status.*building/);

  const guide = await callTool('miyoo_guide', {});
  assert.match(guide, /miyoo_plan_boards/);
  assert.match(guide, /mode: "sequential"/);
  assert.match(guide, /mode: "parallel"/);

  // 2) 存在 0 画板空场景时，workflowHint 点名列出空场景 ID
  const stateEmpty = await callTool('miyoo_get_state', {});
  assert.equal(typeof stateEmpty.workflowHint, 'string');
  assert.match(stateEmpty.workflowHint, /miyoo_plan_boards/);
  assert.match(stateEmpty.workflowHint, /scene-empty-1/);
  assert.match(stateEmpty.workflowHint, /scene-empty-2/);

  // 3) 填满所有空场景后，workflowHint 不再点名空场景，且 theme / add prompt 协议对齐（P2）
  await callTool('miyoo_plan_boards', {
    parent: 'scene-empty-1',
    boards: [{ boardId: 'b-e1', title: '页1', theme: 'light' }],
  });
  await callTool('miyoo_plan_boards', {
    parent: 'scene-empty-2',
    boards: [{ boardId: 'b-e2', title: '页2' }],
  });
  await callTool('miyoo_upsert_board', { boardId: 'b-e2', theme: 'dark' });
  const stateFilled = await callTool('miyoo_get_state', {});
  assert.equal(typeof stateFilled.workflowHint, 'string');
  assert.match(stateFilled.workflowHint, /miyoo_plan_boards/);
  assert.doesNotMatch(stateFilled.workflowHint, /scene-empty-1/);
  assert.doesNotMatch(stateFilled.workflowHint, /scene-empty-2/);
  assert.equal(stateFilled.boards.find(b => b.id === 'b-e1')?.theme, 'light');
  assert.equal(stateFilled.boards.find(b => b.id === 'b-e2')?.theme, 'dark');
});

test('[MCP] P1-1：miyoo_remove 删当前活跃板接力下一块，且无注册会话支持 agentId 清理防僵尸光标（#224）', async t => {
  const { app, proj, miyooHome, callTool } = await setupProject(t, {
    groups: [{ id: 'scene-del', title: '删除接力场景', kind: 'free', nav: true }],
  });

  // 1) 注册会话：删当前活跃板 del-1 -> 移除 del-1 并同次接力点亮 del-2
  await callTool('miyoo_plan_boards', {
    parent: 'scene-del',
    mode: 'sequential',
    boards: [
      { boardId: 'del-1', title: '一' },
      { boardId: 'del-2', title: '二' },
    ],
  });
  await waitFor(async () => {
    const list = await fetchPresence(app);
    return list[0]?.boardId === 'del-1' ? list : null;
  });

  await callTool('miyoo_remove', { id: 'del-1', targetType: 'board' });
  const agents = await waitFor(async () => {
    const list = await fetchPresence(app);
    const hasDel1 = list[0]?.targets?.some(x => x.boardId === 'del-1');
    const del2 = list[0]?.targets?.find(x => x.boardId === 'del-2');
    return !hasDel1 && del2?.action === 'generating' ? list : null;
  });
  assert.equal(agents[0].boardId, 'del-2');
  assert.equal(agents[0].action, 'generating');
  assert.equal(agents[0].targets.find(x => x.boardId === 'del-2').buildingLease, true);

  // 2) 无 registeredAgentId 会话：传显式 agentId 删除活跃板 -> 立即清理不留僵尸光标
  const input2 = new PassThrough();
  const output2 = new PassThrough();
  const unregSession = serve({
    input: input2,
    output: output2,
    project: proj,
    server: app.origin,
    miyooHomeDir: miyooHome,
    autoRegister: false,
  });
  t.after(() => { input2.end(); unregSession.close?.(); });
  await sendRpc(input2, output2, {
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', clientInfo: { name: 'Claude Code' }, capabilities: {} },
  });
  await sendRpc(input2, output2, {
    id: 2,
    method: 'tools/call',
    params: {
      name: 'miyoo_plan_boards',
      arguments: {
        parent: 'scene-del',
        mode: 'sequential',
        boards: [{ boardId: 'unreg-b1', title: '未注册板' }],
        agentId: 'unreg-agent-224',
        agentName: 'Guest',
      },
    },
  });
  await waitFor(async () => {
    const list = await fetchPresence(app);
    return list.some(a => a.agentId === 'unreg-agent-224' && a.boardId === 'unreg-b1') ? list : null;
  });
  await sendRpc(input2, output2, {
    id: 3,
    method: 'tools/call',
    params: {
      name: 'miyoo_remove',
      arguments: { id: 'unreg-b1', targetType: 'board', agentId: 'unreg-agent-224', agentName: 'Guest' },
    },
  });
  const afterUnregRemove = await waitFor(async () => {
    const list = await fetchPresence(app);
    return list.every(a => a.agentId !== 'unreg-agent-224') ? list : null;
  });
  assert.ok(afterUnregRemove.every(a => a.agentId !== 'unreg-agent-224'));
});

test('[MCP] P1-2：串行队列耗尽不穿透误抢他板，parallel 清旧队列且完工不触发自动接力（#224）', async t => {
  const { app, callTool } = await setupProject(t, {
    groups: [{ id: 'scene-iso', title: '隔离场景', kind: 'free', nav: true }],
    scenes: [
      { id: 'other-session-b', parent: 'scene-iso', title: '他会话空板', source: { kind: 'placeholder' }, 'x-agent-status': 'building' },
    ],
    nodes: { 'other-session-b': { x: 0, y: 0 } },
  });

  // 1) 串行队列仅规划 seq-only，完工耗尽后严禁穿透抢占 other-session-b
  await callTool('miyoo_plan_boards', {
    parent: 'scene-iso',
    mode: 'sequential',
    boards: [{ boardId: 'seq-only', title: '单板队列' }],
  });
  await waitFor(async () => {
    const list = await fetchPresence(app);
    return list[0]?.boardId === 'seq-only' ? list : null;
  });
  await callTool('miyoo_upsert_board', {
    boardId: 'seq-only',
    source: { kind: 'url', url: 'https://example.com/seq-only' },
    'x-agent-status': 'ready',
  });
  const afterSeq = await waitFor(async () => {
    const list = await fetchPresence(app);
    return list[0]?.targets?.find(x => x.boardId === 'seq-only')?.action === 'done' ? list : null;
  });
  assert.equal(afterSeq[0].targets.find(x => x.boardId === 'other-session-b'), undefined);
  assert.equal(afterSeq[0].targets.filter(x => x.action === 'generating').length, 0);

  // 2) 先串行再切 parallel：应清空旧串行队列，且 parallel 板完工后绝不接力旧板或他板
  await callTool('miyoo_plan_boards', {
    parent: 'scene-iso',
    mode: 'sequential',
    boards: [
      { boardId: 'old-seq-1', title: '旧1' },
      { boardId: 'old-seq-2', title: '旧2' },
    ],
  });
  await callTool('miyoo_plan_boards', {
    parent: 'scene-iso',
    mode: 'parallel',
    boards: [{ boardId: 'par-only', title: '并行单板' }],
  });
  await waitFor(async () => {
    const list = await fetchPresence(app);
    return list[0]?.targets?.some(x => x.boardId === 'par-only' && x.action === 'generating') ? list : null;
  });
  await callTool('miyoo_upsert_board', {
    boardId: 'par-only',
    source: { kind: 'url', url: 'https://example.com/par-only' },
    'x-agent-status': 'ready',
  });
  const afterPar = await waitFor(async () => {
    const list = await fetchPresence(app);
    return list[0]?.targets?.find(x => x.boardId === 'par-only')?.action === 'done' ? list : null;
  });
  assert.equal(afterPar[0].targets.find(x => x.boardId === 'old-seq-2'), undefined);
  assert.equal(afterPar[0].targets.find(x => x.boardId === 'other-session-b'), undefined);
});

test('[MCP] P1-3：经软链与子目录等价路径调用共享 queueState，串行接力不分裂（#224）', async t => {
  const { proj, app, callTool } = await setupProject(t, {
    groups: [{ id: 'scene-eq', title: '等价路径场景', kind: 'free', nav: true }],
  });
  const subDir = path.join(proj, 'apps', 'web');
  await mkdir(subDir, { recursive: true });
  const linkDir = path.join(path.dirname(proj), 'proj-symlink-224');
  await symlink(proj, linkDir);

  // 经原路径规划，经软链完工第 1 板，经子目录核对第 2 板已自动接力
  await callTool('miyoo_plan_boards', {
    project: proj,
    parent: 'scene-eq',
    mode: 'sequential',
    boards: [
      { boardId: 'eq-1', title: '等价1' },
      { boardId: 'eq-2', title: '等价2' },
    ],
  });
  await waitFor(async () => {
    const list = await fetchPresence(app);
    return list[0]?.boardId === 'eq-1' ? list : null;
  });

  await callTool('miyoo_upsert_board', {
    project: linkDir,
    boardId: 'eq-1',
    source: { kind: 'url', url: 'https://example.com/eq-1' },
    'x-agent-status': 'ready',
  });
  const agents = await waitFor(async () => {
    const list = await fetchPresence(app);
    const t1 = list[0]?.targets?.find(x => x.boardId === 'eq-1');
    const t2 = list[0]?.targets?.find(x => x.boardId === 'eq-2');
    return t1?.action === 'done' && t2?.action === 'generating' ? list : null;
  });
  assert.equal(agents[0].boardId, 'eq-2');
  assert.equal(agents[0].action, 'generating');

  const stateFromSub = await callTool('miyoo_get_state', { project: subDir });
  assert.equal(stateFromSub.boards.find(b => b.id === 'eq-1')?.['x-agent-status'], 'ready');
});

test('[MCP] P1-4：已有 placeholder 空板变更 parent 正常归组落位、支持同批 after 并触发分组自动绑定（#224）', async t => {
  const sessionId = 'orca_session_id:99998888-7777-4666-8555-444433332222';
  const { proj, miyooHome, callTool } = await setupProject(t, {
    groups: [],
    scenes: [
      { id: 'orphan-ph', title: '未归组占位', source: { kind: 'placeholder' }, 'x-agent-status': 'building' },
    ],
    nodes: {
      'orphan-ph': { x: 10, y: 10 },
    },
    sessionId,
  });

  const planned = await callTool('miyoo_plan_boards', {
    parent: 'scene-moved',
    parentTitle: '新归属场景',
    mode: 'sequential',
    boards: [
      { boardId: 'orphan-ph', title: '归组后占位' },
      { boardId: 'after-ph', title: '紧跟其后', after: 'orphan-ph' },
    ],
  });

  const moved = planned.boards.find(b => b.id === 'orphan-ph');
  const next = planned.boards.find(b => b.id === 'after-ph');
  assert.equal(moved.parent, 'scene-moved');
  assert.equal(next.parent, 'scene-moved');
  assert.ok(planned.positions['after-ph'].x > planned.positions['orphan-ph'].x);

  const projectId = projectIdFor(proj);
  const profileDir = profileDirFor(projectId, miyooHome);
  const bindings = await readAgentSessions({ projectDir: proj, profileDir, projectId });
  assert.equal(getGroupSessionId(bindings, 'scene-moved'), sessionId);
});
