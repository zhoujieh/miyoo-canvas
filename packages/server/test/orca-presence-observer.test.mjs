import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { createAgentRegistry, expectedOrcaAgentId } from '../src/domains/agents-host/agents.mjs';
import { createProjectAgentSessionsBridge } from '../src/domains/agents-host/agent-sessions-api.mjs';
import { matchProjectOrcaSessions } from '../src/domains/agents-host/orca-workspace.mjs';
import {
  inferOrcaSessionTargets,
  reconcileOrphanBuildingBoards,
  syncInferredOrcaPresence,
} from '../src/domains/agents-host/orca-presence-observer.mjs';
import {
  BUILDING_LEASE_MAX_AGE_MS,
  BUILDING_LEASE_TTL_MS,
  DONE_LINGER_TTL_MS,
  createPresenceHub,
} from '../src/domains/collab/presence.mjs';
import { findNearestCanvasProjectRoot, resolveProjectLocation } from '../src/domains/kernel/project-location.mjs';
import { buildCanvasApiResponse } from '../src/domains/security-public/public-review-guard.mjs';

const execFileAsync = promisify(execFile);

test('[业务] orca-presence-observer：零 MCP 活跃会话精准匹配已有画板与 0 画板空场景，泛词不乱猜（#201）', () => {
  const canvas = {
    schema: SCHEMA_VERSION,
    groups: [
      { id: 'scene-share', title: '分享相册引导', kind: 'flow', nav: true },
      { id: 'scene-large-screen', title: '大屏适配', kind: 'free', nav: true },
      { id: 'sec-inner', title: '内部子区', kind: 'section', parent: 'scene-share' },
    ],
    scenes: [
      { id: 'share-guide', title: '分享引导页', parent: 'scene-share', source: { kind: 'placeholder' } },
      { id: 'checkout-confirm', title: '结算确认', source: { kind: 'placeholder' } },
    ],
  };

  // 1) 同时命中已有画板 + 0 画板空场景标题
  const multiTargets = inferOrcaSessionTargets({
    session: {
      sessionId: 'orca_session_id:11111111-2222-4333-8444-555566667777',
      title: '优化分享引导页并准备大屏适配',
      state: 'working',
    },
    canvas,
  });
  assert.deepEqual(
    multiTargets.map(t => ({ boardId: t.boardId, sceneId: t.sceneId, action: t.action })),
    [
      { boardId: 'share-guide', sceneId: 'scene-share', action: 'editing' },
      { boardId: undefined, sceneId: 'scene-large-screen', action: 'thinking' },
    ],
  );

  // 2) 绑定了 0 画板空分组且 working → 产出 scene:<groupId>
  const boundTargets = inferOrcaSessionTargets({
    session: {
      sessionId: 'orca_session_id:11111111-2222-4333-8444-555566667778',
      title: '排查样式问题',
      state: 'working',
    },
    canvas,
    boundGroupIds: ['scene-large-screen'],
  });
  assert.deepEqual(
    boundTargets.map(t => ({ sceneId: t.sceneId, action: t.action })),
    [{ sceneId: 'scene-large-screen', action: 'thinking' }],
  );

  // 3) 仅含泛词且未绑定分组 → 不乱猜
  const genericTargets = inferOrcaSessionTargets({
    session: {
      sessionId: 'orca_session_id:11111111-2222-4333-8444-555566667779',
      title: '修复页面样式与功能测试',
      lastAssistantMessage: '正在优化通用组件代码',
      state: 'working',
    },
    canvas,
  });
  assert.deepEqual(genericTargets, []);
});

test('[业务] orca-presence-observer：显式 MCP 优先接管并屏蔽同会话零 MCP 推导，多会话并发独立着色（#201）', t => {
  const hub = createPresenceHub();
  const registry = createAgentRegistry();
  t.after(() => { hub.close(); registry.close(); });

  const canvas = {
    schema: SCHEMA_VERSION,
    groups: [
      { id: 'scene-large-screen', title: '大屏适配', kind: 'free', nav: true },
      { id: 'scene-share', title: '分享相册引导', kind: 'flow', nav: true },
    ],
    scenes: [
      { id: 'share-guide', title: '分享引导页', parent: 'scene-share', source: { kind: 'placeholder' } },
    ],
  };

  const sidA = 'orca_session_id:aaaa1111-2222-4333-8444-555566667701';
  const sidB = 'orca_session_id:bbbb1111-2222-4333-8444-555566667702';
  const aidA = expectedOrcaAgentId(sidA);
  const aidB = expectedOrcaAgentId(sidB);

  const sessions = [
    { sessionId: sidA, title: '做大屏适配', provider: 'claude', state: 'working', relativePath: 'wsxc_album' },
    { sessionId: sidB, title: '改分享引导页', provider: 'codex', state: 'working', relativePath: '.' },
  ];

  const first = syncInferredOrcaPresence({ projectSessions: sessions, presenceHub: hub, agentRegistry: registry, canvas });
  assert.equal(first.updated, 2);
  const snap1 = hub.snapshot().agents;
  assert.equal(snap1.length, 2);
  const entryA = snap1.find(a => a.agentId === aidA);
  const entryB = snap1.find(a => a.agentId === aidB);
  assert.equal(entryA.source, 'orca-inferred');
  assert.equal(entryA.sceneId, 'scene-large-screen');
  assert.equal(entryB.boardId, 'share-guide');
  assert.match(entryA.color, /^#[0-9a-f]{6}$/i);
  assert.match(entryB.color, /^#[0-9a-f]{6}$/i);

  // 会话 A 主动显式 MCP 上报后，接管并替换掉 inferred；后续轮询不得覆盖回 inferred
  hub.upsert({
    agentId: aidA,
    name: 'Claude',
    boardId: 'share-guide',
    sceneId: 'scene-share',
    action: 'generating',
    ttlMs: BUILDING_LEASE_TTL_MS,
  });
  const second = syncInferredOrcaPresence({ projectSessions: sessions, presenceHub: hub, agentRegistry: registry, canvas });
  assert.equal(second.updated, 1);
  const afterA = hub.get(aidA);
  assert.equal(afterA.boardId, 'share-guide');
  assert.equal(afterA.action, 'generating');
  assert.notEqual(afterA.source, 'orca-inferred');
});

test('[业务] presence：多 building 占位板并存局部结算、双通道自动保活与 20 分钟硬上限（#201）', t => {
  const hub = createPresenceHub();
  t.after(() => hub.close());

  const aid = 'mcp-builder-1';
  hub.upsert({
    agentId: aid,
    name: 'Claude',
    action: 'generating',
    ttlMs: BUILDING_LEASE_TTL_MS,
    mergeTargets: true,
    targets: [{ boardId: 'b1', sceneId: 'scene-large', action: 'generating', buildingLease: true, ttlMs: BUILDING_LEASE_TTL_MS }],
  });
  hub.upsert({
    agentId: aid,
    name: 'Claude',
    action: 'generating',
    ttlMs: BUILDING_LEASE_TTL_MS,
    mergeTargets: true,
    targets: [{ boardId: 'b2', sceneId: 'scene-large', action: 'generating', buildingLease: true, ttlMs: BUILDING_LEASE_TTL_MS }],
  });

  const both = hub.get(aid);
  assert.equal(both.targets.length, 2);
  assert.ok(both.targets.every(x => x.buildingLease === true));

  // b1 完工转 done（2.5s），不得误伤仍在施工的 b2
  hub.upsert({
    agentId: aid,
    name: 'Claude',
    action: 'done',
    ttlMs: DONE_LINGER_TTL_MS,
    mergeTargets: true,
    targets: [{ boardId: 'b1', sceneId: 'scene-large', action: 'done', ttlMs: DONE_LINGER_TTL_MS }],
  });
  const partial = hub.get(aid);
  assert.equal(partial.action, 'generating');
  assert.equal(partial.boardId, 'b2');
  const t1 = partial.targets.find(x => x.boardId === 'b1');
  const t2 = partial.targets.find(x => x.boardId === 'b2');
  assert.equal(t1.action, 'done');
  assert.equal(t2.action, 'generating');
  assert.ok(t2.expiresAt - t1.expiresAt > 10_000);

  // 通道 A 续期：20 分钟内续期成功，超过 20 分钟硬上限拒绝续期
  const now = Date.now();
  const renewed = hub.touchBuildingLeases(aid, { ttlMs: BUILDING_LEASE_TTL_MS, maxLeaseAgeMs: BUILDING_LEASE_MAX_AGE_MS, now: now + 30_000 });
  assert.equal(renewed, true);
  assert.ok(hub.get(aid).targets.find(x => x.boardId === 'b2').expiresAt >= now + BUILDING_LEASE_TTL_MS + 30_000 - 50);

  const expiredCeiling = hub.touchBuildingLeases(aid, {
    ttlMs: BUILDING_LEASE_TTL_MS,
    maxLeaseAgeMs: BUILDING_LEASE_MAX_AGE_MS,
    now: now + BUILDING_LEASE_MAX_AGE_MS + 1000,
  });
  assert.equal(expiredCeiling, false);
});

test('[业务] agent-sessions：settleFinishedOrcaPresence 覆盖 completed/error/stopped、首次轮询终态与会话销毁（#201）', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-201-settle-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  await mkdir(path.join(temp, 'canvas'), { recursive: true });
  await writeFile(path.join(temp, 'canvas', 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    groups: [{ id: 'scene-a', title: '大屏适配', kind: 'free', nav: true }],
    scenes: [{ id: 'b-1', title: '大屏页', parent: 'scene-a', source: { kind: 'placeholder' } }],
  }));

  const hub = createPresenceHub();
  const registry = createAgentRegistry();
  t.after(() => { hub.close(); registry.close(); });

  const sidCompleted = 'orca_session_id:11111111-1111-4111-8111-111111111111';
  const sidError = 'orca_session_id:22222222-2222-4222-8222-222222222222';
  const sidStopped = 'orca_session_id:33333333-3333-4333-8333-333333333333';
  const sidRemoved = 'orca_session_id:44444444-4444-4444-8444-444444444444';
  const sidWorking = 'orca_session_id:55555555-5555-4555-8555-555555555555';

  let mockAgents = [
    { id: sidCompleted, state: 'completed', title: '已完成任务', agent: 'claude' },
    { id: sidError, state: 'error', title: '报错任务', agent: 'claude' },
    { id: sidStopped, state: 'stopped', title: '手动停止', agent: 'codex' },
    { id: sidWorking, state: 'working', title: '持续编码', agent: 'claude' },
  ];

  const hostAdapter = {
    listSessions: async () => ({ ok: true, agents: mockAgents }),
    listProjectSessions: async () => ({ ok: true, sessions: [] }),
  };

  const bridge = createProjectAgentSessionsBridge({
    projectDir: temp,
    profileDir: null,
    projectId: 'proj-201',
    agentRegistry: registry,
    hostAdapter,
    presenceHub: hub,
    orphanReconcileDelayMs: 0,
  });
  t.after(() => bridge.close());

  for (const sid of [sidCompleted, sidError, sidStopped, sidRemoved, sidWorking]) {
    const aid = expectedOrcaAgentId(sid);
    registry.register({ agentId: aid, name: 'Agent', sessionId: sid });
    hub.upsert({ agentId: aid, name: 'Agent', boardId: 'b-1', action: 'generating', buildingLease: true, ttlMs: 10_000 });
  }

  // 首次轮询（prevMeta 为空）即可直接识别 completed / error / stopped / 已销毁会话
  await bridge.refreshFromOrca({ force: true });

  const completedAgent = hub.get(expectedOrcaAgentId(sidCompleted));
  assert.equal(completedAgent?.action, 'done');
  assert.ok(completedAgent.ttlMs <= DONE_LINGER_TTL_MS);
  assert.equal(hub.get(expectedOrcaAgentId(sidError)), null);
  assert.equal(hub.get(expectedOrcaAgentId(sidStopped)), null);
  assert.equal(hub.get(expectedOrcaAgentId(sidRemoved)), null);

  // working 会话被通道 B 续期，且即使 MCP 断开（handleAgentRemoved）也不立即清场
  const workingAid = expectedOrcaAgentId(sidWorking);
  assert.equal(hub.get(workingAid)?.action, 'generating');
  assert.ok(hub.get(workingAid).ttlMs >= 14_000);
  assert.equal(bridge.handleAgentRemoved(workingAid), false);
  assert.ok(hub.get(workingAid));
});

test('[持久化] orca-presence-observer：落盘孤儿 x-agent-status=building 自动清洗并同步 layoutGuard 防误报（#201）', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-201-orphan-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const descDir = path.join(temp, 'canvas');
  await mkdir(descDir, { recursive: true });
  const canvasFile = path.join(descDir, 'canvas.json');
  await writeFile(canvasFile, JSON.stringify({
    schema: SCHEMA_VERSION,
    scenes: [
      { id: 'orphan-with-url', title: '忘改ready', 'x-agent-status': 'building', source: { kind: 'url', service: 'web', path: '/done' } },
      { id: 'active-with-url', title: '仍在施工', 'x-agent-status': 'building', source: { kind: 'url', service: 'web', path: '/wip' } },
      { id: 'empty-placeholder', title: '中断空壳', 'x-agent-status': 'building', source: { kind: 'placeholder' } },
    ],
  }, null, 2));

  const hub = createPresenceHub();
  t.after(() => hub.close());
  hub.upsert({ agentId: 'active-agent', name: 'Claude', boardId: 'active-with-url', action: 'generating', ttlMs: 30_000 });

  const recordedPatches = [];
  const layoutGuard = {
    recordKnownPatch(name, etag, data) {
      recordedPatches.push({ name, etag, scenesCount: data?.scenes?.length });
    },
  };

  const res = await reconcileOrphanBuildingBoards({ descDir, presenceHub: hub, layoutGuard });
  assert.deepEqual(res.cleanedBoardIds, ['orphan-with-url']);
  assert.equal(recordedPatches.length, 1);
  assert.equal(recordedPatches[0].name, 'canvas');

  const updated = JSON.parse(await readFile(canvasFile, 'utf8'));
  assert.equal(updated.scenes.find(s => s.id === 'orphan-with-url')['x-agent-status'], undefined);
  assert.equal(updated.scenes.find(s => s.id === 'active-with-url')['x-agent-status'], 'building');
  assert.equal(updated.scenes.find(s => s.id === 'empty-placeholder')['x-agent-status'], 'building');
});

test('[隔离] orca-workspace：子目录观测优先提取 cwd 并拦截嵌套独立 canvas.json 子项目（#201）', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-201-subdir-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const rootDir = await realpath(temp);
  const subModuleDir = path.join(rootDir, 'wsxc_album');
  const nestedProjectDir = path.join(rootDir, 'apps', 'admin');
  const nestedDeepDir = path.join(nestedProjectDir, 'src');
  await mkdir(path.join(rootDir, 'canvas'), { recursive: true });
  await mkdir(subModuleDir, { recursive: true });
  await mkdir(path.join(nestedProjectDir, 'canvas'), { recursive: true });
  await mkdir(nestedDeepDir, { recursive: true });
  await writeFile(path.join(rootDir, 'canvas', 'canvas.json'), JSON.stringify({ schema: SCHEMA_VERSION, scenes: [] }));
  await writeFile(path.join(nestedProjectDir, 'canvas', 'canvas.json'), JSON.stringify({ schema: SCHEMA_VERSION, scenes: [] }));

  const sidSub = 'orca_session_id:aaaa1111-1111-4111-8111-111111111101';
  const sidNested = 'orca_session_id:bbbb2222-2222-4222-8222-222222222202';
  const sidNestedDeep = 'orca_session_id:cccc3333-3333-4333-8333-333333333303';

  const matched = await matchProjectOrcaSessions({
    projectDir: rootDir,
    worktrees: [{ id: 'repo::' + rootDir, path: rootDir }],
    agents: [
      { id: sidSub, worktreeId: 'repo::' + rootDir, cwd: subModuleDir, state: 'working', title: '子模块开发' },
      { id: sidNested, worktreeId: 'repo::' + rootDir, cwd: nestedProjectDir, state: 'working', title: '独立子项目' },
      { id: sidNestedDeep, worktreeId: 'repo::' + rootDir, cwd: nestedDeepDir, state: 'working', title: '独立子项目深层目录' },
    ],
    includeSubdirs: true,
  });

  assert.equal(matched.length, 1);
  assert.equal(matched[0].sessionId, sidSub);
  assert.equal(matched[0].relativePath, 'wsxc_album');
});

test('[隔离] project-location：findNearestCanvasProjectRoot 优先最近画布祖先且止步于家目录（#201）', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-201-root-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const fakeHome = await realpath(temp);
  const parentProj = path.join(fakeHome, 'shop265');
  const subRepo = path.join(parentProj, 'wsxc_album');
  const unrelatedProj = path.join(fakeHome, 'other-app');

  await mkdir(path.join(fakeHome, 'canvas'), { recursive: true });
  await writeFile(path.join(fakeHome, 'canvas', 'canvas.json'), JSON.stringify({ schema: SCHEMA_VERSION, scenes: [] }));
  await mkdir(path.join(parentProj, 'canvas'), { recursive: true });
  await writeFile(path.join(parentProj, 'canvas', 'canvas.json'), JSON.stringify({ schema: SCHEMA_VERSION, scenes: [] }));
  await mkdir(subRepo, { recursive: true });
  await mkdir(unrelatedProj, { recursive: true });

  // 在子目录初始化独立 .git，模拟 shop265/wsxc_album
  await execFileAsync('git', ['init', subRepo]);

  // 1) 子目录有独立 .git 时仍优先向上锁定最近的 shop265/canvas/canvas.json
  const nearest = await findNearestCanvasProjectRoot(subRepo, { homeDir: fakeHome });
  assert.equal(nearest, parentProj);
  const loc = await resolveProjectLocation(subRepo, { homeDir: fakeHome });
  assert.equal(loc.root, parentProj);

  // 2) 遇到 fakeHome 硬止点立即停止，不被家目录误放的 ~/canvas/canvas.json 劫持
  const stoppedAtHome = await findNearestCanvasProjectRoot(unrelatedProj, { homeDir: fakeHome });
  assert.equal(stoppedAtHome, null);
});

test('[鉴权] public-review-guard：公网评审响应剥离 x-agent-status 等内部瞬态字段且不篡改原对象（#201）', () => {
  const rawCanvas = {
    schema: SCHEMA_VERSION,
    scenes: [
      { id: 'b1', title: '构建中页面', 'x-agent-status': 'building', 'x-agent-building-by': 'orca-1', source: { kind: 'placeholder' } },
      { id: 'b2', title: '正常页面', source: { kind: 'placeholder' } },
    ],
  };

  const pub = buildCanvasApiResponse({
    data: { canvas: rawCanvas, diagnostics: [] },
    routing: null,
    meta: { slug: 'demo', title: 'Demo' },
    isPublicReview: true,
    session: { role: 'viewer' },
  });
  assert.equal(pub.canvas.scenes[0]['x-agent-status'], undefined);
  assert.equal(pub.canvas.scenes[0]['x-agent-building-by'], undefined);
  assert.equal(rawCanvas.scenes[0]['x-agent-status'], 'building');

  const local = buildCanvasApiResponse({
    data: { canvas: rawCanvas, diagnostics: [] },
    routing: null,
    meta: { slug: 'demo', title: 'Demo' },
    isPublicReview: false,
  });
  assert.equal(local.canvas.scenes[0]['x-agent-status'], 'building');
});
