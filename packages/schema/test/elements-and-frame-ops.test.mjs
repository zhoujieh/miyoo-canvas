import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyCascadeRemoveToDraft,
  applyRemoveElementToDraft,
  applyUpsertElementToDraft,
  buildBatchMutationDraft,
  buildScopedCanvasStateView,
  collectBatchMutationOps,
  realignBatchLayoutDraft,
} from '@miyoo/schema/canvas-mutations';
import { isFrameSource } from '@miyoo/schema/surface-model';

test('[schema] 自由元素 upsert_element / remove_element、cascade remove 与 batch/realign 全覆盖', () => {
  const draftCanvas = {
    schema: 'miyoo/0',
    groups: [{ id: 'scene-a', title: '场景 A', kind: 'free', nav: true }],
    pages: [],
    scenes: [{ id: 'board-1', parent: 'scene-a', source: { kind: 'placeholder' } }],
    links: [],
  };
  const draftLayout = { schema: 'miyoo/0', nodes: { 'board-1': { x: 0, y: 0 } } };

  // 1) 创建文本便签 + 更新 + 清理可选字段
  const addedText = applyUpsertElementToDraft({
    draftCanvas,
    draftLayout,
    args: {
      id: 'note-1',
      kind: 'text',
      scene: 'scene-a',
      text: '初始便签',
      fontSize: 18,
      color: '#333333',
      x: 100,
      y: 200,
      w: 240,
      h: 60,
    },
  });
  assert.equal(addedText.elementId, 'note-1');
  assert.equal(addedText.layoutMutated, true);
  assert.deepEqual(addedText.position, { x: 100, y: 200, w: 240, h: 60 });

  const updatedText = applyUpsertElementToDraft({
    draftCanvas,
    draftLayout,
    args: { elementId: 'note-1', text: '更新便签', scene: null, fontSize: null, color: null },
  });
  assert.equal(updatedText.element.text, '更新便签');
  assert.equal(updatedText.element.scene, undefined);
  assert.equal(updatedText.element.fontSize, undefined);
  assert.equal(updatedText.element.color, undefined);

  // 2) 创建图片参考贴图 + 更新 naturalWidth/naturalHeight 置 null
  const addedImg = applyUpsertElementToDraft({
    draftCanvas,
    draftLayout,
    args: {
      id: 'img-1',
      kind: 'image',
      parent: 'scene-a',
      src: 'assets/ref.png',
      alt: '参考图',
      naturalWidth: 800,
      naturalHeight: 600,
      x: 20,
      y: 30,
    },
  });
  assert.equal(addedImg.element.scene, 'scene-a');
  assert.equal(addedImg.element.src, 'assets/ref.png');
  const clearedImg = applyUpsertElementToDraft({
    draftCanvas,
    draftLayout,
    args: { id: 'img-1', alt: null, naturalWidth: null, naturalHeight: null },
  });
  assert.equal(clearedImg.element.alt, undefined);
  assert.equal(clearedImg.element.naturalWidth, undefined);

  // 3) 校验分支：非法 ID、ID 冲突、非法 kind/scene/text/fontSize/color/src/dim/坐标
  assert.throws(() => applyUpsertElementToDraft({ draftCanvas, draftLayout, args: { id: 'Bad-ID', kind: 'text', text: 'x' } }), /ID 无效/);
  assert.throws(() => applyUpsertElementToDraft({ draftCanvas, draftLayout, args: { id: 'board-1', kind: 'text', text: 'x' } }), /冲突/);
  assert.throws(() => applyUpsertElementToDraft({ draftCanvas, draftLayout, args: { id: 'el-bad-k', kind: 'video' } }), /text 或 image/);
  assert.throws(() => applyUpsertElementToDraft({ draftCanvas, draftLayout, args: { id: 'el-bad-s', kind: 'text', text: 'x', scene: '  ' } }), /scene/);
  assert.throws(() => applyUpsertElementToDraft({ draftCanvas, draftLayout, args: { id: 'el-bad-t', kind: 'text', text: 123 } }), /文本内容/);
  assert.throws(() => applyUpsertElementToDraft({ draftCanvas, draftLayout, args: { id: 'el-bad-f', kind: 'text', text: 'x', fontSize: 4 } }), /fontSize/);
  assert.throws(() => applyUpsertElementToDraft({ draftCanvas, draftLayout, args: { id: 'el-bad-c', kind: 'text', text: 'x', color: 123 } }), /color/);
  assert.throws(() => applyUpsertElementToDraft({ draftCanvas, draftLayout, args: { id: 'el-bad-src', kind: 'image', src: '' } }), /src/);
  assert.throws(() => applyUpsertElementToDraft({ draftCanvas, draftLayout, args: { id: 'el-bad-nw', kind: 'image', src: 'a.png', naturalWidth: 0 } }), /naturalWidth/);
  assert.throws(() => applyUpsertElementToDraft({ draftCanvas, draftLayout, args: { id: 'el-no-text', kind: 'text' } }), /缺少 text/);
  assert.throws(() => applyUpsertElementToDraft({ draftCanvas, draftLayout, args: { id: 'el-no-src', kind: 'image' } }), /缺少 src/);
  assert.throws(() => applyUpsertElementToDraft({ draftCanvas, draftLayout, args: { id: 'el-bad-x', kind: 'text', text: 'a', x: 'bad' } }), /有限数字/);
  assert.throws(() => applyUpsertElementToDraft({ draftCanvas, draftLayout, args: { id: 'el-bad-w', kind: 'text', text: 'a', w: 0 } }), /正数/);

  // 4) remove_element 与 applyCascadeRemoveToDraft(element)
  assert.throws(() => applyRemoveElementToDraft({ draftCanvas, draftLayout, args: {} }), /缺少 id/);
  assert.throws(() => applyRemoveElementToDraft({ draftCanvas, draftLayout, args: { id: 'missing-el' } }), /找不到/);
  const rem1 = applyRemoveElementToDraft({ draftCanvas, draftLayout, args: { id: 'note-1' } });
  assert.equal(rem1.elementId, 'note-1');
  assert.equal(rem1.layoutMutated, true);
  assert.equal(draftLayout.nodes['note-1'], undefined);

  const cascadeRem = applyCascadeRemoveToDraft({ draftCanvas, draftLayout, args: { id: 'img-1', targetType: 'element' } });
  assert.equal(cascadeRem.removedKind, 'elements');
  assert.deepEqual(cascadeRem.removedElementIds, ['img-1']);
  assert.equal(draftLayout.nodes['img-1'], undefined);

  // 5) batch_mutate 便捷 elements 数组 + ops remove_element + realignBatchLayoutDraft
  const batchOps = collectBatchMutationOps({
    elements: [
      { id: 'batch-note-1', kind: 'text', scene: 'scene-a', text: '批量便签', x: 50, y: 60, w: 200, h: 40 },
      { id: 'batch-note-2', kind: 'text', scene: 'scene-a', text: '待删便签', x: 80, y: 90 },
    ],
    ops: [{ tool: 'remove_element', args: { id: 'batch-note-2' } }],
  });
  const built = buildBatchMutationDraft({ priorCanvas: draftCanvas, priorLayout: draftLayout, ops: batchOps });
  assert.equal(built.applied.elements, 2);
  assert.equal(built.applied.removed, 1);
  assert.equal(built.draftCanvas.elements.length, 1);

  const realigned = realignBatchLayoutDraft({
    latestCanvas: built.draftCanvas,
    latestLayout: { schema: 'miyoo/0', nodes: { 'board-1': { x: 10, y: 10 } } },
    draft: built,
  });
  assert.deepEqual(realigned.draftLayout.nodes['batch-note-1'], { x: 50, y: 60, w: 200, h: 40 });
  assert.equal(realigned.draftLayout.nodes['batch-note-2'], undefined);
  assert.deepEqual(realigned.results.find(r => r.elementId === 'batch-note-1').position, { x: 50, y: 60, w: 200, h: 40 });
});

test('[schema] canvas-state-view 三态输出 elements/elementCount 与 isFrameSource 守卫', () => {
  const canvas = {
    schema: 'miyoo/0',
    title: '状态视图',
    groups: [
      { id: 'scene-1', title: '主场景', kind: 'free', nav: true },
      { id: 'sec-1', title: '子分组', kind: 'section', parent: 'scene-1' },
    ],
    pages: [],
    scenes: [
      { id: 'b-1', parent: 'sec-1', title: '页1', source: { kind: 'frame', frameId: 'frame-v1', path: 'frames/frame-v1.html' } },
    ],
    links: [],
    elements: [
      { id: 'el-txt', kind: 'text', scene: 'scene-1', text: '注释', fontSize: 16, color: '#222' },
      { id: 'el-img', kind: 'image', parent: 'sec-1', src: 'assets/a.png', alt: '图', naturalWidth: 100, naturalHeight: 50 },
      { id: 'el-global', kind: 'text', text: '顶层' },
    ],
  };
  const layout = { schema: 'miyoo/0', nodes: { 'el-txt': { x: 10, y: 20 } } };

  const sum = buildScopedCanvasStateView({ canvas, layout, scope: 'summary' });
  assert.equal(sum.elementCount, 3);

  const sceneView = buildScopedCanvasStateView({ canvas, layout, scope: 'scene', sceneId: 'scene-1' });
  assert.deepEqual(sceneView.elements.map(e => e.id), ['el-txt', 'el-img']);
  assert.deepEqual(sceneView.elements[0].position, { x: 10, y: 20 });
  assert.equal(sceneView.elements[1].position, null);

  const fullAll = buildScopedCanvasStateView({ canvas, layout, scope: 'full' });
  assert.equal(fullAll.elements.length, 3);
  assert.equal(fullAll.summary.elementCount, 3);

  const fullByScene = buildScopedCanvasStateView({ canvas, layout, scope: 'full', sceneId: 'scene-1' });
  assert.deepEqual(fullByScene.elements.map(e => e.id), ['el-txt', 'el-img']);

  const fullByBoard = buildScopedCanvasStateView({ canvas, layout, scope: 'full', boardId: 'b-1' });
  assert.deepEqual(fullByBoard.elements, []);

  assert.equal(isFrameSource({ kind: 'frame', frameId: 'frame-1' }), true);
  assert.equal(isFrameSource({ kind: 'url', url: 'https://example.com' }), false);
  assert.equal(isFrameSource(null), false);
});

test('[回归][P1] applyCascadeRemoveToDraft 级联删分组/页面同步清理归属 elements 及 layout.nodes', () => {
  const draftCanvas = {
    schema: 'miyoo/0',
    groups: [
      { id: 'sec-del', title: '待删分组', kind: 'section' },
      { id: 'sec-child', title: '子分组', kind: 'section', parent: 'sec-del' },
      { id: 'sec-keep', title: '保留分组', kind: 'section' },
    ],
    pages: [],
    scenes: [{ id: 'b-del', parent: 'sec-del', source: { kind: 'placeholder' } }],
    links: [],
    elements: [
      { id: 'el-by-scene', kind: 'text', scene: 'sec-del', text: '归属 scene' },
      { id: 'el-by-parent', kind: 'text', parent: 'sec-child', text: '归属子分组 parent' },
      { id: 'el-keep', kind: 'text', scene: 'sec-keep', text: '保留便签' },
    ],
  };
  const draftLayout = {
    schema: 'miyoo/0',
    nodes: {
      'sec-del': { x: 0, y: 0 },
      'sec-child': { x: 20, y: 20 },
      'b-del': { x: 40, y: 40 },
      'el-by-scene': { x: 10, y: 10 },
      'el-by-parent': { x: 30, y: 30 },
      'el-keep': { x: 500, y: 500 },
    },
  };
  const res = applyCascadeRemoveToDraft({ draftCanvas, draftLayout, args: { id: 'sec-del', targetType: 'group', cascade: true } });
  assert.deepEqual(res.removedElementIds.sort(), ['el-by-parent', 'el-by-scene']);
  assert.equal(res.removedNodeIds.has('el-by-scene'), true);
  assert.equal(res.removedNodeIds.has('el-by-parent'), true);
  assert.deepEqual(draftCanvas.elements.map(e => e.id), ['el-keep']);
  assert.equal(draftLayout.nodes['el-by-scene'], undefined);
  assert.equal(draftLayout.nodes['el-by-parent'], undefined);
  assert.deepEqual(draftLayout.nodes['el-keep'], { x: 500, y: 500 });
  assert.equal(res.layoutMutated, true);
});
