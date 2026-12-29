import assert from 'node:assert/strict';
import test from 'node:test';
import { createCompanionStreamStore } from '../../src/agents/companion-stream-store.mjs';

test('[业务] companion-stream-store：rAF 合批高频流式增量，单帧多次写入仅通知订阅者 1 次', () => {
  const scheduled = [];
  const store = createCompanionStreamStore({
    scheduleFrame: cb => {
      scheduled.push(cb);
      return scheduled.length;
    },
    cancelFrame: () => {},
  });

  let notifications = 0;
  const unsubscribe = store.subscribe(() => {
    notifications += 1;
  });

  // 同一帧连推 5 段流式增量
  store.pushStreamDelta('turn_1', { delta: '正在' });
  store.pushStreamDelta('turn_1', { delta: '修改' });
  store.pushStreamDelta('turn_1', { delta: '按钮圆角', progress: '编辑 Button.jsx' });
  store.pushStreamDelta('turn_1', { delta: '…' });
  assert.equal(scheduled.length, 1);
  assert.equal(notifications, 0);

  // 触发唯一 1 次 rAF 刷新
  scheduled[0]();
  assert.equal(notifications, 1);
  assert.equal(store.getSnapshot().streamingByTurn.turn_1.text, '正在修改按钮圆角…');
  assert.equal(store.getSnapshot().streamingByTurn.turn_1.progress, '编辑 Button.jsx');

  store.clearStreamTurn('turn_1');
  assert.equal(store.getSnapshot().streamingByTurn.turn_1, undefined);
  unsubscribe();
});

test('[业务] companion-stream-store：miyoo_ask_user SSE 拍板队列状态流转与回传提交', async () => {
  const calls = [];
  const store = createCompanionStreamStore({
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        json: async () => ({
          ok: true,
          status: 'answered',
          askId: 'ask_demo1234',
          selectedIds: ['opt_1'],
          selectedLabels: ['圆角 12px'],
          customText: null,
          answeredAt: '2026-12-23T12:00:00.000Z',
        }),
      };
    },
    urlBuilder: p => p,
    headerBuilder: h => ({ ...h, 'X-Miyoo-Page-Token': 'test-token' }),
  });

  store.applyAskUserEvent({
    type: 'created',
    ask: {
      askId: 'ask_demo1234',
      question: '请选择主按钮圆角方案',
      options: [
        { id: 'opt_1', label: '圆角 12px', description: '偏柔和' },
        { id: 'opt_2', label: '圆角 6px', description: '偏利落' },
      ],
      multiSelect: false,
      allowCustom: true,
      boardId: 'b-home',
      turnId: 'turn_1',
    },
  });
  assert.equal(store.getSnapshot().askUserQueue.length, 1);
  assert.equal(store.getSnapshot().askUserQueue[0].status, 'pending');

  const res = await store.submitAskUserAnswer('ask_demo1234', { selectedIds: ['opt_1'] });
  assert.equal(res.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/ask-user/ask_demo1234/answer');
  assert.equal(calls[0].init.headers['X-Miyoo-Page-Token'], 'test-token');
  assert.equal(store.getSnapshot().askUserQueue[0].status, 'answered');
  assert.deepEqual(store.getSnapshot().askUserQueue[0].selectedLabels, ['圆角 12px']);

  // 超时事件处理
  store.applyAskUserEvent({
    type: 'created',
    ask: { askId: 'ask_timeout1', question: '确认删除？', options: [{ id: 'opt_1', label: '是' }] },
  });
  store.applyAskUserEvent({ type: 'expired', askId: 'ask_timeout1' });
  const expired = store.getSnapshot().askUserQueue.find(item => item.askId === 'ask_timeout1');
  assert.equal(expired.status, 'expired');
});

test('[业务] companion-stream-store：能力清单预热缓存与公网评审模式严格禁发探测请求', async () => {
  let fetchCount = 0;
  const store = createCompanionStreamStore({
    fetchImpl: async url => {
      fetchCount += 1;
      if (url.startsWith('/api/agent-capabilities')) {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            skills: [{ id: 'design-review', name: '设计走查', description: '检查间距与对齐' }],
            mcps: [{ id: 'figma', scope: 'project', transport: 'http' }],
            warnings: [],
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          ok: true,
          turns: [{ turnId: 'turn_99', replyExcerpt: '已完成圆角调整', createdAt: '2026-12-23T10:00:00.000Z' }],
        }),
      };
    },
    urlBuilder: p => p,
    headerBuilder: h => h,
  });

  // 公网评审模式严格不发起 /api/agent-capabilities 或 /api/threads 请求
  await store.prewarmCapabilities({ isPublicReview: true });
  await store.loadSceneThreads({ sceneId: 'scene-1', isPublicReview: true });
  assert.equal(fetchCount, 0);

  // 本地模式预热并命中缓存（二次调用不重复请求）
  const caps1 = await store.prewarmCapabilities({ isPublicReview: false });
  assert.equal(fetchCount, 1);
  assert.equal(caps1.skills.length, 1);
  assert.equal(caps1.mcps[0].id, 'figma');

  const caps2 = await store.prewarmCapabilities({ isPublicReview: false });
  assert.equal(fetchCount, 1);
  assert.equal(caps2.loaded, true);

  // 加载场景对话归档
  const turns = await store.loadSceneThreads({ sceneId: 'scene-1', sessionId: 'sess-1' });
  assert.equal(fetchCount, 2);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].turnId, 'turn_99');
});

test('[业务] companion-stream-store：SSE 终态丢失后快照同步退出转圈，且残留 rAF 流增量不会复活终态轮次', async () => {
  const scheduled = [];
  const store = createCompanionStreamStore({
    scheduleFrame: cb => {
      scheduled.push(cb);
      return scheduled.length;
    },
    cancelFrame: () => {},
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        ok: true,
        turn: {
          turnId: 'turn_stuck',
          status: 'replied',
          replyExcerpt: '已按要求修改完成',
          createdAt: '2026-12-25T10:00:00.000Z',
        },
      }),
    }),
    urlBuilder: p => p,
    headerBuilder: h => h,
  });

  // 1) 模拟收到 streaming 增量后 SSE 终态事件丢失
  store.applyThreadStreamEvent({
    turnId: 'turn_stuck',
    sceneGroupId: 'scene-1',
    status: 'streaming',
    text: '正在生成…',
  });
  scheduled.shift()?.();
  assert.equal(store.getSnapshot().streamingByTurn.turn_stuck?.status, 'streaming');

  // 2) 通过快照同步（loadSceneThreads）拿到 replied 终态，立即清理 streamingByTurn
  await store.loadSceneThreads({ sceneId: 'scene-1', turnId: 'turn_stuck' });
  assert.equal(store.getSnapshot().streamingByTurn.turn_stuck, undefined);
  assert.equal(store.getSnapshot().turnsByScene['scene-1'][0].status, 'replied');
  assert.equal(store.getSnapshot().turnsByScene['scene-1'][0].replyExcerpt, '已按要求修改完成');

  // 3) 即使随后又到达滞后的 streaming rAF 增量，flushPendingStream 也绝不复活已终态轮次
  store.pushStreamDelta('turn_stuck', { replaceText: '滞后的旧流', status: 'streaming' });
  scheduled.shift()?.();
  assert.equal(store.getSnapshot().streamingByTurn.turn_stuck, undefined);

  // 4) applyThreadStreamEvent 收到 delivery_failed 等扩展终态同样直接清理
  store.pushStreamDelta('turn_fail', { replaceText: '发送中', status: 'streaming' });
  scheduled.shift()?.();
  assert.equal(store.getSnapshot().streamingByTurn.turn_fail?.status, 'streaming');
  store.applyThreadStreamEvent({ turnId: 'turn_fail', sceneGroupId: 'scene-1', status: 'delivery_failed', text: '投递失败' });
  assert.equal(store.getSnapshot().streamingByTurn.turn_fail, undefined);
});

test('[业务] companion-stream-store (#330)：收到仅含助手增量的 delta 时保留既有用户气泡并同步多行正文', () => {
  const store = createCompanionStreamStore({
    scheduleFrame: cb => { cb(); return 1; },
    cancelFrame: () => {},
  });

  // 初始 running 轮次包含用户消息气泡
  store.upsertSceneTurns('scene-md', [{
    turnId: 'turn_md_1',
    status: 'running',
    replyExcerpt: '',
    messages: [{ id: 'u-1', role: 'user', kind: 'message', text: '总结一下改动' }],
    createdAt: '2026-12-29T00:00:00.000Z',
  }]);

  // 1) 流式 delta 仅含助手增量，不得覆盖丢失用户气泡
  const streamingMd = '结论如下：\n\n- **第一点**：保留换行\n- **第二点**：对齐排版';
  store.applyThreadStreamEvent({
    turnId: 'turn_md_1',
    sceneGroupId: 'scene-md',
    status: 'streaming',
    text: streamingMd,
    delta: [{ id: 'a-1', role: 'assistant', kind: 'message', text: '- **第一点**：保留换行' }],
  });

  let turn = store.getSnapshot().turnsByScene['scene-md'][0];
  assert.equal(turn.messages.filter(m => m.role === 'user').length, 1, '不得丢失既有用户消息气泡');
  assert.equal(turn.messages.find(m => m.role === 'user').text, '总结一下改动');
  assert.equal(turn.messages.find(m => m.role === 'assistant').text, streamingMd, '助手消息须同步完整多行正文');

  // 2) 终态未携带 delta 时仍保留用户气泡并更新完整多行助手正文
  const finalMd = `${streamingMd}\n- **第三点**：\`code\``;
  store.applyThreadStreamEvent({
    turnId: 'turn_md_1',
    sceneGroupId: 'scene-md',
    status: 'replied',
    text: finalMd,
  });

  turn = store.getSnapshot().turnsByScene['scene-md'][0];
  assert.equal(turn.messages.filter(m => m.role === 'user').length, 1, '终态后仍须保留用户消息气泡');
  assert.equal(turn.messages.find(m => m.role === 'assistant').text, finalMd);
});
