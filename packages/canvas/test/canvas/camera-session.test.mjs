import assert from 'node:assert/strict';
import test from 'node:test';
import { applySceneSwitchCamera, fitSceneCamera } from '../../src/canvas/camera-session.mjs';
import { createLiveScheduler } from '../../src/board/live-scheduler.mjs';

function mockPlane(width = 1000, height = 800) {
  const rect = { left: 0, top: 0, right: width, bottom: height, width, height };
  return {
    getBoundingClientRect: () => rect,
    closest: () => null,
  };
}

test('[业务] camera-session：跨场景无动画定位立即同步目标相机，不触发首帧错位或 140ms deferred（#168）', t => {
  const prevW = globalThis.innerWidth;
  const prevH = globalThis.innerHeight;
  globalThis.innerWidth = 1000;
  globalThis.innerHeight = 800;
  t.after(() => {
    if (prevW === undefined) delete globalThis.innerWidth; else globalThis.innerWidth = prevW;
    if (prevH === undefined) delete globalThis.innerHeight; else globalThis.innerHeight = prevH;
  });
  const plane = mockPlane(1000, 800);
  const full = { left: 0, top: 0, right: 1000, bottom: 800 };
  const boardA = { id: 'a0', type: 'board', x: 0, y: 0, w: 390, h: 844, device: { top: 0, bottom: 0, left: 0, right: 0 } };
  const boardB = { id: 'b0', type: 'board', x: 5000, y: 3000, w: 390, h: 844, device: { top: 0, bottom: 0, left: 0, right: 0 } };
  const sceneA = { id: 'sceneA', boards: [boardA], captions: [] };
  const sceneB = { id: 'sceneB', boards: [boardB], captions: [] };
  const allBoards = new Map([['a0', boardA], ['b0', boardB]]);
  const sources = new Map([['a0', { url: '/a0' }], ['b0', { url: '/b0' }]]);

  const schedule = createLiveScheduler();
  let currentCamera = { x: 0, y: 0, s: 1 };
  const setCalls = [];
  const adapter = {
    getCamera: () => currentCamera,
    setCamera(next, options) {
      currentCamera = next;
      setCalls.push({ next, options });
    },
  };
  const behaviorRef = { current: 'fit' };
  const fitCeilingRef = { current: 0.9 };
  const sceneEnteringRef = { current: true };
  const frameRef = { current: 0 };
  const cameraSession = { view: () => undefined, update: () => {} };

  // 先在场景 A 调度一次，建立旧场景相机状态。
  schedule({
    sceneId: 'sceneA', boards: sceneA.boards, allBoards, sources,
    full, local: full, view: { x: 0, y: 0, zoom: 1 }, selection: 'a0', budget: { maxFrames: 6 },
  }, 0);

  // 切到场景 B 并携带无动画定位（修改单/跨场景评论定位默认路径：boardFocus.animate === false）。
  applySceneSwitchCamera({
    plane,
    scene: sceneB,
    enteringScene: true,
    boardFocus: { id: 'b0', animate: false },
    reduced: false,
    adapter,
    animateCamera: () => { throw new Error('animate === false 不应启动相机动画'); },
    frameRef,
    behaviorRef,
    fitCeilingRef,
    sceneEnteringRef,
    cameraSession,
  });

  const expected = fitSceneCamera(plane, [boardB], 1);
  assert.equal(setCalls.length, 1);
  assert.deepEqual(setCalls[0].next, expected);
  assert.deepEqual(setCalls[0].options, { immediate: true });
  assert.equal(behaviorRef.current, 'focus');
  assert.equal(sceneEnteringRef.current, false);

  // 首帧调度直接使用同步后的目标相机，b0 直接进入 live 而非被误判平移导致 140ms deferred。
  const view = { x: -currentCamera.x * currentCamera.s, y: -currentCamera.y * currentCamera.s, zoom: currentCamera.s };
  const firstFrame = schedule({
    sceneId: 'sceneB', boards: sceneB.boards, allBoards, sources,
    full, local: full, view, selection: 'b0', budget: { maxFrames: 6 },
  }, 100);
  assert.equal(firstFrame.displays.get('b0'), 'live');
  assert.equal(firstFrame.displays.get('a0'), 'warm');

  // 后续 follow() 复算同一目标相机时视口无位移，仍保持 live。
  const secondFrame = schedule({
    sceneId: 'sceneB', boards: sceneB.boards, allBoards, sources,
    full, local: full, view, selection: 'b0', budget: { maxFrames: 6 },
  }, 116);
  assert.equal(secondFrame.displays.get('b0'), 'live');
});
