import assert from 'node:assert/strict';
import test from 'node:test';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

test('[业务] board-swap：2 块画板越过中点或进入对方区域即互换，中点附近滞回不抖动（#196）', async () => {
  const {
    createSwapSession,
    resolveSwapTargetIndex,
    reorderSwapIds,
    computeSwapSlotPositions,
    isSwapOrderChanged,
  } = await loadBundledModule('src/canvas/board-swap.mjs');

  const a = { id: 'a', x: 0, y: 100, w: 390, h: 844 };
  const b = { id: 'b', x: 550, y: 100, w: 390, h: 844 };
  const session = createSwapSession([b, a], 'a');

  assert.deepEqual(session.initialOrder, ['a', 'b']);
  assert.equal(session.initialIndex, 0);

  // 两板中心分别是 195 和 745，中点为 470；停在 474（滞回 8px 内）保持不切换
  assert.equal(resolveSwapTargetIndex(session, { x: 474, y: 522 }, 0), 0);
  // 越过中点 + 滞回（480）触发互换
  assert.equal(resolveSwapTargetIndex(session, { x: 480, y: 522 }, 0), 1);
  // 互换后回到中点略左侧（466，仍在滞回区间内）不抖回
  assert.equal(resolveSwapTargetIndex(session, { x: 466, y: 522 }, 1), 1);
  // 继续退回原位一侧（455）切回原槽位
  assert.equal(resolveSwapTargetIndex(session, { x: 455, y: 522 }, 1), 0);

  const swappedOrder = reorderSwapIds(session.initialOrder, 'a', 1);
  assert.deepEqual(swappedOrder, ['b', 'a']);
  assert.equal(isSwapOrderChanged(session.initialOrder, swappedOrder), true);

  const positions = computeSwapSlotPositions(session, swappedOrder);
  assert.deepEqual(positions, {
    b: { x: 0, y: 100 },
    a: { x: 550, y: 100 },
  });

  // 回到原顺序时判定未变化，且返回原坐标
  const unchangedOrder = reorderSwapIds(session.initialOrder, 'a', 0);
  assert.equal(isSwapOrderChanged(session.initialOrder, unchangedOrder), false);
  assert.deepEqual(computeSwapSlotPositions(session, unchangedOrder), {
    a: { x: 0, y: 100 },
    b: { x: 550, y: 100 },
  });
});

test('[业务] board-swap：3+ 块画板按行优先阅读序建槽，单行与多行拖动实时顺次让位（#196）', async () => {
  const {
    createSwapSession,
    resolveSwapTargetIndex,
    reorderSwapIds,
    computeSwapSlotPositions,
  } = await loadBundledModule('src/canvas/board-swap.mjs');

  // 2 行 × 2 列（含行内轻微 Y 偏移，测试行聚类稳定）
  const boards = [
    { id: 'r2c2', x: 550, y: 1100, w: 390, h: 844 },
    { id: 'r1c2', x: 550, y: 120, w: 390, h: 844 },
    { id: 'r2c1', x: 0, y: 1080, w: 390, h: 844 },
    { id: 'r1c1', x: 0, y: 100, w: 390, h: 844 },
  ];
  const session = createSwapSession(boards, 'r1c1');
  assert.deepEqual(session.initialOrder, ['r1c1', 'r1c2', 'r2c1', 'r2c2']);

  // 拖着 r1c1 进入第二行第一列槽位（index 2）
  const targetIdx = resolveSwapTargetIndex(session, { x: 195, y: 1500 }, 0);
  assert.equal(targetIdx, 2);
  const nextOrder = reorderSwapIds(session.initialOrder, 'r1c1', targetIdx);
  assert.deepEqual(nextOrder, ['r1c2', 'r2c1', 'r1c1', 'r2c2']);

  const positions = computeSwapSlotPositions(session, nextOrder);
  assert.deepEqual(positions, {
    r1c2: { x: 0, y: 100 },
    r2c1: { x: 550, y: 120 },
    r1c1: { x: 0, y: 1080 },
    r2c2: { x: 550, y: 1100 },
  });
});

test('[业务] board-swap：异尺寸画板互换保持原宽高且自动顺移不重叠（#196）', async () => {
  const {
    createSwapSession,
    reorderSwapIds,
    computeSwapSlotPositions,
  } = await loadBundledModule('src/canvas/board-swap.mjs');

  // 小画板（宽 390）与宽桌面画板（宽 1000），原间距 160
  const narrow = { id: 'narrow', x: 0, y: 100, w: 390, h: 844 };
  const wide = { id: 'wide', x: 550, y: 100, w: 1000, h: 844 };
  const session = createSwapSession([narrow, wide], 'narrow');
  const swapped = reorderSwapIds(session.initialOrder, 'narrow', 1);
  const positions = computeSwapSlotPositions(session, swapped);

  assert.equal(positions.wide.x, 0);
  assert.equal(positions.wide.y, 100);
  // wide 宽 1000 + 原间距 160 = 1160，保证 narrow 绝不与 wide 重叠
  assert.equal(positions.narrow.x, 1160);
  assert.equal(positions.narrow.y, 100);
  assert.ok(positions.wide.x + wide.w < positions.narrow.x);
});
