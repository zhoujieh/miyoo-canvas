import assert from 'node:assert/strict';
import test from 'node:test';
import { createSceneModel, overviewId } from '../../src/workspace/scene-model.mjs';
import { resolveNextSelectedBoardIds } from '../../src/workspace/selection-mode-model.mjs';
import {
  resolveMarqueeHits,
  sectionsInMarquee,
} from '../../src/canvas/board-selection.mjs';
import {
  collectSectionSnapPeers,
  mergeSectionPreview,
  planMultiSectionMove,
  resolveEnterSectionBoards,
} from '../../src/canvas/section-model.mjs';
import { setBoardMove } from '../../src/canvas/canvas-guides.mjs';

function makeTwoSectionModel() {
  const canvas = {
    defaults: { device: { w: 200, h: 300 } },
    groups: [
      { id: 'sec-a', title: '分组 A', kind: 'section', nav: false },
      { id: 'sec-b', title: '分组 B', kind: 'section', nav: false },
      { id: 'sec-empty', title: '空分组', kind: 'section', nav: false },
    ],
    pages: [{ id: 'page-b', title: 'B 子页', parent: 'sec-b' }],
    scenes: [
      { id: 'a1', parent: 'sec-a' },
      { id: 'a2', parent: 'sec-a' },
      { id: 'b1', parent: 'page-b' },
      { id: 'free-1' },
    ],
  };
  const layout = {
    nodes: {
      'sec-a': { x: 100, y: 100, w: 700, h: 500 },
      a1: { x: 100, y: 100 },
      a2: { x: 400, y: 100 },
      'sec-b': { x: 1000, y: 100, w: 500, h: 500 },
      'page-b': { x: 100, y: 100 },
      b1: { x: 0, y: 0 },
      'sec-empty': { x: 1700, y: 100, w: 480, h: 360 },
      'free-1': { x: 100, y: 800 },
    },
  };
  return { canvas, layout, model: createSceneModel(canvas, layout, {}) };
}

test('[业务] resolveMarqueeHits：外部框选命中 Section 时仅选 Section 不混选内部画板，内部框选仅选子画板', () => {
  const { model } = makeTwoSectionModel();
  const scene = model.scene(overviewId);

  // 1) 从画布空白处起拉框选覆盖 sec-a 与 sec-b：只返回两个 Section，不混入 a1/a2/b1
  const outerHits = resolveMarqueeHits({
    startWorld: { x: 20, y: 20 },
    worldRect: { left: 20, top: 20, right: 1200, bottom: 550 },
    boards: scene.boards,
    captions: scene.captions,
    elementIds: [],
  });
  assert.deepEqual(outerHits, ['sec-a', 'sec-b']);
  assert.deepEqual(
    sectionsInMarquee(scene.captions, { left: 20, top: 20, right: 1200, bottom: 550 }),
    ['sec-a', 'sec-b'],
  );

  // 2) 从画布空白处起拉仅框选散落自由画板（未碰到任何 Section）：正常命中自由画板
  const freeHits = resolveMarqueeHits({
    startWorld: { x: 50, y: 760 },
    worldRect: { left: 50, top: 760, right: 350, bottom: 1150 },
    boards: scene.boards,
    captions: scene.captions,
    elementIds: ['el-1'],
  });
  assert.deepEqual(freeHits, ['free-1', 'el-1']);

  // 3) 起拉点位于 sec-a 内部空白处：仅框选内部画板，不选中外层 sec-a
  const innerHits = resolveMarqueeHits({
    startWorld: { x: 120, y: 120 },
    worldRect: { left: 120, top: 120, right: 750, bottom: 560 },
    boards: scene.boards,
    captions: scene.captions,
    elementIds: [],
  });
  assert.deepEqual(innerHits, ['a1', 'a2']);
});

test('[业务] Shift+点击 Section 支持多个 Section 加选与反选', () => {
  let selected = resolveNextSelectedBoardIds('sec-a', { currentSelectedIds: [], mode: 'preview', shiftKey: false });
  assert.deepEqual(selected, ['sec-a']);

  selected = resolveNextSelectedBoardIds('sec-b', { currentSelectedIds: selected, mode: 'preview', shiftKey: true });
  assert.deepEqual(selected, ['sec-a', 'sec-b']);

  selected = resolveNextSelectedBoardIds('sec-a', { currentSelectedIds: selected, mode: 'preview', shiftKey: true });
  assert.deepEqual(selected, ['sec-b']);
});

test('[撤销] 多选 Section 整体拖动同步预览、排除互吸并支持单次原子写入与 ⌘Z 撤销', () => {
  const { layout, model } = makeTwoSectionModel();
  const scene = model.scene(overviewId);
  const secA = model.sections.get('sec-a');
  const secB = model.sections.get('sec-b');

  // 磁吸参考矩形应排除全部参与拖动的 Section 及其内部画板
  const peers = collectSectionSnapPeers(model, scene, new Set(['sec-a', 'sec-b']));
  assert.deepEqual(peers.map(p => p.id).sort(), ['free-1', 'sec-empty']);

  // 实时预览同步平移两个 Section 及其所有后代画板/子页面
  const delta = { x: 120, y: -40 };
  const previewScene = mergeSectionPreview(scene, {
    id: 'sec-a',
    ids: new Set(['sec-a', 'sec-b']),
    framesById: {
      'sec-a': { ...secA.frame, x: secA.frame.x + delta.x, y: secA.frame.y + delta.y },
      'sec-b': { ...secB.frame, x: secB.frame.x + delta.x, y: secB.frame.y + delta.y },
    },
    delta,
  }, model);
  const capA = previewScene.captions.find(c => c.id === 'sec-a');
  const capB = previewScene.captions.find(c => c.id === 'sec-b');
  const capEmpty = previewScene.captions.find(c => c.id === 'sec-empty');
  assert.equal(capA.frame.x, 220);
  assert.equal(capA.frame.y, 60);
  assert.equal(capB.frame.x, 1120);
  assert.equal(capB.frame.y, 60);
  assert.equal(capEmpty.frame.x, 1700);
  assert.equal(previewScene.boards.find(b => b.id === 'a1').x, 200 + 120);
  assert.equal(previewScene.boards.find(b => b.id === 'b1').x, 1100 + 120);
  assert.equal(previewScene.boards.find(b => b.id === 'free-1').x, 100);

  // 松手单次原子写入，显式 Section 仅更新自身坐标，子板相对坐标不变，并可一步撤销
  const items = planMultiSectionMove({
    sections: [secA, secB],
    originFrames: new Map([['sec-a', secA.frame], ['sec-b', secB.frame]]),
    delta,
    model,
    existingNodes: layout.nodes,
  });
  assert.deepEqual(items.map(i => i.id), ['sec-a', 'sec-b']);
  assert.deepEqual(items[0].after, { x: 220, y: 60, w: 700, h: 500 });
  assert.deepEqual(items[1].after, { x: 1120, y: 60, w: 500, h: 500 });

  const entry = { kind: 'nodes', items, order: 100 };
  const afterCommit = setBoardMove({ past: [], future: [] }, entry);
  assert.equal(afterCommit.past.length, 1);
  assert.equal(afterCommit.future.length, 0);

  const afterUndo = setBoardMove(afterCommit, entry, false, 200);
  assert.equal(afterUndo.past.length, 0);
  assert.equal(afterUndo.future.length, 1);
  for (const item of entry.items) {
    assert.deepEqual(item.before, layout.nodes[item.id]);
  }
});

test('[业务] resolveEnterSectionBoards：选中单/多 Section 按 Enter 选中内部全部画板，空分组保持不变', () => {
  const { model } = makeTwoSectionModel();

  assert.deepEqual(
    resolveEnterSectionBoards({ selectedList: ['sec-a'], model }),
    ['a1', 'a2'],
  );
  assert.deepEqual(
    resolveEnterSectionBoards({ selectedList: ['sec-a', 'sec-b'], model }),
    ['a1', 'a2', 'b1'],
  );
  // 空 Section 保持不变（返回 null，不报错）
  assert.equal(resolveEnterSectionBoards({ selectedList: ['sec-empty'], model }), null);
  // 混合选区或纯画板选区不触发
  assert.equal(resolveEnterSectionBoards({ selectedList: ['sec-a', 'free-1'], model }), null);
  assert.equal(resolveEnterSectionBoards({ selectedList: ['a1'], model }), null);
});
