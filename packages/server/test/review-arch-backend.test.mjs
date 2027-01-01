import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { read, SCHEMA_VERSION, validateDocument } from '@miyoo/schema';
import { getGroupSessionId, readAgentSessions, upsertAgentSession } from '../src/domains/agents-host/agent-sessions.mjs';
import { createAskUserHub } from '../src/domains/collab/ask-user.mjs';
import { installReplayWriteGuard, scheduleAsyncCropCapture } from '../src/bridge/anchor-replay.js';
import {
  agentAckChanges,
  agentReportChanges,
  loadChangeSheet,
  mutateChangeSheetDrafts,
  notifyChanges,
  resumePendingDirectWaits,
} from '../src/domains/changes/changes.mjs';
import { createOrcaDirectManager } from '../src/domains/agents-host/orca-direct.mjs';
import { projectIdFor } from '../src/domains/kernel/project-location.mjs';
import { start } from '../src/server.mjs';
import {
  computeMessageCursor,
  listThreadTurns,
  readThreadTurn,
  saveThreadTurn,
  silentResumeOrcaSession,
  sliceIncrementalMessages,
  THREADS_INDEX_FILENAME,
} from '../src/domains/storage/thread-store.mjs';

async function setupWorkspace(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'miyoo-229-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'proj');
  const descDir = path.join(projectDir, 'canvas');
  const projectId = projectIdFor(projectDir);
  const miyooHomeDir = path.join(root, 'miyoo-home');
  const profileDir = path.join(miyooHomeDir, 'projects', projectId);
  await mkdir(descDir, { recursive: true });
  await mkdir(profileDir, { recursive: true });
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: '229 测试项目',
    groups: [{ id: 'orders', title: '订单组', nav: true }],
    scenes: [{ id: 'order_list', title: '订单列表', parent: 'orders', source: { kind: 'url', url: '/orders' } }],
  }, null, 2));
  await writeFile(path.join(descDir, 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    items: [],
  }, null, 2));
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    projectId,
    name: '229 测试项目',
  }, null, 2));
  return { root, projectDir, descDir, projectId, miyooHomeDir, profileDir };
}

test('[业务] #229 P0-1：长轮次游标滑窗越界自适应扩窗 160 与兜底返回完整窗口，重启恢复 cursorBefore 与流式回调', async t => {
  // 1) 纯函数滑窗越界：cursorBefore.count === 40 但 lastId 已滑出窗口，绝不能返回 []
  const oldWindow = Array.from({ length: 40 }, (_, i) => ({
    index: i,
    id: `m-${i + 1}`,
    role: 'assistant',
    kind: 'message',
    text: `old-${i + 1}`,
    fingerprint: `fp-${i + 1}`,
  }));
  const cursorBefore = computeMessageCursor(oldWindow);
  assert.equal(cursorBefore.count, 40);
  assert.equal(cursorBefore.lastId, 'm-40');

  const slidWindow = Array.from({ length: 40 }, (_, i) => ({
    index: i,
    id: `m-${i + 45}`,
    role: i === 39 ? 'assistant' : 'tool',
    kind: i === 39 ? 'message' : 'tool_result',
    text: i === 39 ? '最终长轮次回复内容' : `tool-${i}`,
    fingerprint: `fp-${i + 45}`,
  }));
  const sliced = sliceIncrementalMessages(slidWindow, cursorBefore);
  assert.equal(sliced.length, 40, '游标滑出定长尾部窗口时应返回完整窗口而非空数组');
  assert.equal(sliced.at(-1).text, '最终长轮次回复内容');

  // 2) orca-direct 结算遇到 40 条窗口未命中时自动扩窗重读 160，并按全文估算 approxTokens
  const env = await setupWorkspace(t);
  const sid = 'orca_session_id:22222222-2222-4222-8222-222222222222';
  await upsertAgentSession({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    projectId: env.projectId,
    session: { sessionId: sid, agentId: 'orca-long', origin: 'canvas', provider: 'claude', label: '长轮次会话' },
    bindGroupId: 'orders',
  });
  await mutateChangeSheetDrafts({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    expectedEtag: null,
    body: {
      op: 'upsertPrompt',
      id: 'prompt_long_turn',
      projectId: env.projectId,
      sceneId: 'order_list',
      text: '请重构整个订单列表并补齐单测'.repeat(40),
    },
  });

  const readLimits = [];
  const allHistory = Array.from({ length: 85 }, (_, i) => ({
    id: `msg-${i + 1}`,
    role: i === 84 ? 'assistant' : (i < 40 ? 'assistant' : 'tool'),
    kind: i === 84 ? 'message' : (i < 40 ? 'message' : 'tool_result'),
    text: i === 84 ? '长工具链已完成所有修改并验证通过！' + 'x'.repeat(1200) : `step-${i + 1}-${'y'.repeat(80)}`,
  }));
  let sentCount = 0;
  const directManager = createOrcaDirectManager();
  t.after(() => directManager.close());
  const adapter = {
    defaultHost: 'orca',
    canSend: true,
    canInspectTarget: true,
    canWaitForRequest: true,
    supportsHost: () => true,
    hasTargetAddress: () => true,
    getTargetCacheKey: r => r.sessionId,
    buildReceiptTarget: r => ({ host: 'orca', sessionId: r.sessionId, targetAddress: r.sessionId }),
    matchesDeliveryReceipt: () => true,
    resolveConnectedTarget: a => ({ ok: true, ...a, host: 'orca', targetAddress: a.sessionId }),
    extractOwnerAgentIds: () => [],
    async inspectTarget() { return { ok: true, hasMiyooMcp: false, connectionMode: 'orca-direct' }; },
    async sendToTarget() { sentCount += 1; return { ok: true, accepted: true, requestId: `req-long-${sentCount}` }; },
    async waitForRequest() { return { ok: true, state: 'done', outcome: 'success' }; },
    async readSession({ limit }) {
      readLimits.push(limit);
      const source = sentCount === 0 ? allHistory.slice(0, 40) : allHistory;
      return { ok: true, raw: { entries: source.slice(-limit) } };
    },
  };

  const notifyRes = await notifyChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    body: { projectId: env.projectId, itemIds: ['prompt_long_turn'] },
    hostAdapter: adapter,
    connectedAgents: [{ agentId: 'orca-long', sessionId: sid, name: '长轮次会话', connectionMode: 'orca-direct', hasMiyooMcp: false }],
    directManager,
  });
  assert.equal(notifyRes.ok, true);
  await directManager.waitForIdle();

  assert.ok(readLimits.includes(160), `游标未命中 40 条窗口时应自适应扩窗至 160，实际 limits: ${JSON.stringify(readLimits)}`);
  const loaded = await loadChangeSheet({ projectDir: env.projectDir, profileDir: env.profileDir, directManager });
  const item = loaded.data.items.find(i => i.id === 'prompt_long_turn');
  assert.match(item.agentSummary, /长工具链已完成所有修改并验证通过/);

  const turns = await listThreadTurns({ projectDir: env.projectDir, profileDir: env.profileDir, sessionId: sid });
  const repliedTurn = turns.find(turn => turn.batchId === notifyRes.batchId);
  assert.equal(repliedTurn.messages.length, 45, '扩窗 160 后应精确切出 msg-41..msg-85 共 45 条增量消息');

  const sessDoc = await readAgentSessions({ projectDir: env.projectDir, profileDir: env.profileDir, projectId: env.projectId });
  assert.ok(sessDoc.sessions[sid].approxTokens > 1500, `approxTokens 应按全文累计而非 400 字摘要，实际: ${sessDoc.sessions[sid].approxTokens}`);

  // 3) 重启续等恢复 cursorBefore 与 onObserverUpdate
  await mutateChangeSheetDrafts({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    expectedEtag: loaded.etag,
    body: { op: 'upsertPrompt', id: 'prompt_restart', projectId: env.projectId, sceneId: 'order_list', text: '测试重启恢复游标' },
  });
  const dm1 = createOrcaDirectManager();
  const dm2 = createOrcaDirectManager();
  t.after(() => { dm1.close(); dm2.close(); });
  let waitCount = 0;
  const restartAdapter = {
    ...adapter,
    async waitForRequest({ signal }) {
      waitCount += 1;
      if (waitCount === 1) {
        return new Promise((_res, rej) => {
          signal?.addEventListener('abort', () => rej(Object.assign(new Error('abort'), { name: 'AbortError' })), { once: true });
        });
      }
      return { ok: true, state: 'done', outcome: 'success' };
    },
    async readSession() {
      const entries = waitCount < 2
        ? [{ id: 'hist-1', role: 'assistant', text: '旧消息不应串入重启轮次' }]
        : [
            { id: 'hist-1', role: 'assistant', text: '旧消息不应串入重启轮次' },
            { id: 'fresh-1', role: 'assistant', text: '重启后新回复' },
          ];
      return { ok: true, raw: { entries } };
    },
  };
  const r2 = await notifyChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    body: { projectId: env.projectId, itemIds: ['prompt_restart'] },
    hostAdapter: restartAdapter,
    connectedAgents: [{ agentId: 'orca-long', sessionId: sid, name: '长轮次会话', connectionMode: 'orca-direct', hasMiyooMcp: false }],
    directManager: dm1,
  });
  assert.equal(r2.ok, true);
  await new Promise(r => setTimeout(r, 20));
  dm1.close();

  const resumedEvents = [];
  const resumed = await resumePendingDirectWaits({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    hostAdapter: restartAdapter,
    directManager: dm2,
    hasActiveSseClients: () => true,
    onObserverUpdate: ev => resumedEvents.push(ev),
  });
  assert.deepEqual(resumed.resumedBatchIds, [r2.batchId]);
  await dm2.waitForIdle();
  assert.ok(resumedEvents.some(ev => ev.status === 'done' && ev.text === '重启后新回复' && ev.delta?.length === 1), '重启恢复应保留 cursorBefore 并触发 onObserverUpdate');
});

test('[业务] #229 P0-2：MCP 通道统一分配 turnId、写入 running/done 轮次并同步流式回调与 item.turnId', async t => {
  const env = await setupWorkspace(t);
  const sid = 'orca_session_id:11111111-1111-4111-8111-111111111111';
  await upsertAgentSession({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    projectId: env.projectId,
    session: { sessionId: sid, agentId: 'agent-mcp', origin: 'canvas', provider: 'claude', label: 'MCP 主力会话' },
    bindGroupId: 'orders',
  });

  await mutateChangeSheetDrafts({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    expectedEtag: null,
    body: { op: 'upsertPrompt', id: 'mcp_prompt_1', projectId: env.projectId, sceneId: 'order_list', text: '把订单按钮改成圆角 8px' },
  });

  const adapter = {
    defaultHost: 'orca',
    canSend: true,
    canInspectTarget: false,
    canWaitForRequest: false,
    supportsHost: () => true,
    hasTargetAddress: () => true,
    getTargetCacheKey: () => null,
    buildReceiptTarget: r => ({ host: 'orca', sessionId: r.sessionId, targetAddress: r.sessionId }),
    matchesDeliveryReceipt: () => true,
    resolveConnectedTarget: a => ({ ok: true, ...a, host: 'orca', targetAddress: a.sessionId }),
    canMatchBatchCandidate: () => true,
    matchBatchIdentity: ({ batch }) => ({ agentId: batch.agentId, label: batch.agentLabel }),
    authorizeCaller: () => ({ ok: true, agent: { agentId: 'agent-mcp', agentLabel: 'MCP 助手' } }),
    extractOwnerAgentIds: () => [],
    async sendToTarget() { return { ok: true, accepted: true, requestId: 'req-mcp-1' }; },
  };

  const notified = await notifyChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    body: { projectId: env.projectId, itemIds: ['mcp_prompt_1'] },
    hostAdapter: adapter,
    connectedAgents: [{ agentId: 'agent-mcp', sessionId: sid, name: 'MCP 助手', connectionMode: 'mcp', hasMiyooMcp: true }],
  });
  assert.equal(notified.ok, true);
  const turnId = notified.batch.turnId;
  assert.ok(turnId, 'MCP 批次派发时必须统一分配 turnId');

  const initialTurn = await readThreadTurn({ projectDir: env.projectDir, profileDir: env.profileDir, turnId });
  assert.equal(initialTurn.status, 'running');
  assert.equal(initialTurn.source, 'mcp');
  assert.match(initialTurn.messages[0]?.text ?? '', /把订单按钮改成圆角 8px/);

  const streamEvents = [];
  const acked = await agentAckChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    agentId: 'agent-mcp',
    trustedCaller: { host: 'orca', sessionId: sid },
    batchId: notified.batchId,
    note: '正在调整按钮圆角样式',
    hostAdapter: adapter,
    onObserverUpdate: ev => streamEvents.push(ev),
  });
  assert.equal(acked.ok, true);
  assert.equal(acked.turnId, turnId);
  assert.ok(streamEvents.some(ev => ev.turnId === turnId && ev.status === 'streaming' && /正在调整按钮圆角样式/.test(ev.text)));

  const reported = await agentReportChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    agentId: 'agent-mcp',
    trustedCaller: { host: 'orca', sessionId: sid },
    batchId: notified.batchId,
    results: [{ id: 'mcp_prompt_1', revision: 1, summary: '已将订单按钮圆角调整为 8px' }],
    hostAdapter: adapter,
    onObserverUpdate: ev => streamEvents.push(ev),
  });
  assert.equal(reported.ok, true);
  assert.equal(reported.turnId, turnId);
  assert.ok(streamEvents.some(ev => ev.turnId === turnId && ev.status === 'done' && /已将订单按钮圆角调整为 8px/.test(ev.text)));

  const finalTurn = await readThreadTurn({ projectDir: env.projectDir, profileDir: env.profileDir, turnId });
  assert.equal(finalTurn.status, 'done');
  assert.equal(finalTurn.replyExcerpt, '已将订单按钮圆角调整为 8px');
  assert.ok(finalTurn.messages.some(m => m.role === 'user'));
  assert.ok(finalTurn.messages.some(m => m.role === 'assistant' && m.text.includes('8px')));

  const afterSheet = await loadChangeSheet({ projectDir: env.projectDir, profileDir: env.profileDir });
  const doneItem = afterSheet.data.items.find(i => i.id === 'mcp_prompt_1');
  assert.equal(doneItem.turnId, turnId);

  const sessDoc = await readAgentSessions({ projectDir: env.projectDir, profileDir: env.profileDir, projectId: env.projectId });
  assert.ok(sessDoc.sessions[sid].turnCount >= 1, 'MCP 结算后应调用 recordSessionTurn 累加轮次');
});

test('[安全] #229 P0-3 & P2-1：ask-user 透传 itemId/sceneId、SSE 建连无条件推送空快照、本地 POST 强制鉴权', async t => {
  const events = [];
  const hub = createAskUserHub({ broadcast: ev => events.push(ev), defaultTimeoutMs: 5000 });
  t.after(() => hub.close());

  const waitAsk = hub.ask({
    question: '确认采用哪种卡片密度？',
    options: [{ id: 'compact', label: '紧凑' }, { id: 'comfortable', label: '舒适' }],
    boardId: 'order_list',
    sceneId: 'orders',
    itemId: 'prompt_density_1',
    anchorId: 'anc_abcdef1234567890',
    turnId: 'turn_abc',
    agentId: 'agent-mcp',
  });
  assert.equal(events[0].ask.itemId, 'prompt_density_1');
  assert.equal(events[0].ask.sceneId, 'orders');
  assert.equal(hub.listPending()[0].itemId, 'prompt_density_1');
  assert.equal(hub.listPending()[0].sceneId, 'orders');
  hub.answer(events[0].ask.askId, { selectedIds: ['compact'] });
  const resolved = await waitAsk;
  assert.equal(resolved.status, 'answered');

  // 真实 server 测试：SSE 建连无条件推空 ask-user 快照 + POST /api/ask-user 无凭证 403、有 Agent Token 200
  const env = await setupWorkspace(t);
  const app = await start({ project: env.projectDir, profile: env.profileDir, miyooHome: env.miyooHomeDir, port: 0 });
  t.after(() => app.close());

  // 1) 无凭证 POST /api/ask-user 必须被 403 拒绝
  const unauthRes = await fetch(`${app.origin}/${app.slug}/api/ask-user`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question: '未授权提问', options: ['A'] }),
  });
  assert.equal(unauthRes.status, 403);

  // 2) 注册 Agent 拿 X-Miyoo-Agent-Token 后可正常发起拍板，同时 SSE 建连即使 pending 为空也必推 snapshot
  const controller = new AbortController();
  t.after(() => controller.abort());
  const sseRes = await fetch(`${app.origin}/${app.slug}/api/events`, { signal: controller.signal });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let sseText = '';
  for (let i = 0; i < 6; i += 1) {
    const { value, done } = await reader.read();
    if (done) break;
    sseText += decoder.decode(value, { stream: true });
    if (sseText.includes('event: ask-user')) break;
  }
  assert.match(sseText, /event: ask-user\ndata: \{"type":"snapshot","pending":\[\]\}/, 'SSE 建连时必须无条件推送 ask-user 初始空快照');

  const regRes = await fetch(`${app.origin}/${app.slug}/api/agents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Miyoo-Control-Token': app.controlToken },
    body: JSON.stringify({ agentId: 'agent-auth-test', name: '鉴权测试助手' }),
  });
  assert.equal(regRes.status, 200);
  const regJson = await regRes.json();
  assert.ok(regJson.leaseToken);

  const authAskPromise = fetch(`${app.origin}/${app.slug}/api/ask-user`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Miyoo-Agent-Token': regJson.leaseToken,
    },
    body: JSON.stringify({
      question: '授权拍板测试',
      options: [{ id: 'yes', label: '通过' }],
      itemId: 'item_99',
      sceneId: 'orders',
      timeoutMs: 1200,
    }),
  });
  await new Promise(r => setTimeout(r, 60));
  const pendingRes = await fetch(`${app.origin}/${app.slug}/api/ask-user`);
  const pendingJson = await pendingRes.json();
  assert.equal(pendingJson.pending.length, 1);
  assert.equal(pendingJson.pending[0].itemId, 'item_99');
  assert.equal(pendingJson.pending[0].sceneId, 'orders');
  controller.abort();
  const timedOut = await authAskPromise;
  assert.equal(timedOut.status, 200);
});

test('[业务] #229 P0-4：silentResumeOrcaSession 两步式建空会话 + onSessionReplaced + sendToTarget 拿真实 requestId', async t => {
  const env = await setupWorkspace(t);
  const oldSid = 'orca_session_id:33333333-3333-4333-8333-333333333333';
  const newSid = 'orca_session_id:44444444-4444-4444-8444-444444444444';
  await upsertAgentSession({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    projectId: env.projectId,
    session: { sessionId: oldSid, agentId: 'old-agent', provider: 'claude', model: 'sonnet', effort: 'medium', label: '旧会话' },
    bindGroupId: 'orders',
  });

  const callOrder = [];
  let launchOpts = null;
  let sendTargetArg = null;
  let sendPayloadArg = null;
  const adapter = {
    async launchSession(opts) {
      callOrder.push('launchSession');
      launchOpts = opts;
      return { ok: true, sessionId: newSid, agentId: 'new-agent' };
    },
    async sendToTarget(routing, payload) {
      callOrder.push('sendToTarget');
      sendTargetArg = routing;
      sendPayloadArg = payload;
      return { ok: true, requestId: 'real_req_987654' };
    },
  };

  const docBefore = await readAgentSessions({ projectDir: env.projectDir, profileDir: env.profileDir, projectId: env.projectId });
  const resumed = await silentResumeOrcaSession({
    adapter,
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    projectId: env.projectId,
    oldSession: docBefore.sessions[oldSid],
    promptText: '继续修完订单表格',
    onSessionReplaced: () => callOrder.push('onSessionReplaced'),
  });

  assert.equal(resumed.ok, true);
  assert.equal(resumed.requestId, 'real_req_987654');
  assert.equal(launchOpts.prompt, undefined, '第一步 launchSession 必须不传 prompt');
  assert.equal(launchOpts.focus, false);
  assert.equal(sendTargetArg.sessionId, newSid);
  assert.match(sendPayloadArg.text, /继续修完订单表格/);
  assert.deepEqual(callOrder, ['launchSession', 'onSessionReplaced', 'sendToTarget']);

  const docAfter = await readAgentSessions({ projectDir: env.projectDir, profileDir: env.profileDir, projectId: env.projectId });
  assert.equal(getGroupSessionId(docAfter, 'orders'), newSid);

  // 若 sendToTarget 未返回真实 requestId，必须返回失败绝不伪造 resume_*
  const badAdapter = {
    async launchSession() { return { ok: true, sessionId: oldSid }; },
    async sendToTarget() { return { ok: true, requestId: null }; },
  };
  const failed = await silentResumeOrcaSession({
    adapter: badAdapter,
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    projectId: env.projectId,
    oldSession: docAfter.sessions[newSid],
    promptText: '测试缺 requestId',
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.requestId, undefined);
});

test('[业务] #229 P1-1 & P2-2：worldPoint 持久化、canvas.groups/:overview 不误报 scene_missing、继承 x-trust-domain', async t => {
  const env = await setupWorkspace(t);
  await writeFile(path.join(env.descDir, 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    items: [{
      id: 'pub_note_1',
      scene: 'order_list',
      text: '公网访客评论',
      status: 'open',
      'x-trust-domain': 'public',
      'x-anchor': { version: 2, route: '/orders', 'x-trust-domain': 'public' },
    }],
  }, null, 2));

  const d1 = await mutateChangeSheetDrafts({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    expectedEtag: null,
    body: {
      op: 'upsertPrompt',
      id: 'group_free_1',
      projectId: env.projectId,
      sceneId: 'orders',
      targetType: 'scene',
      worldPoint: { x: 820.5, y: -140.25 },
      text: '在订单组自由画布新增看板',
    },
  });
  const d2 = await mutateChangeSheetDrafts({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    expectedEtag: d1.etag,
    body: {
      op: 'upsertPrompt',
      id: 'overview_free_1',
      projectId: env.projectId,
      sceneId: ':overview',
      targetType: 'project',
      worldPoint: { x: 1200, y: 900 },
      text: '全览画布整体布局建议',
    },
  });

  const reloaded = await loadChangeSheet({ projectDir: env.projectDir, profileDir: env.profileDir });
  const groupItem = reloaded.data.items.find(i => i.id === 'group_free_1');
  const overviewItem = reloaded.data.items.find(i => i.id === 'overview_free_1');
  const pubComment = reloaded.data.items.find(i => i.annotationId === 'pub_note_1');

  assert.deepEqual(groupItem.worldPoint, { x: 820.5, y: -140.25 });
  assert.equal(groupItem.point, null);
  assert.equal(groupItem.anchorState, 'located', 'canvas.groups 容器不应误报 scene_missing');
  assert.equal(overviewItem.anchorState, 'located', ':overview 自由指令不应误报 scene_missing');
  assert.equal(pubComment['x-trust-domain'], 'public', 'syncDocumentWithAnnotations 必须显式继承顶层 x-trust-domain');

  const diags = validateDocument('changes', d2.data);
  assert.equal(diags.filter(d => d.level === 'error').length, 0);
});

test('[业务] #229 P1-3：scheduleAsyncCropCapture 缺失图形环境不画假图；attachAnchorCrop 同步补写 annotations.json', async t => {
  let called = false;
  scheduleAsyncCropCapture({
    getBoundingClientRect: () => ({ width: 100, height: 40 }),
  }, () => { called = true; });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(called, false, '非 DOM/缺失 Image/XMLSerializer 环境必须静默跳过绝不画假图');

  const env = await setupWorkspace(t);
  await writeFile(path.join(env.descDir, 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    items: [{
      id: 'note_crop_1',
      scene: 'order_list',
      text: '裁剪竞态测试标注',
      status: 'open',
      'x-anchor': {
        version: 2,
        anchorId: 'anc_1122334455667788',
        topology: { boardId: 'order_list', route: '/orders' },
        element: { selector: '.btn', tag: 'BUTTON', text: '提交', point: { x: 0.5, y: 0.5 } },
      },
    }],
  }, null, 2));

  const res = await mutateChangeSheetDrafts({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    expectedEtag: null,
    body: {
      op: 'attachAnchorCrop',
      projectId: env.projectId,
      anchorId: 'anc_1122334455667788',
      cropRef: { id: 'crop_race_001', mime: 'image/webp', w: 120, h: 64, bytes: 1024 },
    },
  });
  const annSaved = await read(path.join(env.descDir, 'annotations.json'));
  assert.equal(annSaved.data.items[0]['x-anchor'].cropRef?.id, 'crop_race_001', 'attachAnchorCrop 必须同步补写 annotations.json');
  const changeItem = res.data.items.find(i => i.annotationId === 'note_crop_1');
  assert.equal(changeItem.anchor?.cropRef?.id, 'crop_race_001');
});

test('[安全] #229 P1-4：非唯一 data-testid 降级、禁跳 [REDACTED] 软路由优先、只读 POST 放行与合成指针点击', async () => {
  // 1) installReplayWriteGuard 放行只读查询 POST，仍拦截 GraphQL mutation 与变更 PUT/DELETE
  const fetchCalls = [];
  const fakeWin = {
    location: { href: 'http://localhost/orders' },
    fetch: async (url, init) => { fetchCalls.push({ url, method: init?.method || 'GET' }); return { ok: true }; },
  };
  const g1 = installReplayWriteGuard(fakeWin);
  const g2 = installReplayWriteGuard(fakeWin); // 并发重入不丢原始引用
  await fakeWin.fetch('/api/search', { method: 'POST', body: '{}' });
  await fakeWin.fetch('/graphql', { method: 'POST', body: JSON.stringify({ query: '{ orders { id } }' }) });
  await assert.rejects(() => fakeWin.fetch('/graphql', { method: 'POST', body: JSON.stringify({ query: 'mutation { deleteOrder }' }) }), /回放禁写护栏/);
  await assert.rejects(() => fakeWin.fetch('/api/orders/1', { method: 'DELETE' }), /回放禁写护栏/);
  assert.equal(fetchCalls.length, 2);
  g1.release();
  // g2 仍存活，仍受保护
  await assert.rejects(() => fakeWin.fetch('/api/orders/1', { method: 'PUT' }), /回放禁写护栏/);
  g2.release();
  // 全部释放后恢复原始 fetch
  await fakeWin.fetch('/api/orders/1', { method: 'DELETE' });
  assert.equal(fetchCalls.length, 3);

  // 2) Bridge VM 测试：非唯一 data-testid 降级、禁跳 [REDACTED]、完整合成指针点击序列
  const bridgeSource = await readFile(new URL('../dist/bridge.js', import.meta.url), 'utf8');
  const origin = 'http://127.0.0.1:47631';
  const signals = [];
  const winListeners = new Map();
  const pointerEvents = [];
  const pushStates = [];
  let hardAssigns = 0;

  const dupCard1 = {
    tagName: 'BUTTON', localName: 'button', classList: ['card'], textContent: '卡片 A',
    getAttribute: k => (k === 'data-testid' ? 'order-card' : null),
    _selectors: ['[data-testid="order-card"]', 'button.card'],
    getBoundingClientRect: () => ({ left: 10, top: 10, right: 90, bottom: 40, width: 80, height: 30 }),
    dispatchEvent(ev) { pointerEvents.push(ev.type); },
    click() { pointerEvents.push('click'); },
  };
  const dupCard2 = {
    tagName: 'BUTTON', localName: 'button', classList: ['card'], textContent: '卡片 B',
    getAttribute: k => (k === 'data-testid' ? 'order-card' : null),
    _selectors: ['[data-testid="order-card"]', 'button.card'],
    getBoundingClientRect: () => ({ left: 10, top: 50, right: 90, bottom: 80, width: 80, height: 30 }),
    dispatchEvent(ev) { pointerEvents.push('b:' + ev.type); },
    click() { pointerEvents.push('b:click'); },
  };
  const elements = [dupCard1, dupCard2];
  const body = { tagName: 'BODY', localName: 'body', parentElement: null, children: elements, classList: [], isConnected: true, append() {}, getAttribute: () => null, hasAttribute: () => false, closest: () => null, getBoundingClientRect: () => ({ left: 0, top: 0, right: 390, bottom: 844, width: 390, height: 844 }) };
  for (const el of elements) {
    el.parentElement = body; el.isConnected = true; el.closest = () => null; el.hasAttribute = () => false;
    el.getClientRects = () => [1]; el.scrollIntoView = () => {}; el.scrollTo = () => {}; el.matches = () => false; el.contains = o => o === el;
  }

  const documentObj = {
    documentElement: { hasAttribute: () => false, setAttribute() {}, removeAttribute() {}, append() {}, style: { length: 0, item: () => '', getPropertyValue: () => '' }, scrollWidth: 390, scrollHeight: 844 },
    body, head: { append() {} }, title: '测试页',
    currentScript: { dataset: { miyooCanvasOrigin: origin, miyooBoard: 'order_board' } },
    querySelector: sel => elements.find(e => e._selectors.includes(sel)) ?? null,
    querySelectorAll: sel => elements.filter(e => e._selectors.includes(sel)),
    getElementsByTagName: tag => elements.filter(e => e.tagName === String(tag).toUpperCase()),
    elementsFromPoint: (x, y) => elements.filter(e => { const r = e.getBoundingClientRect(); return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom; }),
    elementFromPoint: (x, y) => elements.find(e => { const r = e.getBoundingClientRect(); return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom; }) ?? null,
    addEventListener() {}, removeEventListener() {},
    createElement: () => ({ attachShadow: () => ({ append() {} }), setAttribute() {}, style: {} }),
    styleSheets: [],
  };
  const location = { origin, href: origin + '/orders?token=secret', pathname: '/orders', search: '?token=secret', hash: '', assign() { hardAssigns += 1; } };
  const windowObj = {
    parent: { postMessage: msg => signals.push(msg) }, origin,
    innerWidth: 390, innerHeight: 844, scrollX: 0, scrollY: 0, devicePixelRatio: 1,
    location,
    history: { state: null, replaceState() {}, pushState(_s, _t, u) { pushStates.push(u); } },
    document: documentObj,
    scrollTo() {},
    addEventListener: (k, fn) => { const list = winListeners.get(k) ?? []; list.push(fn); winListeners.set(k, list); },
    removeEventListener() {},
    dispatchEvent() { return true; },
  };
  class FakeEvent { constructor(type) { this.type = type; } }
  runInNewContext(bridgeSource, {
    window: windowObj, document: documentObj, location, history: windowObj.history,
    PointerEvent: FakeEvent, MouseEvent: FakeEvent, PopStateEvent: FakeEvent, Event: FakeEvent,
    innerWidth: 390, innerHeight: 844, scrollX: 0, scrollY: 0, devicePixelRatio: 1,
    MutationObserver: class { observe() {} disconnect() {} }, ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 10)), clearTimeout, URL,
    CSS: { escape: s => String(s).replace(/([^\w-])/g, '\\$1'), supports: () => true },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', overflowX: 'visible', overflowY: 'visible', position: 'static', getPropertyValue: () => '' }),
  });

  const sendMsg = async data => {
    for (const fn of winListeners.get('message') ?? []) {
      await fn({ source: windowObj.parent, origin, data: { channel: 'miyoo-bridge/1', frameId: 'f1', token: 'tok', ...data } });
    }
  };
  const req = async (cmd, payload = {}) => {
    const id = `q-${signals.length + 1}`;
    await sendMsg({ type: 'request', id, cmd, payload });
    return signals.find(m => m.type === 'response' && m.id === id);
  };
  await sendMsg({ type: 'init' });

  // 非唯一 data-testid 不得作为顶层 testId
  const cap = await req('captureAnchor', { x: 20, y: 20 });
  assert.equal(cap.ok, true);
  assert.equal(cap.result.element.testId, null, '重复出现的 data-testid 不得写入顶层唯一 testId');

  // 回放：同路径带 [REDACTED] 绝不触发跳转，多同类兄弟按文本指纹精准命中 dupCard2，并派发完整合成指针事件序列
  const restoreRes = await req('restoreAnchorV2', {
    request: 1,
    trustDomain: 'local',
    anchor: {
      version: 2,
      topology: { boardId: 'order_board', route: '/orders?token=[REDACTED]' },
      trail: [{ kind: 'disclosure', route: '/orders', target: { css: '[data-testid="order-card"]', tag: 'BUTTON', text: '卡片 A', testId: 'order-card' }, replayable: true }],
      element: { selector: '[data-testid="order-card"]', tag: 'BUTTON', text: '卡片 B', testId: 'order-card' },
    },
  });
  assert.equal(restoreRes.ok, true);
  assert.equal(restoreRes.result.located, true);
  assert.equal(hardAssigns, 0, '同路径含 [REDACTED] 不得触发硬跳转');
  assert.deepEqual(pointerEvents, ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'], '回放点击必须派发完整合成指针序列');
});

test('[持久化] #229 P1-5：thread-store SQLite WAL 持久化、淘汰上限与历史 threads/*.json 透明迁移', async t => {
  const env = await setupWorkspace(t);
  const sid = 'orca_session_id:55555555-5555-4555-8555-555555555555';

  // 先预置一份历史遗留 threads/*.json（无 index.json），验证首次读取透明迁移吸纳进 SQLite
  const legacyThreadsDir = path.join(env.profileDir, 'threads');
  await mkdir(legacyThreadsDir, { recursive: true });
  await writeFile(path.join(legacyThreadsDir, 'turn_legacy_0.json'), JSON.stringify({
    turnId: 'turn_legacy_0',
    projectId: env.projectId,
    sessionId: sid,
    agentId: 'agent-idx',
    replyExcerpt: '遗留 JSON 轮次',
    createdAt: '2026-12-24T00:00:00.000Z',
  }, null, 2));

  const migrated = await listThreadTurns({ projectDir: env.projectDir, profileDir: env.profileDir, sessionId: sid });
  assert.deepEqual(migrated.map(x => x.turnId), ['turn_legacy_0'], '应自动透明吸纳遗留 threads/*.json');

  // 写入 5 轮，设置 maxTurns: 3 验证 SQLite 淘汰最旧轮次
  for (let i = 1; i <= 5; i += 1) {
    await saveThreadTurn({
      projectDir: env.projectDir,
      profileDir: env.profileDir,
      projectId: env.projectId,
      maxTurns: 3,
      turn: {
        turnId: `turn_idx_${i}`,
        sessionId: sid,
        agentId: 'agent-idx',
        replyExcerpt: `第 ${i} 轮回复`,
        createdAt: `2026-12-24T00:00:0${i}.000Z`,
      },
    });
  }

  const profileFiles = await readdir(env.profileDir);
  assert.ok(profileFiles.includes('runtime-ledger.sqlite'), '必须在 profileDir 建立 SQLite WAL 运行库');
  assert.equal(await readThreadTurn({ projectDir: env.projectDir, profileDir: env.profileDir, turnId: 'turn_idx_1' }), null);
  assert.equal(await readThreadTurn({ projectDir: env.projectDir, profileDir: env.profileDir, turnId: 'turn_idx_2' }), null);
  assert.ok(await readThreadTurn({ projectDir: env.projectDir, profileDir: env.profileDir, turnId: 'turn_idx_5' }));

  const listed = await listThreadTurns({ projectDir: env.projectDir, profileDir: env.profileDir, sessionId: sid });
  assert.deepEqual(listed.map(x => x.turnId), ['turn_idx_3', 'turn_idx_4', 'turn_idx_5']);
});
