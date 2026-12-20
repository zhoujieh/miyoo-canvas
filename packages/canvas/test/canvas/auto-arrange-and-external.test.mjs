import assert from 'node:assert/strict';
import test from 'node:test';
import { createSceneModel, planAutoArrange } from '@miyoo/schema/layout';
import { setBoardMove } from '../../src/canvas/canvas-guides.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

test('右键菜单按上下文与类型清晰分组并提供整理、分组与删除入口', async () => {
  const { buildBoardContextItems } = await loadBundledModule('src/board/board-context.jsx', { shimReactDom: true });
  const guides = { state: { lines: [], visible: true }, toggle() {}, clear() {}, remove() {} };
  const calls = [];
  const created = [];
  const deleted = [];
  const onAutoArrange = scope => calls.push(scope);
  const onCreateGroup = opts => created.push(opts);
  const onDeleteBoards = ids => deleted.push(ids);

  const dividerIndices = items => items.map((item, idx) => (item.type === 'divider' ? idx : -1)).filter(idx => idx >= 0);

  // 1) 右键 Section：查看 | 整理/分组 | 辅助线 | 删除分组
  const secItems = buildBoardContextItems({
    menu: { sectionId: 'sec-a', x: 10, y: 20 },
    guides,
    onAutoArrange,
    onInspectSection() {},
    onDissolveSection() {},
    onDeleteSection() {},
  });
  const secArrange = secItems.find(item => item.id === 'section-auto-arrange');
  assert.ok(secArrange);
  assert.equal(secArrange.label, '自动整理分组');
  secArrange.onClick();
  assert.deepEqual(calls.at(-1), { kind: 'section', sectionId: 'sec-a' });
  assert.equal(secItems.at(-1)?.id, 'section-delete', '删除分组应位于独立底部危险分组');
  assert.ok(dividerIndices(secItems).length >= 3, 'Section 菜单应按类型以分隔线分组');

  // 2) 多选画板右键：导航/打开 | 整理/分组 | 辅助线 | 删除所选画板
  const boardItems = buildBoardContextItems({
    menu: { boardId: 'b1', x: 10, y: 20 },
    guides,
    selectedBoardIds: ['b1', 'b2'],
    selectedBoardCount: 2,
    onCreateGroup,
    onAutoArrange,
    onDeleteBoards,
    onFocusBoard() {},
    navigate() {},
  });
  const selArrange = boardItems.find(item => item.id === 'board-auto-arrange');
  assert.ok(selArrange);
  assert.equal(selArrange.label, '自动整理所选画板');
  selArrange.onClick();
  assert.deepEqual(calls.at(-1), { kind: 'selection' });
  const multiGroup = boardItems.find(item => item.id === 'board-create-group');
  assert.ok(multiGroup);
  multiGroup.onClick();
  assert.deepEqual(created.at(-1), { boardIds: ['b1', 'b2'] });
  const multiDelete = boardItems.find(item => item.id === 'board-delete');
  assert.equal(multiDelete?.label, '删除所选画板');
  assert.equal(boardItems.at(-1)?.id, 'board-delete');
  multiDelete.onClick();
  assert.deepEqual(deleted.at(-1), ['b1', 'b2']);

  // 3) 单选画板右键：不展示多选自动整理，保留单板创建分组与删除画板
  const singleBoardItems = buildBoardContextItems({
    menu: { boardId: 'b1', x: 10, y: 20 },
    guides,
    selectedBoardIds: ['b1'],
    selectedBoardCount: 1,
    onCreateGroup,
    onAutoArrange,
    onDeleteBoards,
    onFocusBoard() {},
    navigate() {},
  });
  assert.equal(singleBoardItems.some(item => item.id === 'board-auto-arrange'), false);
  const singleDelete = singleBoardItems.find(item => item.id === 'board-delete');
  assert.equal(singleDelete?.label, '删除画板');
  singleDelete.onClick();
  assert.deepEqual(deleted.at(-1), ['b1']);

  // 4) 画布空白处右键：整理/分组 | 刷新 | 辅助线 | 外观
  const canvasItems = buildBoardContextItems({
    menu: { x: 10, y: 20 },
    guides,
    onCreateGroup,
    onAutoArrange,
  });
  const canvasArrange = canvasItems.find(item => item.id === 'canvas-auto-arrange');
  assert.ok(canvasArrange);
  assert.equal(canvasArrange.label, '自动整理');
  canvasArrange.onClick();
  assert.deepEqual(calls.at(-1), { kind: 'scene' });
  assert.equal(canvasItems.at(-1)?.id, 'canvas-background');
  assert.ok(dividerIndices(canvasItems).length >= 3, '画布空白区菜单应按类型以分隔线分组');
});

test('[撤销] planAutoArrange 生成的节点补丁可压入移动历史栈并一步完整撤销/重做', () => {
  const canvas = {
    groups: [{ id: 'sec-a', title: '分组 A', kind: 'section' }],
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
