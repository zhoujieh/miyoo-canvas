import { boardBox, extent, validateScene } from './scene.mjs';
import { path } from './bench.js';
import { prepareThumbs } from './thumbs.js';

export async function loadScene(value) {
  const response = await fetch(value);
  if (!response.ok) throw new Error('读取场景失败：' + response.status);
  return validateScene(await response.json());
}

export async function scenePhotos(boards, say) {
  if (boards.some(b => typeof b.thumb === 'number')) return prepareThumbs(say);
  const start = performance.now();
  const sources = new Map();
  const ids = [...new Set(boards.map(b => b.thumb).filter(Boolean))];
  let failures = 0;
  await Promise.all(ids.map(async id => {
    try {
      const response = await fetch(id);
      if (!response.ok) throw new Error('读取缩略图失败：' + response.status);
      sources.set(id, await response.blob());
    } catch {
      failures++;
    }
  }));
  const bytes = [...sources.values()].map(blob => blob.size);
  return {
    preparation: { thumbSources: sources.size, thumbSourceFailures: failures, thumbSourceMs: performance.now() - start },
    sizes: bytes.length ? [Math.min(...bytes), Math.max(...bytes)] : [],
    async source(id) {
      if (!sources.has(id)) throw new Error('缩略图不可用');
      return sources.get(id);
    },
  };
}

export function scenePath(kind, scene, size, progress) {
  const bounds = extent(scene.boards);
  if (!kind.endsWith('-live')) return path(kind, bounds, size, progress);
  const live = scene.boards.filter(b => b.url);
  if (!live.length) return path(kind, bounds, size, progress);
  const first = boardBox(live[0]);
  const x = (first.minX + first.maxX) / 2, y = (first.minY + first.maxY) / 2;
  const last = live.slice(0, 4).at(-1);
  const template = { minX: x - 800, minY: y - 990, maxX: bounds.maxX, maxY: bounds.maxY };
  if (kind === 'zoom-live') {
    template.minX = x - 1100;
    return path(kind, template, size, progress);
  }
  const camera = path(kind, template, size, progress);
  const portion = (camera.x + size.w / camera.s / 2 - x) / (3 * 465);
  return { ...camera, x: x + (last.x + last.w / 2 - x) * portion - size.w / camera.s / 2,
    y: y + (last.y + last.h / 2 - y) * portion - size.h / camera.s / 2 };
}
