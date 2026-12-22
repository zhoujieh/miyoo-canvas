import assert from 'node:assert/strict';
import test from 'node:test';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

function createFakeClock() {
  let time = 0;
  let nextId = 1;
  const callbacks = new Map();
  return {
    now: () => time,
    scheduleFrame(cb) {
      const id = nextId++;
      callbacks.set(id, cb);
      return id;
    },
    cancelFrame(id) {
      callbacks.delete(id);
    },
    tick(ms) {
      time += ms;
      const pending = [...callbacks.values()];
      callbacks.clear();
      for (const cb of pending) cb(time);
    },
    pendingCount: () => callbacks.size,
  };
}

test('[业务] spring-world：世界坐标弹簧平滑插值并收敛至精确目标，主控画板即时跟手（#196）', async () => {
  const { createWorldSpringController } = await loadBundledModule('src/ui/motion/spring-world.mjs');
  const clock = createFakeClock();
  const frames = [];
  let settled = null;

  const controller = createWorldSpringController({
    isReducedMotion: () => false,
    now: clock.now,
    scheduleFrame: clock.scheduleFrame,
    cancelFrame: clock.cancelFrame,
    onFrame: positions => frames.push(structuredClone(positions)),
    onSettled: positions => { settled = structuredClone(positions); },
  });

  controller.setTargets(
    { active: { x: 240, y: 120 }, displaced: { x: 0, y: 100 } },
    {
      immediateIds: ['active'],
      initialPositions: { active: { x: 0, y: 100 }, displaced: { x: 550, y: 100 } },
    },
  );

  // 首帧主控板立即到达 240，被让位板尚在起点 550 并已启动动画循环
  assert.deepEqual(frames[0].active, { x: 240, y: 120 });
  assert.deepEqual(frames[0].displaced, { x: 550, y: 100 });
  assert.equal(controller.isRunning(), true);
  assert.equal(settled, null);

  // 推进若干帧后应处于起点与终点之间
  clock.tick(16);
  clock.tick(16);
  clock.tick(16);
  const mid = controller.getPositions().displaced;
  assert.ok(mid.x < 550 && mid.x > 0, `期望处于插值区间，实际 ${mid.x}`);

  // 中途更换目标，继续推进直至收敛
  controller.setTargets({ active: { x: 550, y: 100 }, displaced: { x: 200, y: 300 } });
  for (let i = 0; i < 80 && controller.isRunning(); i++) {
    clock.tick(16);
  }
  assert.equal(controller.isRunning(), false);
  assert.deepEqual(settled, {
    active: { x: 550, y: 100 },
    displaced: { x: 200, y: 300 },
  });
});

test('[业务] spring-world：prefers-reduced-motion 减敏模式下立即跳位，不启动动画循环（#196）', async () => {
  const { createWorldSpringController } = await loadBundledModule('src/ui/motion/spring-world.mjs');
  const clock = createFakeClock();
  const frames = [];
  let settled = null;

  const controller = createWorldSpringController({
    isReducedMotion: () => true,
    now: clock.now,
    scheduleFrame: clock.scheduleFrame,
    cancelFrame: clock.cancelFrame,
    onFrame: positions => frames.push(structuredClone(positions)),
    onSettled: positions => { settled = structuredClone(positions); },
  });

  controller.setTargets(
    { a: { x: 550, y: 100 }, b: { x: 0, y: 100 } },
    { initialPositions: { a: { x: 0, y: 100 }, b: { x: 550, y: 100 } } },
  );

  assert.equal(controller.isRunning(), false);
  assert.equal(clock.pendingCount(), 0);
  assert.equal(frames.length, 1);
  assert.deepEqual(settled, {
    a: { x: 550, y: 100 },
    b: { x: 0, y: 100 },
  });
});
