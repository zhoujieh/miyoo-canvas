import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  LONG_CONVERSATION_TURN_THRESHOLD,
  bindGroupSession,
  getGroupSessionId,
  getGroupSessionIds,
  mergeAgentsWithSessions,
  readAgentSessions,
  recordSessionTurn,
  summarizeGroupSessions,
  upsertAgentSession,
} from '../src/domains/agents-host/agent-sessions.mjs';
import { createAskUserHub } from '../src/domains/collab/ask-user.mjs';
import { mutateChangeSheetDrafts, notifyChanges } from '../src/domains/changes/changes.mjs';
import { createOrcaDirectManager } from '../src/domains/agents-host/orca-direct.mjs';
import { projectIdFor } from '../src/domains/kernel/project-location.mjs';
import {
  MAX_RESUME_CAPSULE_CHARS,
  buildResumeCapsule,
  listThreadTurns,
  silentResumeOrcaSession,
} from '../src/domains/storage/thread-store.mjs';
import { formatWakeupBatchMessage } from '../src/domains/agents-host/wakeup-message.mjs';

async function createTempWorkspace() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'miyoo-v14-m2-')));
  const projectDir = path.join(root, 'proj');
  const descDir = path.join(projectDir, 'canvas');
  const profileDir = path.join(root, 'miyoo-home', 'projects', 'p1');
  await mkdir(descDir, { recursive: true });
  await mkdir(profileDir, { recursive: true });
  const projectId = projectIdFor(projectDir);
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: '测试项目',
    groups: [{ id: 'orders', title: '订单场景', nav: true }],
    scenes: [
      { id: 'order_list', title: '订单列表', parent: 'orders', source: { kind: 'url', url: '/orders' } },
    ],
  }, null, 2));
  await writeFile(path.join(descDir, 'annotations.json'), JSON.stringify({ schema: 'miyoo/0', items: [] }, null, 2));
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: 'miyoo/0',
    projectId,
    name: '订单工作台',
  }, null, 2));
  return { root, projectDir, descDir, profileDir, projectId };
}

test('[业务] 场景会话数组化无损兼容旧字符串，支持按需并行新增/切换与长对话温和提醒（绝不强切）', async () => {
  const { root, projectDir, profileDir, projectId } = await createTempWorkspace();
  const sid1 = 'orca_session_id:11111111-1111-4111-8111-111111111111';
  const sid2 = 'orca_session_id:22222222-2222-4222-8222-222222222222';
  try {
    // 写入旧版单字符串格式 groups[groupId] = sid1
    await writeFile(path.join(profileDir, 'agent-sessions.json'), JSON.stringify({
      schema: 'miyoo/0',
      projectId,
      sessions: {
        [sid1]: { sessionId: sid1, agentId: 'orca-1111', origin: 'canvas', provider: 'claude', label: '主热会话' },
      },
      groups: { orders: sid1 },
      protocolSent: {},
    }, null, 2));

    const loaded = await readAgentSessions({ projectDir, profileDir, projectId });
    assert.equal(getGroupSessionId(loaded, 'orders'), sid1);
    assert.deepEqual(getGroupSessionIds(loaded, 'orders'), [sid1]);

    // 登记第 2 个并行会话并以 mode: 'add' 加入同一场景（不踢掉 sid1）
    await upsertAgentSession({
      projectDir,
      profileDir,
      projectId,
      session: { sessionId: sid2, agentId: 'orca-2222', origin: 'canvas', provider: 'codex', label: '并行会话' },
    });
    const added = await bindGroupSession({
      projectDir,
      profileDir,
      projectId,
      groupId: 'orders',
      sessionId: sid2,
      mode: 'add',
    });
    assert.equal(getGroupSessionId(added, 'orders'), sid2);
    assert.deepEqual(getGroupSessionIds(added, 'orders'), [sid1, sid2]);

    // 切回 sid1
    const switched = await bindGroupSession({
      projectDir,
      profileDir,
      projectId,
      groupId: 'orders',
      sessionId: sid1,
      mode: 'switch',
    });
    assert.equal(getGroupSessionId(switched, 'orders'), sid1);
    assert.deepEqual(getGroupSessionIds(switched, 'orders'), [sid1, sid2]);

    const summary = summarizeGroupSessions(switched);
    assert.deepEqual(summary.orders, { activeAgentId: 'orca-1111', agentIds: ['orca-1111', 'orca-2222'] });

    // 长对话仅返回温和提醒标志，绝不强行切会话
    let latestDoc = switched;
    for (let i = 0; i < LONG_CONVERSATION_TURN_THRESHOLD; i += 1) {
      latestDoc = await recordSessionTurn({ projectDir, profileDir, projectId, sessionId: sid1, addedTokens: 100 });
    }
    const merged = mergeAgentsWithSessions({ sessionDoc: latestDoc, includeSessionId: false });
    const primary = merged.find(a => a.agentId === 'orca-1111');
    assert.equal(primary.longConversationHint, true);
    assert.equal(getGroupSessionId(latestDoc, 'orders'), sid1, '长对话绝不能强行切换当前活跃会话');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('[核心] 10 秒连发 3 钉 A/B/C 进同一热会话：FIFO 串行 + (cursorBefore..latest] 游标切片 100% 独立归因零串台', async () => {
  const { root, projectDir, descDir, profileDir, projectId } = await createTempWorkspace();
  const hotSid = 'orca_session_id:33333333-3333-4333-8333-333333333333';
  const directManager = createOrcaDirectManager();
  try {
    await upsertAgentSession({
      projectDir,
      profileDir,
      projectId,
      session: { sessionId: hotSid, agentId: 'orca-hot', origin: 'canvas', provider: 'claude', label: '订单热会话' },
      bindGroupId: 'orders',
    });

    // 创建 A / B / C 三枚 kind: 'prompt' 钉子
    const draftA = await mutateChangeSheetDrafts({
      projectDir,
      profileDir,
      expectedEtag: null,
      body: {
        op: 'upsertPrompt',
        id: 'pin_a',
        projectId,
        sceneId: 'order_list',
        text: '调整按钮 A 圆角为 12px',
        selector: 'button.btn-a',
        skills: ['astryx'],
      },
    });
    const draftB = await mutateChangeSheetDrafts({
      projectDir,
      profileDir,
      expectedEtag: draftA.etag,
      body: {
        op: 'upsertPrompt',
        id: 'pin_b',
        projectId,
        sceneId: 'order_list',
        text: '修改标题 B 字体加粗',
        selector: 'h2.title-b',
      },
    });
    await mutateChangeSheetDrafts({
      projectDir,
      profileDir,
      expectedEtag: draftB.etag,
      body: {
        op: 'upsertPrompt',
        id: 'pin_c',
        projectId,
        sceneId: 'order_list',
        text: '隐藏卡片 C 的多余分割线',
        selector: 'div.card-c',
      },
    });

    // 模拟真实 Orca 会话消息流（含历史旧消息，验证切片绝不串入历史消息或其他钉子回复）
    const sessionMessages = [
      { id: 'm0', role: 'user', kind: 'message', text: '历史旧消息' },
      { id: 'm1', role: 'assistant', kind: 'message', text: '历史旧回复（绝不能串台）' },
    ];
    const sendOrder = [];
    const reqReplies = new Map();
    let reqSeq = 0;

    const fakeAdapter = {
      name: 'orca',
      defaultHost: 'orca',
      canSend: true,
      canInspectTarget: false,
      canWaitForRequest: true,
      canReadSession: true,
      hasTargetAddress: r => Boolean(r?.sessionId),
      getTargetCacheKey: r => r?.sessionId ?? null,
      buildReceiptTarget: r => ({ host: 'orca', sessionId: r.sessionId, targetAddress: r.sessionId }),
      matchesDeliveryReceipt: () => true,
      resolveConnectedTarget: a => ({ ok: true, ...a, host: 'orca', targetAddress: a.sessionId }),
      extractOwnerAgentIds: () => [],
      async sendToTarget(_routing, { text }) {
        reqSeq += 1;
        const reqId = `req_${reqSeq}`;
        const label = text.includes('按钮 A') ? 'A' : (text.includes('标题 B') ? 'B' : 'C');
        sendOrder.push(label);
        sessionMessages.push({ id: `u_${reqSeq}`, role: 'user', kind: 'message', text });
        reqReplies.set(reqId, label);
        return { ok: true, requestId: reqId };
      },
      async waitForRequest({ requestId }) {
        await new Promise(r => setTimeout(r, 25));
        const label = reqReplies.get(requestId);
        sessionMessages.push({
          id: `a_${requestId}`,
          role: 'assistant',
          kind: 'message',
          text: `已完成钉子 ${label} 的独立修改`,
        });
        return { ok: true, state: 'done', outcome: 'success' };
      },
      async readSession() {
        return { ok: true, entries: sessionMessages.map(m => ({ ...m })), raw: { entries: sessionMessages.map(m => ({ ...m })) } };
      },
    };

    const connectedAgents = [{
      agentId: 'orca-hot',
      sessionId: hotSid,
      name: '订单热会话',
      connectionMode: 'orca-direct',
      hasMiyooMcp: false,
    }];

    // 10 秒内连续直发 A、B、C 三枚钉子到同一个正在运行的热会话（A 仍在 wait 中时 B、C 立即入队）
    const resA = await notifyChanges({ projectDir, profileDir, body: { projectId, itemIds: ['pin_a'] }, hostAdapter: fakeAdapter, connectedAgents, directManager });
    const resB = await notifyChanges({ projectDir, profileDir, body: { projectId, itemIds: ['pin_b'] }, hostAdapter: fakeAdapter, connectedAgents, directManager });
    const resC = await notifyChanges({ projectDir, profileDir, body: { projectId, itemIds: ['pin_c'] }, hostAdapter: fakeAdapter, connectedAgents, directManager });
    assert.equal(resA.ok, true);
    assert.equal(resB.ok, true);
    assert.equal(resC.ok, true);

    await directManager.waitForIdle();

    // 1) 严格 FIFO 串行执行，不吞单
    assert.deepEqual(sendOrder, ['A', 'B', 'C']);

    // 2) 检查 changes.json 3 枚钉子 100% 独立归因零串台
    const rawChanges = JSON.parse(await (await import('node:fs/promises')).readFile(path.join(descDir, 'changes.json'), 'utf8'));
    const byId = new Map(rawChanges.items.map(it => [it.id, it]));
    assert.equal(byId.get('pin_a').status, 'replied');
    assert.equal(byId.get('pin_b').status, 'replied');
    assert.equal(byId.get('pin_c').status, 'replied');
    assert.equal(byId.get('pin_a').agentReplyExcerpt, '已完成钉子 A 的独立修改');
    assert.equal(byId.get('pin_b').agentReplyExcerpt, '已完成钉子 B 的独立修改');
    assert.equal(byId.get('pin_c').agentReplyExcerpt, '已完成钉子 C 的独立修改');
    assert.equal(new Set([byId.get('pin_a').turnId, byId.get('pin_b').turnId, byId.get('pin_c').turnId]).size, 3);

    // 3) 归档文件存放在 ~/.miyoo/projects/<id>/threads/，绝不污染 canvas/
    const archivedTurns = await listThreadTurns({ projectDir, profileDir, sessionId: hotSid });
    assert.equal(archivedTurns.length, 3);
    const canvasEntries = await readdir(descDir);
    assert.equal(canvasEntries.includes('threads'), false, 'threads 归档绝不能进入项目 canvas/ 目录');
  } finally {
    directManager.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('[业务] Orca 关标签页后台无感续跑：不传 --focus、注入 <= 1000 tokens 胶囊并原子更新映射', async () => {
  const { root, projectDir, profileDir, projectId } = await createTempWorkspace();
  const oldSid = 'orca_session_id:44444444-4444-4444-8444-444444444444';
  const newSid = 'orca_session_id:55555555-5555-4555-8555-555555555555';
  try {
    await upsertAgentSession({
      projectDir,
      profileDir,
      projectId,
      session: {
        sessionId: oldSid,
        agentId: 'orca-old',
        origin: 'canvas',
        provider: 'claude',
        model: 'claude-sonnet-4-6',
        effort: 'high',
        worktree: projectDir,
        label: 'MiYoo · 订单场景',
      },
      bindGroupId: 'orders',
    });

    let capturedLaunchOpts = null;
    const adapter = {
      async launchSession(opts) {
        capturedLaunchOpts = opts;
        return { ok: true, sessionId: newSid, agentId: 'orca-new', requestId: 'req_resumed_1' };
      },
    };

    const docBefore = await readAgentSessions({ projectDir, profileDir, projectId });
    const resumed = await silentResumeOrcaSession({
      adapter,
      projectDir,
      profileDir,
      projectId,
      oldSession: docBefore.sessions[oldSid],
      recentTurns: [{ replyExcerpt: '上一轮已完成列表卡片圆角调整' }],
      pendingItems: [{ sceneId: 'order_list', text: '继续优化筛选栏间距' }],
      promptText: '请继续完成筛选栏间距',
    });

    assert.equal(resumed.ok, true);
    assert.equal(resumed.sessionId, newSid);
    assert.equal(capturedLaunchOpts.focus, false, '后台无感续跑严禁传 focus: true');
    assert.equal(capturedLaunchOpts.model, 'claude-sonnet-4-6');
    assert.equal(capturedLaunchOpts.effort, 'high');
    assert.ok(resumed.capsule.length <= MAX_RESUME_CAPSULE_CHARS);
    assert.ok(buildResumeCapsule({ pendingItems: Array.from({ length: 20 }, (_, i) => ({ sceneId: 's', text: 'x'.repeat(500) + i })) }).length <= MAX_RESUME_CAPSULE_CHARS);

    const docAfter = await readAgentSessions({ projectDir, profileDir, projectId });
    assert.equal(docAfter.sessions[oldSid], undefined);
    assert.equal(getGroupSessionId(docAfter, 'orders'), newSid);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('[业务] miyoo_ask_user 拍板选项卡片 SSE 推送、回答回报与超时保护 + 唤醒信封能力头/去重/骨架引导', async () => {
  const events = [];
  const hub = createAskUserHub({ broadcast: ev => events.push(ev), defaultTimeoutMs: 5000 });
  try {
    const waitPromise = hub.ask({
      question: '商品列表卡片采用哪种排版？',
      options: [
        { id: 'grid', label: '双列瀑布流', description: '适合图片为主' },
        { id: 'list', label: '单列详情卡', description: '适合参数展示' },
      ],
      boardId: 'order_list',
      anchorId: 'anc_1234567890abcdef',
    });
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'created');
    const askId = events[0].ask.askId;
    assert.equal(hub.listPending().length, 1);

    const ansRes = hub.answer(askId, { selectedIds: ['grid'], customText: '间距 12px' });
    assert.equal(ansRes.ok, true);
    const resolved = await waitPromise;
    assert.equal(resolved.ok, true);
    assert.deepEqual(resolved.selectedIds, ['grid']);
    assert.deepEqual(resolved.selectedLabels, ['双列瀑布流']);
    assert.equal(resolved.customText, '间距 12px');

    // 超时保护
    const timeoutRes = await hub.ask({
      question: '超时测试',
      options: [{ label: '选项 A' }],
      timeoutMs: 1000,
    });
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.status, 'timeout');

    // 公网 403
    const publicRes = await hub.handleRoute({ method: 'GET', headers: {} }, '/api/ask-user', 'http://localhost:47631', { isPublicReview: true });
    assert.equal(publicRes.status, 403);
  } finally {
    hub.close();
  }

  // 唤醒信封能力透传 + 锚点精华增量去重 + 批量骨架引导
  const msg = formatWakeupBatchMessage({
    projectName: '电商后台',
    connectionMode: 'orca-direct',
    skills: ['astryx', 'bad skill!'],
    preferredMcps: ['figma', '../hack'],
    frozenItems: [
      {
        id: 'p1',
        kind: 'prompt',
        sceneId: 'order_list',
        sceneTitle: '订单列表',
        text: '新建结算与退款两个页面流程',
        anchorId: 'anc_aaaaaaaaaaaaaaaa',
        anchor: {
          anchorId: 'anc_aaaaaaaaaaaaaaaa',
          topology: { frames: [{ selector: 'iframe#main', route: '/orders' }] },
          element: { semanticClasses: ['order-card'] },
          sourceHint: { framework: 'react', components: ['OrderList'], file: 'src/OrderList.tsx', line: 22 },
        },
      },
      {
        id: 'p2',
        kind: 'prompt',
        sceneId: 'order_list',
        sceneTitle: '订单列表',
        text: '同元素再调一下阴影',
        anchorId: 'anc_aaaaaaaaaaaaaaaa',
        anchor: { anchorId: 'anc_aaaaaaaaaaaaaaaa' },
      },
    ],
  });
  assert.match(msg, /优先使用已启用 Skill：astryx/);
  assert.doesNotMatch(msg, /bad skill/);
  assert.match(msg, /优先调用已配 MCP：figma/);
  assert.doesNotMatch(msg, /\.\.\/hack/);
  assert.match(msg, /src\/OrderList\.tsx:22/);
  assert.match(msg, /\[同锚点 anc_aaaaaaaaaaaaaaaa\]/);
  assert.match(msg, /miyoo_plan_boards/);
  assert.match(msg, /真实路由/);
  assert.match(msg, /假\s*\.html/);
  assert.match(msg, /miyoo_upsert_mock/);
  assert.match(msg, /miyoo_record_mock/);
  assert.match(msg, /row:\s*0/);
  assert.match(msg, /branchOf/);
});
