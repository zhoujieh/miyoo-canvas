import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BOARD_HEADING_HEIGHT,
  computeAutoPosition,
  DEFAULT_MAX_BOARDS_PER_ROW,
  findFlowPlacement,
  STANDARD_COL_GAP,
  STANDARD_ROW_GAP,
} from '@miyoo/schema/layout';

test('[业务] findFlowPlacement 与 computeAutoPosition 支持主线 row/branchOf 分支多行与单行超上限自动折行', () => {
  assert.equal(DEFAULT_MAX_BOARDS_PER_ROW, 5);
  const w = 390;
  const h = 844;
  const stepX = w + STANDARD_COL_GAP;
  const stepY = h + BOARD_HEADING_HEIGHT + STANDARD_ROW_GAP;

  // 1) 主线 4 块（row: 0）从左往右 + 同源双分支（branchOf）自动依次落第 2/3 行且 X 对齐源板
  const siblings = [];
  const rowIndexById = new Map();
  for (let i = 0; i < 4; i++) {
    const id = `main-${i + 1}`;
    const pos = findFlowPlacement({ boardId: id, w, h, siblings, row: 0, rowIndexById });
    assert.deepEqual(pos, { x: i * stepX, y: 0 });
    siblings.push({ id, ...pos, w, h });
    rowIndexById.set(id, 0);
  }

  const branch1 = findFlowPlacement({ boardId: 'b-empty', w, h, siblings, branchOf: 'main-2', branchIndex: 1, rowIndexById });
  assert.deepEqual(branch1, { x: stepX, y: stepY });
  siblings.push({ id: 'b-empty', ...branch1, w, h });
  rowIndexById.set('b-empty', 1);

  const branch2 = findFlowPlacement({ boardId: 'b-error', w, h, siblings, branchOf: 'main-2', branchIndex: 2, rowIndexById });
  assert.deepEqual(branch2, { x: stepX, y: stepY * 2 });
  siblings.push({ id: 'b-error', ...branch2, w, h });
  rowIndexById.set('b-error', 2);

  // 同行显式指定 row=1 且 branchOf='main-2'，遇同列阻挡自动在同行向右顺延一格
  const branchSameRow = findFlowPlacement({ boardId: 'b-retry', w, h, siblings, branchOf: 'main-2', row: 1, rowIndexById });
  assert.deepEqual(branchSameRow, { x: stepX * 2, y: stepY });

  // 2) 批量 9 块无 row/branchOf/x/y：按安全上限 5 块自动折行成 5 + 4 两行且零重叠
  const autoCanvas = {
    groups: [{ id: 'sc-batch', title: '批量流', kind: 'free', nav: true }],
    pages: [],
    scenes: [],
    links: [],
  };
  const autoLayout = { nodes: {} };
  for (let i = 1; i <= 9; i++) {
    const id = `auto-${i}`;
    autoCanvas.scenes.push({ id, parent: 'sc-batch', device: 'phone' });
    const pos = computeAutoPosition({
      boardId: id,
      parent: 'sc-batch',
      w,
      h,
      canvas: autoCanvas,
      layout: autoLayout,
    });
    autoLayout.nodes[id] = pos;
  }
  for (let i = 1; i <= 5; i++) {
    assert.equal(autoLayout.nodes[`auto-${i}`].y, 0);
    assert.equal(autoLayout.nodes[`auto-${i}`].x, (i - 1) * stepX);
  }
  for (let i = 6; i <= 9; i++) {
    assert.equal(autoLayout.nodes[`auto-${i}`].y, stepY);
    assert.equal(autoLayout.nodes[`auto-${i}`].x, (i - 6) * stepX);
  }
});
