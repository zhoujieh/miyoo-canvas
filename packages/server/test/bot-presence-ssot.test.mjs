import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { createAgentRegistry, expectedOrcaAgentId } from '../src/domains/agents-host/agents.mjs';
import { createProjectAgentSessionsBridge } from '../src/domains/agents-host/agent-sessions-api.mjs';
import {
  agentAckChanges,
  agentReportChanges,
  loadChangeSheet,
  notifyChanges,
} from '../src/domains/changes/changes.mjs';
import { buildBotAgentId } from '../src/domains/agents-host/host-bots.mjs';
import { ORCA_ADAPTER_CAPABILITIES } from '../src/domains/agents-host/host-wakeup-adapter.mjs';
import { hashDeliveryText, readDeliveryReceipt } from '../src/domains/agents-host/host-wakeup-receipts.mjs';
import { syncInferredOrcaPresence } from '../src/domains/agents-host/orca-presence-observer.mjs';
import {
  ANNOUNCE_WRITE_TTL_MS,
  DONE_LINGER_TTL_MS,
  announceWrite,
  createPresenceHub,
  deriveAggregatedBatchPresence,
} from '../src/domains/collab/presence.mjs';
import { projectIdFor } from '../src/domains/kernel/project-location.mjs';
import { start } from '../src/server.mjs';
import { handleChangeTool } from '../../mcp/src/tools/changes.mjs';

const BOT_UUID = '36ca9738-aaaa-4bbb-8ccc-111122223333';
const BOT_AGENT_ID = buildBotAgentId('orca', BOT_UUID);
const HOME_SID = 'orca_session_id:11111111-aaaa-4bbb-8ccc-000000000001';
const CHILD_SID = 'orca_session_id:22222222-aaaa-4bbb-8ccc-000000000002';
const OTHER_SID = 'orca_session_id:33333333-aaaa-4bbb-8ccc-000000000003';

test('[鉴权] Issue #302: bot:orca:<id> 可携真实 sessionId 注册、多会话不 409 互踢且保留 Bot 真实名；非 Bot/未授权冒充仍 403/409', async t => {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-302-reg-')));
  const oldHome = process.env.MIYOO_HOME;
  const miyooHomeDir = path.join(temp, 'home');
  process.env.MIYOO_HOME = miyooHomeDir;
  const proj = path.join(temp, 'proj');
  await cp(new URL('./fixtures/schema-v0/', import.meta.url), proj, { recursive: true });
  const realProj = await realpath(proj);
  const projectId = projectIdFor(realProj);

  const hostAdapter = {
    name: 'orca',
    async listBots() {
      return {
        ok: true,
        bots: [{ id: BOT_UUID, host: 'orca', name: 'WEGO', status: 'available', targetAddress: 'bot:WEGO' }],
      };
    },
    async listSessions() {
      return { ok: true, agents: [] };
    },
    async listProjectSessions() {
      return { ok: true, sessions: [] };
    },
    async sendToBot() {
      return { ok: true, accepted: true, status: 'accepted', requestId: 'req-bot-1', sessionId: HOME_SID };
    },
  };

  const app = await start({ project: proj, port: 0, miyooHome: miyooHomeDir, hostAdapter });
  t.after(async () => {
    await app.close();
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
    await rm(temp, { recursive: true, force: true });
  });

  const postAgent = (body, token = null) => fetch(`${app.origin}/${app.slug}/api/agents`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: app.origin,
      ...(token ? { 'X-Miyoo-Agent-Token': token } : { 'X-Miyoo-Control-Token': app.controlToken }),
    },
    body: JSON.stringify(body),
  });

  // 1) Home Chat 携带 bot:orca:<id> + 真实 sessionId + 通用客户端名注册 → 200 且保留 WEGO
  const r1 = await postAgent({ agentId: BOT_AGENT_ID, agentType: 'claude-code', name: 'Claude Code', sessionId: HOME_SID, projectId });
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  assert.equal(j1.agent.agentId, BOT_AGENT_ID);
  assert.equal(j1.agent.name, 'WEGO');
  assert.equal(Object.hasOwn(j1.agent, 'sessionId'), false);
  const homeToken = j1.leaseToken;
  assert.ok(homeToken);

  // 2) 同 Bot 子会话带另一真实 sessionId 注册 → 200（不 409 互踢），且不覆盖 WEGO
  const r2 = await postAgent({ agentId: BOT_AGENT_ID, agentType: 'codex', name: 'codex', sessionId: CHILD_SID, projectId });
  assert.equal(r2.status, 200);
  const j2 = await r2.json();
  assert.equal(j2.agent.name, 'WEGO');
  const childToken = j2.leaseToken;
  assert.ok(childToken);
  assert.notEqual(childToken, homeToken);

  // 3) 同一 sessionId 错误租约令牌续期 → 403
  const rBadLease = await postAgent({ agentId: BOT_AGENT_ID, name: 'Claude Code', sessionId: HOME_SID, projectId }, 'wrong-token');
  assert.equal(rBadLease.status, 403);

  // 4) 同一 sessionId 正确租约令牌续期 → 200 且名仍为 WEGO
  const rRenew = await postAgent({ agentId: BOT_AGENT_ID, name: 'Claude Code', sessionId: HOME_SID, projectId }, homeToken);
  assert.equal(rRenew.status, 200);
  assert.equal((await rRenew.json()).agent.name, 'WEGO');

  // 5) 未授权伪造 bot ID → 403
  const rFakeBot = await postAgent({ agentId: buildBotAgentId('orca', 'unknown-fake-bot'), name: 'Fake', sessionId: OTHER_SID, projectId });
  assert.equal(rFakeBot.status, 403);

  // 6) 非 Bot 冒充他人 sessionId → 403；单会话普通 Agent 换会话 → 403（HTTP 身份边界拦截）/ registry 层 409
  const rSpoof = await postAgent({ agentId: 'custom-evil', name: 'Evil', sessionId: OTHER_SID, projectId });
  assert.equal(rSpoof.status, 403);
  const normalId = expectedOrcaAgentId(OTHER_SID);
  const rNormal = await postAgent({ agentId: normalId, name: 'Claude', sessionId: OTHER_SID, projectId });
  assert.equal(rNormal.status, 200);
  const normalToken = (await rNormal.json()).leaseToken;
  const rSwitch = await postAgent({ agentId: normalId, name: 'Claude', sessionId: HOME_SID, projectId }, normalToken);
  assert.equal(rSwitch.status, 403);
  const directReg = createAgentRegistry();
  t.after(() => directReg.close());
  const d1 = directReg.register({ agentId: normalId, name: 'Claude', sessionId: OTHER_SID });
  assert.throws(
    () => directReg.register({ agentId: normalId, name: 'Claude', sessionId: HOME_SID }, { leaseToken: d1.leaseToken, requireLease: true, allowCustomSession: true }),
    { status: 409 },
  );

  // 7) 另一 Agent 抢占 Bot 已持有的 CHILD_SID → 409
  const rSteal = await postAgent({ agentId: expectedOrcaAgentId(CHILD_SID), name: 'Thief', sessionId: CHILD_SID, projectId });
  assert.equal(rSteal.status, 409);

  // 8) 注销子会话不误踢主会话，仍保留 WEGO 在线；注销主会话后才移除
  const delChild = await fetch(`${app.origin}/${app.slug}/api/agents/${encodeURIComponent(BOT_AGENT_ID)}`, {
    method: 'DELETE',
    headers: { Origin: app.origin, 'X-Miyoo-Agent-Token': childToken },
  });
  assert.equal(delChild.status, 200);
  const listAfterChild = await (await fetch(`${app.origin}/${app.slug}/api/agents`)).json();
  const wegoEntry = listAfterChild.agents.find(a => a.agentId === BOT_AGENT_ID && a.name === 'WEGO');
  assert.ok(wegoEntry);
  assert.equal(wegoEntry.avatarUrl, `/api/agents/bots/avatar?host=orca&id=${encodeURIComponent(BOT_UUID)}`);

  const delHome = await fetch(`${app.origin}/${app.slug}/api/agents/${encodeURIComponent(BOT_AGENT_ID)}`, {
    method: 'DELETE',
    headers: { Origin: app.origin, 'X-Miyoo-Agent-Token': homeToken },
  });
  assert.equal(delHome.status, 200);
  const listAfterHome = await (await fetch(`${app.origin}/${app.slug}/api/agents`)).json();
  assert.equal(listAfterHome.agents.some(a => a.agentId === BOT_AGENT_ID), false);
});

test('[持久化] Issue #302: buildReceiptTarget 保留 routing.sessionId，saveHostResult 落盘 hostResult.sessionId 且重放校验仍通过', async t => {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-302-receipt-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const projectDir = path.join(temp, 'project');
  const profileDir = path.join(temp, 'profile');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(profileDir, { recursive: true });
  await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    groups: [{ id: 'g1', title: '首页', nav: true }],
    scenes: [{ id: 'board-1', title: '首页', parent: 'g1', source: { kind: 'url', service: 'web', path: '/' } }],
  }));

  // 1) buildReceiptTarget 保留 routing.sessionId，且 canReplayDelivery 按 targetAddress 匹配 Bot 回执
  const botRouting = {
    kind: 'bot',
    host: 'orca',
    botId: BOT_UUID,
    agentId: BOT_AGENT_ID,
    targetAddress: 'bot:WEGO',
    sessionId: HOME_SID,
    environment: 'local',
    mode: 'enqueue',
  };
  const target = ORCA_ADAPTER_CAPABILITIES.buildReceiptTarget(botRouting);
  assert.equal(target.sessionId, HOME_SID);
  assert.equal(target.targetAddress, 'bot:WEGO');

  const textHash = hashDeliveryText('hi');
  const replayReceipt = {
    ...target,
    caller: 'miyoo-server',
    requestId: 'req-replay-1',
    state: 'unconfirmed',
    payloadHash: 'ph-1',
    textHash,
    messageText: 'hi',
  };
  assert.equal(ORCA_ADAPTER_CAPABILITIES.canReplayDelivery(replayReceipt, {
    caller: 'miyoo-server',
    routing: botRouting,
    payloadHash: 'ph-1',
    textHash,
  }), true);

  // 2) saveHostResult 将 sendToBot 返回的真实 hostResult.sessionId 落盘到 deliveryReceipt.sessionId
  await writeFile(path.join(projectDir, 'canvas', 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    projectId: projectIdFor(projectDir),
    items: [
      { id: 'note-r1', scene: 'board-1', route: '/', text: '加点留白', status: 'open', point: { x: 0.5, y: 0.5 } },
    ],
  }));
  const loaded = await loadChangeSheet({ projectDir, profileDir });
  assert.ok(loaded.data.items.some(i => i.id === 'comment:note-r1'));
  const hostAdapter = {
    name: 'orca',
    async listBots() {
      return { ok: true, bots: [{ id: BOT_UUID, host: 'orca', name: 'WEGO', status: 'available', targetAddress: 'bot:WEGO' }] };
    },
    async sendToBot() {
      return { ok: true, accepted: true, status: 'accepted', mode: 'enqueue', targetAddress: 'bot:WEGO', sessionId: HOME_SID, requestId: 'req-bot-settle-1' };
    },
  };
  const notifyRes = await notifyChanges({
    projectDir,
    profileDir,
    body: { itemIds: ['comment:note-r1'] },
    hostAdapter,
  });
  assert.equal(notifyRes.ok, true);
  const savedReceipt = await readDeliveryReceipt({ projectDir, profileDir, batchId: notifyRes.batchId });
  assert.equal(savedReceipt?.sessionId, HOME_SID);
  assert.equal(savedReceipt?.targetAddress, 'bot:WEGO');
  assert.equal(savedReceipt?.agentId, BOT_AGENT_ID);
});

test('[业务] Issue #302: 多批次聚合不早退清掉 batch 2 光标，MCP syncPresence 不覆盖 Bot 真实名，announceWrite 不抖动主动作', async t => {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-302-multi-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const projectDir = path.join(temp, 'project');
  const profileDir = path.join(temp, 'profile');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(profileDir, { recursive: true });
  await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    groups: [{ id: 'g1', title: '商城', nav: true }],
    scenes: [
      { id: 'board-a', title: '列表页', parent: 'g1', source: { kind: 'url', service: 'web', path: '/a' } },
      { id: 'board-b', title: '详情页', parent: 'g1', source: { kind: 'url', service: 'web', path: '/b' } },
    ],
  }));

  const hub = createPresenceHub();
  t.after(() => hub.close());

  // 1) deriveAggregatedBatchPresence: batch-1 acked + batch-2 notified → 完成 batch-1 后切到 batch-2 thinking 而不提前 done
  const docBoth = {
    items: [
      { id: 'i1', status: 'acked', boardId: 'board-a', sceneId: 'g1' },
      { id: 'i2', status: 'notified', boardId: 'board-b', sceneId: 'g1' },
    ],
    batches: [
      { batchId: 'b1', agentId: BOT_AGENT_ID, agentLabel: 'WEGO', status: 'acked', frozenItems: [{ id: 'i1', boardId: 'board-a', sceneId: 'g1' }] },
      { batchId: 'b2', agentId: BOT_AGENT_ID, agentLabel: 'WEGO', status: 'notified', frozenItems: [{ id: 'i2', boardId: 'board-b', sceneId: 'g1' }] },
    ],
  };
  const aggBoth = deriveAggregatedBatchPresence({ agentId: BOT_AGENT_ID, name: 'WEGO', doc: docBoth });
  assert.equal(aggBoth.mode, 'active');
  assert.equal(aggBoth.payload.action, 'editing');
  assert.equal(aggBoth.payload.batchId, 'b1');
  assert.equal(aggBoth.payload.targets.length, 2);
  assert.equal(aggBoth.payload.targets.find(x => x.itemId === 'i1').action, 'editing');
  assert.equal(aggBoth.payload.targets.find(x => x.itemId === 'i2').action, 'thinking');

  const docAfterB1 = {
    items: [
      { id: 'i1', status: 'done', boardId: 'board-a', sceneId: 'g1' },
      { id: 'i2', status: 'notified', boardId: 'board-b', sceneId: 'g1' },
    ],
    batches: [
      { batchId: 'b1', agentId: BOT_AGENT_ID, agentLabel: 'WEGO', status: 'done', frozenItems: [{ id: 'i1', boardId: 'board-a', sceneId: 'g1' }] },
      { batchId: 'b2', agentId: BOT_AGENT_ID, agentLabel: 'WEGO', status: 'notified', frozenItems: [{ id: 'i2', boardId: 'board-b', sceneId: 'g1' }] },
    ],
  };
  const aggAfterB1 = deriveAggregatedBatchPresence({ agentId: BOT_AGENT_ID, name: 'WEGO', doc: docAfterB1, fallbackBatchId: 'b1' });
  assert.equal(aggAfterB1.mode, 'active');
  assert.equal(aggAfterB1.payload.action, 'thinking');
  assert.equal(aggAfterB1.payload.batchId, 'b2');
  assert.equal(aggAfterB1.payload.boardId, 'board-b');

  // 2) announceWrite 在活跃 thinking 批次期间不得把 action 抖成 editing 或覆盖 Bot 名
  hub.upsert(aggAfterB1.payload);
  announceWrite(hub, { 'x-miyoo-agent': BOT_AGENT_ID, 'x-miyoo-agent-name': 'Claude Code', 'x-miyoo-agent-action': 'editing' }, 'board-b');
  const afterWrite = hub.get(BOT_AGENT_ID);
  assert.equal(afterWrite.action, 'thinking');
  assert.equal(afterWrite.name, 'WEGO');
  assert.ok(afterWrite.ttlMs > ANNOUNCE_WRITE_TTL_MS);

  // 3) MCP syncPresence（handleChangeTool）在 bot: 身份下保留 WEGO 权威名，不被 Claude Code 覆盖
  await writeFile(path.join(projectDir, 'canvas', 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    projectId: projectIdFor(projectDir),
    items: [
      { id: 'note-mcp', scene: 'board-a', route: '/a', text: '按钮居中', status: 'open', point: { x: 0.4, y: 0.4 } },
      { id: 'note-mb1', scene: 'board-a', route: '/a', text: '批一改动', status: 'open', point: { x: 0.2, y: 0.2 } },
      { id: 'note-mb2', scene: 'board-b', route: '/b', text: '批二改动', status: 'open', point: { x: 0.6, y: 0.6 } },
    ],
  }));
  await loadChangeSheet({ projectDir, profileDir });
  const hostAdapter = {
    name: 'orca',
    async listBots() {
      return { ok: true, bots: [{ id: BOT_UUID, host: 'orca', name: 'WEGO', status: 'available', targetAddress: 'bot:WEGO' }] };
    },
    async sendToBot() {
      return { ok: true, accepted: true, status: 'accepted', mode: 'enqueue', targetAddress: 'bot:WEGO', sessionId: HOME_SID, requestId: 'req-mcp-1' };
    },
  };
  const n1 = await notifyChanges({ projectDir, profileDir, body: { itemIds: ['comment:note-mcp'] }, hostAdapter, presenceHub: hub });
  assert.equal(n1.ok, true);

  const reported = [];
  const mcpCtx = {
    project: projectDir,
    profile: profileDir,
    miyooHomeDir: temp,
    registeredAgentId: BOT_AGENT_ID,
    trustedCaller: { agentId: BOT_AGENT_ID, sessionId: HOME_SID },
    getClientDisplayName: () => 'Claude Code',
    getClientType: () => 'claude-code',
    waitForPendingWrite: async () => {},
    runSerializedWrite: fn => fn(),
    enqueuePresence: fn => fn(),
    report: async (payload, remove) => { reported.push({ payload, remove }); },
  };
  const ackRes = await handleChangeTool('miyoo_ack_changes', { batchId: n1.batchId }, mcpCtx);
  assert.equal(ackRes.ok, true);
  assert.equal(reported.length, 1);
  assert.equal(reported[0].payload.name, 'WEGO');
  assert.equal(reported[0].payload.action, 'editing');
  assert.equal(reported[0].payload.agentId, BOT_AGENT_ID);
  const sheet = await loadChangeSheet({ projectDir, profileDir });
  const itemRev = sheet.data.items.find(i => i.id === 'comment:note-mcp').revision;
  const repRes = await handleChangeTool('miyoo_report_changes', {
    batchId: n1.batchId,
    results: [{ id: 'comment:note-mcp', revision: itemRev, summary: '已居中' }],
  }, mcpCtx);
  assert.equal(repRes.ok, true);
  assert.equal(reported.at(-1).payload.name, 'WEGO');
  assert.equal(reported.at(-1).payload.action, 'done');
  assert.ok(reported.at(-1).payload.ttlMs <= DONE_LINGER_TTL_MS);

  // 4) server-side agentAckChanges / agentReportChanges 真实双独立批次联动（先 ack batch 1 再派 batch 2）
  const nb1 = await notifyChanges({ projectDir, profileDir, body: { itemIds: ['comment:note-mb1'] }, hostAdapter, presenceHub: hub });
  assert.equal(nb1.ok, true);
  await agentAckChanges({ projectDir, profileDir, batchId: nb1.batchId, trustedCaller: { agentId: BOT_AGENT_ID, sessionId: HOME_SID }, hostAdapter, presenceHub: hub });
  const nb2 = await notifyChanges({ projectDir, profileDir, body: { itemIds: ['comment:note-mb2'] }, hostAdapter, presenceHub: hub });
  assert.equal(nb2.ok, true);
  assert.notEqual(nb1.batchId, nb2.batchId);
  const afterNotifyB2 = hub.get(BOT_AGENT_ID);
  assert.equal(afterNotifyB2.action, 'editing');
  assert.ok(afterNotifyB2.targets.some(x => x.itemId === 'comment:note-mb1' && x.action === 'editing'));
  assert.ok(afterNotifyB2.targets.some(x => x.itemId === 'comment:note-mb2' && x.action === 'thinking'));
  const s2 = await loadChangeSheet({ projectDir, profileDir });
  await agentReportChanges({
    projectDir,
    profileDir,
    batchId: nb1.batchId,
    trustedCaller: { agentId: BOT_AGENT_ID, sessionId: HOME_SID },
    hostAdapter,
    presenceHub: hub,
    results: [{ id: 'comment:note-mb1', revision: s2.data.items.find(i => i.id === 'comment:note-mb1').revision, summary: '完成批一' }],
  });
  const afterReportB1 = hub.get(BOT_AGENT_ID);
  assert.equal(afterReportB1.action, 'thinking');
  assert.equal(afterReportB1.batchId, nb2.batchId);
  assert.equal(afterReportB1.boardId, 'board-b');

  // 全部批次完结后才进入 done 短暂停留
  await agentAckChanges({ projectDir, profileDir, batchId: nb2.batchId, trustedCaller: { agentId: BOT_AGENT_ID, sessionId: HOME_SID }, hostAdapter, presenceHub: hub });
  const s3 = await loadChangeSheet({ projectDir, profileDir });
  await agentReportChanges({
    projectDir,
    profileDir,
    batchId: nb2.batchId,
    trustedCaller: { agentId: BOT_AGENT_ID, sessionId: HOME_SID },
    hostAdapter,
    presenceHub: hub,
    results: [{ id: 'comment:note-mb2', revision: s3.data.items.find(i => i.id === 'comment:note-mb2').revision, summary: '完成批二' }],
  });
  const afterReportB2 = hub.get(BOT_AGENT_ID);
  assert.equal(afterReportB2.action, 'done');
  assert.ok(afterReportB2.ttlMs <= DONE_LINGER_TTL_MS);
});

test('[业务] Issue #302: orca-presence-observer 不给 Bot 会话造分身光标，且零 MCP 会话具备滞回保持', t => {
  const hub = createPresenceHub();
  const registry = createAgentRegistry();
  t.after(() => { hub.close(); registry.close(); });

  const canvas = {
    schema: SCHEMA_VERSION,
    groups: [{ id: 'g-shop', title: '商城', nav: true }],
    scenes: [{ id: 'board-checkout', title: '结算页', parent: 'g-shop', source: { kind: 'placeholder' } }],
  };

  // 预设一个历史遗留的 inferred 分身
  const cloneId = expectedOrcaAgentId(HOME_SID);
  hub.upsert({ agentId: cloneId, name: 'Old Clone', boardId: 'board-checkout', action: 'editing', source: 'orca-inferred', ttlMs: 12_000 });

  // Bot 会话（即使未在 registry 注册，仅通过 botSessionIds 命中）→ 严禁造分身并清掉旧分身
  const botSync = syncInferredOrcaPresence({
    projectSessions: [{ sessionId: HOME_SID, title: '正在修改结算页', provider: 'claude', state: 'working', relativePath: '.' }],
    presenceHub: hub,
    agentRegistry: registry,
    canvas,
    botSessionIds: new Set([HOME_SID]),
    botAgentBySessionId: new Map([[HOME_SID, BOT_AGENT_ID]]),
  });
  assert.equal(botSync.updated, 0);
  assert.equal(hub.get(cloneId), null);
  assert.equal(botSync.agentSessionMap.get(BOT_AGENT_ID), HOME_SID);

  // 纯零 MCP 会话：第一拍命中 board-checkout，第二拍文本未命中画板词但仍 working → 滞回保持原靶点
  const pureSid = OTHER_SID;
  const pureAid = expectedOrcaAgentId(pureSid);
  const first = syncInferredOrcaPresence({
    projectSessions: [{ sessionId: pureSid, title: '调整结算页按钮', provider: 'claude', state: 'working', relativePath: '.' }],
    presenceHub: hub,
    agentRegistry: registry,
    canvas,
  });
  assert.equal(first.updated, 1);
  assert.equal(hub.get(pureAid)?.boardId, 'board-checkout');

  const second = syncInferredOrcaPresence({
    projectSessions: [{ sessionId: pureSid, title: '正在运行构建', lastAssistantMessage: '检查输出中', provider: 'claude', state: 'working', relativePath: '.' }],
    presenceHub: hub,
    agentRegistry: registry,
    canvas,
  });
  assert.equal(second.updated, 1);
  assert.equal(hub.get(pureAid)?.boardId, 'board-checkout');
  assert.equal(hub.get(pureAid)?.source, 'orca-inferred');
});

test('[业务] Issue #302: settleFinishedOrcaPresence 解除 batchId 永久豁免死锁，全部关联会话终态时收尾、任一 working 时保活', async t => {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-302-settle-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  await mkdir(path.join(temp, 'canvas'), { recursive: true });
  await writeFile(path.join(temp, 'canvas', 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    groups: [{ id: 'g1', title: '首页', nav: true }],
    scenes: [{ id: 'b1', title: '首页', parent: 'g1', source: { kind: 'placeholder' } }],
  }));

  const hub = createPresenceHub();
  const registry = createAgentRegistry();
  t.after(() => { hub.close(); registry.close(); });

  registry.register({ agentId: BOT_AGENT_ID, name: 'WEGO', sessionId: HOME_SID }, { allowCustomSession: true, authoritativeName: 'WEGO' });
  registry.register({ agentId: BOT_AGENT_ID, name: 'codex', sessionId: CHILD_SID }, { allowCustomSession: true });

  hub.upsert({
    agentId: BOT_AGENT_ID,
    name: 'WEGO',
    boardId: 'b1',
    batchId: 'batch-zombie',
    itemId: 'item-zombie',
    action: 'editing',
    targets: [{ boardId: 'b1', itemId: 'item-zombie', action: 'editing', ttlMs: 600_000 }],
    ttlMs: 600_000,
  });

  let mockAgents = [
    { id: HOME_SID, state: 'idle', title: 'WEGO Home', agent: 'claude' },
    { id: CHILD_SID, state: 'working', title: 'Worker', agent: 'codex' },
  ];
  const bridge = createProjectAgentSessionsBridge({
    projectDir: temp,
    profileDir: null,
    projectId: 'proj-302',
    agentRegistry: registry,
    hostAdapter: {
      listSessions: async () => ({ ok: true, agents: mockAgents }),
      listProjectSessions: async () => ({ ok: true, sessions: [] }),
    },
    presenceHub: hub,
    orphanReconcileDelayMs: 0,
  });
  t.after(() => bridge.close());

  // 1) Home Chat 已 idle，但子 Worker 仍在 working → 保持活跃不早退
  await bridge.refreshFromOrca({ force: true });
  assert.equal(hub.get(BOT_AGENT_ID)?.action, 'editing');

  // 2) 全部关联会话均进入 idle → 第 1 拍防抖保留（防 Home Chat 转交子会话间隙误杀），连续第 2 拍确认终态后转 done（2.5s TTL）
  mockAgents = [
    { id: HOME_SID, state: 'idle', title: 'WEGO Home', agent: 'claude' },
    { id: CHILD_SID, state: 'completed', title: 'Worker', agent: 'codex' },
  ];
  await bridge.refreshFromOrca({ force: true });
  assert.equal(hub.get(BOT_AGENT_ID)?.action, 'editing');
  await bridge.refreshFromOrca({ force: true });
  const settled = hub.get(BOT_AGENT_ID);
  assert.equal(settled?.action, 'done');
  assert.ok(settled.ttlMs <= DONE_LINGER_TTL_MS);

  // 3) 异常终态（error / stopped）→ 即使带 batchId 也直接清除
  hub.upsert({
    agentId: BOT_AGENT_ID,
    name: 'WEGO',
    boardId: 'b1',
    batchId: 'batch-err',
    itemId: 'item-err',
    action: 'thinking',
    ttlMs: 600_000,
  });
  mockAgents = [
    { id: HOME_SID, state: 'stopped', title: 'WEGO Home', agent: 'claude' },
    { id: CHILD_SID, state: 'error', title: 'Worker', agent: 'codex' },
  ];
  await bridge.refreshFromOrca({ force: true });
  assert.equal(hub.get(BOT_AGENT_ID), null);
});

test('[业务] Issue #312: 新派单宽限期防秒杀、Bot Home Chat 转交防抖保活与超期僵尸收尾', async t => {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-312-grace-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  await mkdir(path.join(temp, 'canvas'), { recursive: true });
  await writeFile(path.join(temp, 'canvas', 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    groups: [{ id: 'g1', title: '首页', nav: true }],
    scenes: [{ id: 'b1', title: '首页', parent: 'g1', source: { kind: 'placeholder' } }],
  }));

  const hub = createPresenceHub();
  const registry = createAgentRegistry();
  t.after(() => { hub.close(); registry.close(); });

  registry.register({ agentId: BOT_AGENT_ID, name: 'WEGO', sessionId: HOME_SID }, { allowCustomSession: true, authoritativeName: 'WEGO' });
  registry.register({ agentId: BOT_AGENT_ID, name: 'shop277', sessionId: CHILD_SID }, { allowCustomSession: true });

  let mockAgents = [
    { id: HOME_SID, state: 'done', title: 'WEGO Home', agent: 'claude' },
    { id: CHILD_SID, state: 'idle', title: 'shop277', agent: 'claude' },
  ];
  const bridge = createProjectAgentSessionsBridge({
    projectDir: temp,
    profileDir: null,
    projectId: 'proj-312',
    agentRegistry: registry,
    hostAdapter: {
      listSessions: async () => ({ ok: true, agents: mockAgents }),
      listProjectSessions: async () => ({ ok: true, sessions: [] }),
    },
    presenceHub: hub,
    orphanReconcileDelayMs: 0,
    batchStartGraceMs: 15_000,
    botHandoffConfirmCycles: 2,
  });
  t.after(() => bridge.close());

  // 场景 A：新派单写入 thinking，Orca 尚未翻 working，宽限期（15s）内轮询绝不秒杀光标
  hub.upsert({
    agentId: BOT_AGENT_ID,
    name: 'WEGO',
    boardId: 'b1',
    batchId: 'batch-new-1',
    itemId: 'item-1',
    action: 'thinking',
    ttlMs: 600_000,
  });
  const t0 = Date.now();

  await bridge.refreshFromOrca({ force: true, now: t0 });
  assert.equal(hub.get(BOT_AGENT_ID)?.action, 'thinking');
  await bridge.refreshFromOrca({ force: true, now: t0 + 12_000 });
  assert.equal(hub.get(BOT_AGENT_ID)?.action, 'thinking');

  // 超过 15s 仍从未进入 working → 正常作为僵尸收尾为 done
  await bridge.refreshFromOrca({ force: true, now: t0 + 15_500 });
  assert.equal(hub.get(BOT_AGENT_ID)?.action, 'done');

  // 场景 B：Home Chat 经历 working -> done 转交子会话间隙：第 1 拍保活，子会话进入 working 后全程续命，连续 2 拍全终态才收尾
  hub.upsert({
    agentId: BOT_AGENT_ID,
    name: 'WEGO',
    boardId: 'b1',
    batchId: 'batch-handoff-2',
    itemId: 'item-2',
    action: 'thinking',
    ttlMs: 600_000,
  });
  const t1 = Date.now();

  mockAgents = [
    { id: HOME_SID, state: 'working', title: 'WEGO Home', agent: 'claude' },
    { id: CHILD_SID, state: 'idle', title: 'shop277', agent: 'claude' },
  ];
  await bridge.refreshFromOrca({ force: true, now: t1 + 2_000 });
  assert.equal(hub.get(BOT_AGENT_ID)?.action, 'thinking');

  // Home Chat 转交后回到 done，子会话尚未起步 → 第 1 拍不秒杀
  mockAgents = [
    { id: HOME_SID, state: 'done', title: 'WEGO Home', agent: 'claude' },
    { id: CHILD_SID, state: 'idle', title: 'shop277', agent: 'claude' },
  ];
  await bridge.refreshFromOrca({ force: true, now: t1 + 5_000 });
  assert.equal(hub.get(BOT_AGENT_ID)?.action, 'thinking');

  // 子会话起步进入 working → 全程保活并重置防抖计数
  mockAgents = [
    { id: HOME_SID, state: 'done', title: 'WEGO Home', agent: 'claude' },
    { id: CHILD_SID, state: 'working', title: 'shop277', agent: 'claude' },
  ];
  await bridge.refreshFromOrca({ force: true, now: t1 + 8_000 });
  assert.equal(hub.get(BOT_AGENT_ID)?.action, 'thinking');

  // 全部会话终态：第 1 拍保留，第 2 拍确认收尾为 done
  mockAgents = [
    { id: HOME_SID, state: 'done', title: 'WEGO Home', agent: 'claude' },
    { id: CHILD_SID, state: 'done', title: 'shop277', agent: 'claude' },
  ];
  await bridge.refreshFromOrca({ force: true, now: t1 + 11_000 });
  assert.equal(hub.get(BOT_AGENT_ID)?.action, 'thinking');
  await bridge.refreshFromOrca({ force: true, now: t1 + 14_000 });
  const finalSettled = hub.get(BOT_AGENT_ID);
  assert.equal(finalSettled?.action, 'done');
  assert.ok(finalSettled.ttlMs <= DONE_LINGER_TTL_MS);
});

test('[鉴权] Issue #312: 同 Bot 子会话可正常接单与回执并记录 executorSessionId，非 Bot 跨 sessionId 仍严格拒绝', async t => {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-312-subchat-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const projectDir = path.join(temp, 'project');
  const profileDir = path.join(temp, 'profile');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(profileDir, { recursive: true });
  await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    groups: [{ id: 'g1', title: '首页', nav: true }],
    scenes: [{ id: 'board-1', title: '首页', parent: 'g1', source: { kind: 'url', service: 'web', path: '/' } }],
  }));
  await writeFile(path.join(projectDir, 'canvas', 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    projectId: projectIdFor(projectDir),
    items: [
      { id: 'note-sub-1', scene: 'board-1', route: '/', text: '优化朋友圈卡片间距', status: 'open', point: { x: 0.5, y: 0.5 } },
    ],
  }));

  await loadChangeSheet({ projectDir, profileDir });
  const hostAdapter = {
    name: 'orca',
    async listBots() {
      return { ok: true, bots: [{ id: BOT_UUID, host: 'orca', name: 'WEGO', status: 'available', targetAddress: 'bot:WEGO' }] };
    },
    async sendToBot() {
      return { ok: true, accepted: true, status: 'accepted', mode: 'enqueue', targetAddress: 'bot:WEGO', sessionId: HOME_SID, requestId: 'req-312-1' };
    },
  };
  const notifyRes = await notifyChanges({
    projectDir,
    profileDir,
    body: { itemIds: ['comment:note-sub-1'] },
    hostAdapter,
  });
  assert.equal(notifyRes.ok, true);

  // 1) 非 Bot 普通单会话跨 sessionId 仍严格拒绝
  const singleAid = expectedOrcaAgentId(HOME_SID);
  assert.equal(ORCA_ADAPTER_CAPABILITIES.matchBatchIdentity({
    batch: { batchId: 'b-single', agentId: singleAid, agentLabel: 'Single' },
    receipt: { sessionId: HOME_SID },
    trustedCaller: { agentId: singleAid, sessionId: CHILD_SID },
  }), null);

  // 2) 同 Bot 的项目子会话（CHILD_SID !== receipt.sessionId HOME_SID）接单与回报全部成功，并落盘 executorSessionId
  const subCaller = { agentId: BOT_AGENT_ID, sessionId: CHILD_SID };
  const ackRes = await agentAckChanges({
    projectDir,
    profileDir,
    batchId: notifyRes.batchId,
    trustedCaller: subCaller,
    hostAdapter,
  });
  assert.equal(ackRes.ok, true);
  assert.equal(ackRes.agentId, BOT_AGENT_ID);
  assert.equal(ackRes.status, 'acked');

  const receiptAfterAck = await readDeliveryReceipt({ projectDir, profileDir, batchId: notifyRes.batchId });
  assert.equal(receiptAfterAck?.sessionId, HOME_SID);
  assert.equal(receiptAfterAck?.executorSessionId, CHILD_SID);

  const reportRes = await agentReportChanges({
    projectDir,
    profileDir,
    batchId: notifyRes.batchId,
    trustedCaller: subCaller,
    hostAdapter,
    results: [{ id: 'comment:note-sub-1', revision: ackRes.items[0].revision, summary: '已优化间距' }],
  });
  assert.equal(reportRes.ok, true);
  assert.deepEqual(reportRes.applied, ['comment:note-sub-1']);
});
