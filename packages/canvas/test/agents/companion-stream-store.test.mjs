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
