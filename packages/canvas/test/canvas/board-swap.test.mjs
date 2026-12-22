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

test('[业务] board-swap：Esc 取消弹回、未换位零写入与已换位单次原子落盘（#196）', async () => {
  const { createSwapSession } = await loadBundledModule('src/canvas/board-swap.mjs');
  const { createBoardSwapController } = await loadBundledModule('src/canvas/use-board-drag.jsx');
  const { createWorldSpringController } = await loadBundledModule('src/ui/motion/spring-world.mjs');

  let time = 0;
  let nextId = 1;
  const callbacks = new Map();
  const clock = {
    now: () => time,
    scheduleFrame(cb) { const id = nextId++; callbacks.set(id, cb); return id; },
    cancelFrame(id) { callbacks.delete(id); },
    flush() {
      for (let i = 0; i < 80 && callbacks.size > 0; i++) {
        time += 16;
        const pending = [...callbacks.values()];
        callbacks.clear();
        for (const cb of pending) cb(time);
      }
    },
  };

  const a = { id: 'a', x: 0, y: 100, w: 390, h: 844 };
  const b = { id: 'b', x: 550, y: 100, w: 390, h: 844 };

  const makeDrag = () => {
    const session = createSwapSession([a, b], 'a');
    return {
      kind: 'swap',
      board: a,
      boards: [a, b],
      movingIds: new Set(['a', 'b']),
      beforeMap: { a: { x: 0, y: 100 }, b: { x: 550, y: 100 } },
      session,
      currentIndex: session.initialIndex,
      currentOrder: session.initialOrder,
      origin: { x: 100, y: 100 },
      point: { x: 100, y: 100 },
      zoom: 1,
      etag: 'v1',
    };
  };

  let lastPreview = undefined;
  const commits = [];
  const controller = createBoardSwapController({
    onPreview: next => { lastPreview = next; },
    onCommitDrop: async (_drag, finalPositions) => { commits.push(finalPositions); },
    createSpring: opts => createWorldSpringController({
      ...opts,
      isReducedMotion: () => false,
      now: clock.now,
      scheduleFrame: clock.scheduleFrame,
      cancelFrame: clock.cancelFrame,
    }),
  });

  // 1. 拖动触发互换后按 Esc 取消：弹簧弹回初始位置，零写入，静止后清空 preview
  const dragCancel = makeDrag();
  dragCancel.point = { x: 700, y: 100 };
  controller.update(dragCancel);
  assert.deepEqual(dragCancel.currentOrder, ['b', 'a']);
  controller.cancel(dragCancel);
  clock.flush();
  assert.equal(commits.length, 0);
  assert.equal(lastPreview, null);

  // 2. 拖走又拖回原槽位松手：未换位零写入，静止后清空 preview
  const dragNoop = makeDrag();
  dragNoop.point = { x: 700, y: 100 };
  controller.update(dragNoop);
  dragNoop.point = { x: 110, y: 100 };
  const noopResult = await controller.drop(dragNoop);
  clock.flush();
  assert.equal(noopResult.committed, false);
  assert.equal(commits.length, 0);
  assert.equal(lastPreview, null);

  // 3. 拖动换位后松手：仅提交 1 次原子落盘，收敛后清空 preview
  const dragCommit = makeDrag();
  dragCommit.point = { x: 700, y: 100 };
  controller.update(dragCommit);
  const dropPromise = controller.drop(dragCommit);
  clock.flush();
  const commitResult = await dropPromise;
  assert.equal(commitResult.committed, true);
  assert.equal(commits.length, 1);
  assert.deepEqual(commits[0], { b: { x: 0, y: 100 }, a: { x: 550, y: 100 } });
  assert.equal(lastPreview, null);

  controller.destroy();
});
