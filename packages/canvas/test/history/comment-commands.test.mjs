import test from 'node:test';
import assert from 'node:assert/strict';
import { createHistoryEngine } from '../../src/history/history-engine.mjs';
import {
  buildAnnotationHistoryCommand,
  isCommentDelivered,
  pruneDeliveredCommentCommands,
  recordAnnotationHistory,
} from '../../src/history/comment-commands.mjs';
import { createCapabilityGate, filterShortcutGroups } from '../../src/workspace/capabilities.mjs';

function createAnnotationHarness() {
  const state = {
    data: { annotations: { items: [] }, etags: { annotations: 'a1' } },
    sheetItems: new Map(),
  };
  let ver = 1;
  const patchDocument = async (name, body) => {
    assert.equal(name, 'annotations');
    const items = state.data.annotations.items;
    if (body.op === 'add') {
      items.push(structuredClone(body.item));
    } else if (body.op === 'restore') {
      items.splice(body.index ?? items.length, 0, structuredClone(body.item));
    } else if (body.op === 'delete') {
      const idx = items.findIndex(i => i.id === body.id);
      if (idx >= 0) items.splice(idx, 1);
    } else if (body.op === 'update') {
      const item = items.find(i => i.id === body.id);
      if (item) Object.assign(item, body.changes);
    } else if (body.op === 'reply') {
      const item = items.find(i => i.id === body.id);
      if (item) {
        item['x-replies'] ??= [];
        item['x-replies'].push(structuredClone(body.reply));
      }
    } else if (body.op === 'restoreReply') {
      const item = items.find(i => i.id === body.id);
      if (item) {
        item['x-replies'] ??= [];
        item['x-replies'].splice(body.index ?? item['x-replies'].length, 0, structuredClone(body.reply));
      }
    } else if (body.op === 'editReply') {
      const item = items.find(i => i.id === body.id);
      const reply = item?.['x-replies']?.find(r => r.id === body.replyId);
      if (reply) reply.text = body.text;
    } else if (body.op === 'deleteReply') {
      const item = items.find(i => i.id === body.id);
      const idx = item?.['x-replies']?.findIndex(r => r.id === body.replyId) ?? -1;
      if (idx >= 0) item['x-replies'].splice(idx, 1);
    }
    ver += 1;
    state.data.etags.annotations = `a${ver}`;
    return { ok: true, etag: state.data.etags.annotations, data: structuredClone(state.data.annotations) };
  };
  return { state, patchDocument };
}

test('[撤销] comment-commands：未派发评论新建/改字/回复/改删回复/标解决/删除全链路可逆', async () => {
  const { state, patchDocument } = createAnnotationHarness();
  const evicted = [];
  const engine = createHistoryEngine({
    getSnapshot: () => ({ data: state.data, etags: state.data.etags }),
    onEvict: entries => evicted.push(...entries),
  });
  const getSheetItem = id => state.sheetItems.get(id);

  const runOp = async body => {
    const beforeItems = structuredClone(state.data.annotations.items);
    const result = await patchDocument('annotations', body);
    recordAnnotationHistory({
      historyEngine: engine, body, result, beforeItems,
      sceneScopeId: 'scene-1', patchDocument, getSheetItem,
    });
  };

  // 1) 新建含语音附件评论
  const note = {
    id: 'a-1', scene: 'home', point: { x: 0.2, y: 0.3 }, text: '语音总结', status: 'open',
    'x-attachments': [{ id: 'media-voice-1', kind: 'audio', mime: 'audio/webm' }],
  };
  await runOp({ op: 'add', item: note });
  // 2) 修改评论正文
  await runOp({ op: 'update', id: 'a-1', changes: { text: '修改后正文' } });
  // 3) 新增回复
  await runOp({ op: 'reply', id: 'a-1', reply: { id: 'r-1', text: '首条回复', author: '我', createdAt: '2026-12-23T00:00:00Z' } });
  // 4) 编辑回复
  await runOp({ op: 'editReply', id: 'a-1', replyId: 'r-1', text: '编辑后回复' });
  // 5) 删除回复
  await runOp({ op: 'deleteReply', id: 'a-1', replyId: 'r-1' });
  // 6) 标为已解决
  await runOp({ op: 'update', id: 'a-1', changes: { status: 'resolved' } });
  // 7) 删除整条评论
  await runOp({ op: 'delete', id: 'a-1' });

  assert.equal(engine.getState().size, 7);
  assert.equal(state.data.annotations.items.length, 0);

  // 逐步撤销全部 7 步
  assert.equal((await engine.undo()).ok, true); // 恢复评论（含 status: resolved）
  assert.equal(state.data.annotations.items[0]?.status, 'resolved');

  assert.equal((await engine.undo()).ok, true); // 撤销标为已解决
  assert.equal(state.data.annotations.items[0]?.status, 'open');

  assert.equal((await engine.undo()).ok, true); // 撤销删除回复
  assert.equal(state.data.annotations.items[0]?.['x-replies']?.[0]?.text, '编辑后回复');

  assert.equal((await engine.undo()).ok, true); // 撤销编辑回复
  assert.equal(state.data.annotations.items[0]?.['x-replies']?.[0]?.text, '首条回复');

  assert.equal((await engine.undo()).ok, true); // 撤销新增回复
  assert.equal(state.data.annotations.items[0]?.['x-replies']?.length, 0);

  assert.equal((await engine.undo()).ok, true); // 撤销改字
  assert.equal(state.data.annotations.items[0]?.text, '语音总结');

  assert.equal((await engine.undo()).ok, true); // 撤销新建评论
  assert.equal(state.data.annotations.items.length, 0);

  // 重做第一步，确认语音附件仍完整
  assert.equal((await engine.redo()).ok, true);
  assert.equal(state.data.annotations.items[0]?.['x-attachments']?.[0]?.id, 'media-voice-1');
  assert.equal(evicted.length, 0);
});

test('[撤销] comment-commands：投递边界一刀切 → 已派发评论不入栈且派发时同步 pruneWhere 剔除', async () => {
  assert.equal(isCommentDelivered(null), false);
  assert.equal(isCommentDelivered({ status: 'pending', deliveredRevision: 0, activeBatchId: null }), false);
  assert.equal(isCommentDelivered({ status: 'pending', deliveredRevision: 1 }), true);
  assert.equal(isCommentDelivered({ status: 'pending', activeBatchId: 'batch-1' }), true);
  assert.equal(isCommentDelivered({ status: 'done', deliveredRevision: 0 }), true);

  const { state, patchDocument } = createAnnotationHarness();
  const evicted = [];
  const engine = createHistoryEngine({
    getSnapshot: () => ({ data: state.data, etags: state.data.etags }),
    onEvict: entries => evicted.push(...entries),
  });
  const getSheetItem = id => state.sheetItems.get(id);

  // 未派发评论 a-1 入栈
  const addBody = { op: 'add', item: { id: 'a-1', scene: 'home', point: { x: 0.1, y: 0.1 }, text: '待发', status: 'open' } };
  const addRes = await patchDocument('annotations', addBody);
  recordAnnotationHistory({ historyEngine: engine, body: addBody, result: addRes, beforeItems: [], patchDocument, getSheetItem });
  assert.equal(engine.getState().size, 1);

  // 派发给 Agent 后：pruneWhere 剔除 a-1 历史并触发 onEvict
  state.sheetItems.set('a-1', { id: 'comment:a-1', status: 'pending', activeBatchId: 'batch-9', deliveredRevision: 1 });
  const removed = pruneDeliveredCommentCommands(engine, { getSheetItem });
  assert.equal(removed.length, 1);
  assert.equal(engine.getState().size, 0);
  assert.equal(evicted.length, 1);

  // 已派发评论后续编辑不会再入栈
  const editBody = { op: 'update', id: 'a-1', changes: { text: '已派发后改字' } };
  const editRes = await patchDocument('annotations', editBody);
  recordAnnotationHistory({ historyEngine: engine, body: editBody, result: editRes, beforeItems: addRes.data.items, patchDocument, getSheetItem });
  assert.equal(engine.getState().size, 0);
});

test('[鉴权] 撤销/重做快捷键一览门控：覆盖公网评论者与场景数据角色，纯查看者仍隐藏', () => {
  const groups = [['编辑与撤销', [{ label: '撤销' }, { label: '重做' }, { label: '成组' }]]];
  const commenterGate = createCapabilityGate({ serverMode: 'public-review', capabilities: ['canvas:view', 'annotation:write'] });
  const scenarioGate = createCapabilityGate({ serverMode: 'local', capabilities: ['canvas:view', 'scenarios:manage'] });
  const viewerGate = createCapabilityGate({ serverMode: 'public-review', capabilities: ['canvas:view'] });
  assert.deepEqual(filterShortcutGroups(groups, commenterGate)[0][1].map(i => i.label), ['撤销', '重做']);
  assert.deepEqual(filterShortcutGroups(groups, scenarioGate)[0][1].map(i => i.label), ['撤销', '重做']);
  assert.equal(filterShortcutGroups(groups, viewerGate).length, 0);
});

test('[撤销] comment-commands：评论写入经 runAndPush 串行化 → 在途按 ⌘Z 等待落盘入栈后再撤销', async () => {
  const { state, patchDocument } = createAnnotationHarness();
  let releaseWrite;
  const gate = new Promise(resolve => { releaseWrite = resolve; });
  const order = [];
  const engine = createHistoryEngine({
    getSnapshot: () => ({ data: state.data, etags: state.data.etags }),
  });

  const writePromise = engine.runAndPush(async snapshot => {
    order.push('write:start');
    await gate;
    const beforeItems = snapshot?.data?.annotations?.items ?? [];
    const body = { op: 'add', item: { id: 'a-race', scene: 'home', point: { x: 0.3, y: 0.3 }, text: '在途评论', status: 'open' } };
    const result = await patchDocument('annotations', body);
    order.push('write:done');
    return {
      ok: true,
      command: buildAnnotationHistoryCommand({ body, result, beforeItems, patchDocument, getSheetItem: () => null }),
    };
  });

  const undoPromise = engine.undo().then(res => {
    order.push('undo:done');
    return res;
  });

  releaseWrite();
  const [writeRes, undoRes] = await Promise.all([writePromise, undoPromise]);
  assert.equal(writeRes.ok, true);
  assert.equal(undoRes.ok, true);
  assert.deepEqual(order, ['write:start', 'write:done', 'undo:done']);
  assert.equal(state.data.annotations.items.length, 0);
});
