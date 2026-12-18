import assert from 'node:assert/strict';
import test from 'node:test';
import { createSceneModel, planAutoArrange } from '@miyoo/schema/layout';
import { setBoardMove } from '../src/canvas/canvas-guides.mjs';
import { loadBundledModule } from './esbuild-test-helper.mjs';

test('右键菜单按上下文提供「自动整理分组」「自动整理所选画板」与「自动整理」入口', async () => {
  const { buildBoardContextItems } = await loadBundledModule('src/board/board-context.jsx', { shimReactDom: true });
  const guides = { state: { lines: [], visible: true }, toggle() {}, clear() {}, remove() {} };
  const calls = [];
  const onAutoArrange = scope => calls.push(scope);

  // 1) 右键 Section
  const secItems = buildBoardContextItems({
    menu: { sectionId: 'sec-a', x: 10, y: 20 },
    guides,
    onAutoArrange,
  });
  const secArrange = secItems.find(item => item.id === 'section-auto-arrange');
  assert.ok(secArrange);
  assert.equal(secArrange.label, '自动整理分组');
  secArrange.onClick();
  assert.deepEqual(calls.at(-1), { kind: 'section', sectionId: 'sec-a' });

  // 2) 多选画板右键
  const boardItems = buildBoardContextItems({
    menu: { boardId: 'b1', x: 10, y: 20 },
    guides,
    selectedBoardCount: 2,
    onAutoArrange,
    onFocusBoard() {},
    navigate() {},
  });
  const selArrange = boardItems.find(item => item.id === 'board-auto-arrange');
  assert.ok(selArrange);
  assert.equal(selArrange.label, '自动整理所选画板');
  selArrange.onClick();
  assert.deepEqual(calls.at(-1), { kind: 'selection' });

  // 3) 单选画板右键不展示多选自动整理
  const singleBoardItems = buildBoardContextItems({
    menu: { boardId: 'b1', x: 10, y: 20 },
    guides,
    selectedBoardCount: 1,
    onAutoArrange,
    onFocusBoard() {},
    navigate() {},
  });
  assert.equal(singleBoardItems.some(item => item.id === 'board-auto-arrange'), false);

  // 4) 画布空白处右键
  const canvasItems = buildBoardContextItems({
    menu: { x: 10, y: 20 },
    guides,
    onAutoArrange,
  });
  const canvasArrange = canvasItems.find(item => item.id === 'canvas-auto-arrange');
  assert.ok(canvasArrange);
  assert.equal(canvasArrange.label, '自动整理');
  canvasArrange.onClick();
  assert.deepEqual(calls.at(-1), { kind: 'scene' });
});

test('planAutoArrange 生成的节点补丁可压入移动历史栈并一步完整撤销/重做', () => {
  const canvas = {
    groups: [{ id: 'sec-a', title: '分组 A', kind: 'flow' }],
    pages: [],
    scenes: [
      { id: 'b1', parent: 'sec-a', device: { w: 320, h: 480 } },
      { id: 'b2', parent: 'sec-a', device: { w: 320, h: 480 } },
    ],
    links: [{ id: 'l1', from: 'b1', to: 'b2' }],
  };
  const beforeNodes = {
    'sec-a': { x: 0, y: 0, w: 920, h: 660 },
    b1: { x: 350, y: 220 },
    b2: { x: 40, y: 120 },
  };
  const model = createSceneModel(canvas, { nodes: beforeNodes }, {});
  const plan = planAutoArrange({
    model,
    links: canvas.links,
    existingNodes: beforeNodes,
    scope: { kind: 'section', sectionId: 'sec-a' },
  });
  assert.ok(plan.items.length >= 2);

  // 模拟压入 boardMoves 撤销栈 -> 撤销 -> 重做
  const entry = { kind: 'nodes', items: plan.items, order: 100 };
  const afterCommit = setBoardMove({ past: [], future: [] }, entry);
  assert.equal(afterCommit.past.length, 1);
  assert.equal(afterCommit.future.length, 0);

  const afterUndo = setBoardMove(afterCommit, entry, false, 200);
  assert.equal(afterUndo.past.length, 0);
  assert.equal(afterUndo.future.length, 1);

  // 撤销目标精准对应整理前坐标
  for (const item of entry.items) {
    assert.deepEqual(item.before, beforeNodes[item.id]);
  }
});
