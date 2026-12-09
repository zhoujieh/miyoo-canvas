import { path } from './bench.js';
import { synthetic } from './scene.mjs';

// 仅用于板头压测。固定间距让 300 板在页面档平移期间同时留在视口内。
export function denseScene(count) {
  const scene = synthetic(count);
  for (const [i, board] of scene.boards.entries()) {
    Object.assign(board, { x: i % 20 * 480, y: Math.floor(i / 20) * 410, w: 390, h: 380 });
  }
  return scene;
}

export function densePath(kind, bounds, size, progress) {
  if (kind !== 'pan-thumb') return path(kind, bounds, size, progress);
  const s = .14;
  return { s, x: (bounds.minX + bounds.maxX - size.w / s) / 2 + (progress - .5) * 900,
    y: (bounds.minY + bounds.maxY - size.h / s) / 2 + Math.sin(progress * Math.PI * 2) * 180 };
}
