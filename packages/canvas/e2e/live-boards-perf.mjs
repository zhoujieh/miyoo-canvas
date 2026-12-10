import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { runDesignStates } from '../audit/design-states.mjs';
import { waitFor } from './cdp.mjs';

const images = process.argv.includes('--images');
const allLive = process.argv.includes('--all-live');
const viewport = [1900, 1400];
const boardCount = 14;
const chromeSamples = () => {
  const lines = execFileSync('ps', ['-axo', 'pid,ppid,rss,%cpu,command'], { encoding: 'utf8' }).split('\n').slice(1);
  const rows = lines.map(line => line.trim().split(/\s+/));
  const ids = new Set(rows.filter(([, parent, , , ...command]) =>
    parent === String(process.pid) && command.includes('--remote-debugging-port=0')).map(([pid]) => pid));
  for (let i = 0; i < rows.length; i++) {
    const size = ids.size;
    for (const [pid, parent] of rows) if (ids.has(parent)) ids.add(pid);
    if (size === ids.size) break;
  }
  return rows.filter(([pid]) => ids.has(pid)).reduce((total, [, , rss, cpu]) => ({
    rssMiB: total.rssMiB + Number(rss) / 1024,
    cpuPercent: total.cpuPercent + Number(cpu),
  }), { rssMiB: 0, cpuPercent: 0 });
};

await runDesignStates(undefined, async b => {
  const layout = await waitFor(() => b.evaluate(() => {
    const boards = [...document.querySelectorAll('.device-content')];
    if (boards.length !== 14 || !boards.every(board => {
      const { left, right, top, bottom } = board.getBoundingClientRect();
      return left < innerWidth && right > 0 && top < innerHeight && bottom > 0;
    })) return;
    return { cores: navigator.hardwareConcurrency, memoryGiB: navigator.deviceMemory };
  }), '100% 缩放内的 14 个画板位于视口');
  console.log(JSON.stringify(layout));
  await delay(1800);
  if (!images) await waitFor(() => b.evaluate(count => {
    const frames = document.querySelectorAll('iframe[data-miyoo-bridge="ready"]');
    const snapshots = document.querySelectorAll('img[data-content-state="snapshot"]');
    return frames.length > 0 && frames.length + snapshots.length === count;
  }, boardCount), '14 个 URL 画板显示为实时页或快照');
  await b.focus('.canvas-plane');
  await b.keyEvent(' ');
  await b.wait('.canvas-plane[data-space-pan]');
  const [x, y] = [1760, 1310];
  const camera = () => b.evaluate(() => document.querySelector('.react-flow__viewport').style.transform);
  const before = await camera();
  await b.mouse('mouseMoved', x, y, 'none');
  await b.mouse('mousePressed', x, y, 'left', 1);
  const frames = b.evaluate(() => new Promise(resolve => {
    let start, prior;
    const deltas = [], liveCounts = new Set();
    function tick(t) {
      start ??= t;
      if (prior !== undefined) deltas.push(t - prior);
      prior = t;
      if (deltas.length % 30 === 0) liveCounts.add(document.querySelectorAll('iframe[data-miyoo-bridge="ready"]').length);
      if (t - start < 5000) requestAnimationFrame(tick);
      else {
        deltas.sort((a, b) => a - b);
        resolve({ medianFps: 1000 / deltas[Math.floor(deltas.length / 2)],
          p95FrameMs: deltas[Math.floor(deltas.length * 0.95)], frames: deltas.length, liveCounts: [...liveCounts] });
      }
    }
    requestAnimationFrame(tick);
  }));
  const start = performance.now();
  const samples = [];
  for (let step = 1; performance.now() - start < 5000; step++) {
    if (step % 45 === 1) samples.push(chromeSamples());
    await b.mouse('mouseMoved', x + Math.round(24 * Math.sin(step / 19)), y + Math.round(13 * Math.sin(step / 16)), 'left', 1);
    await delay(8);
  }
  const after = await camera();
  await b.mouse('mouseReleased', x, y);
  await b.keyEvent(' ', 0, 'keyUp');
  assert.notEqual(after, before, '真实拖动改变相机位置');
  const result = await frames;
  assert.ok(samples.every(sample => sample.rssMiB > 0), 'Chrome 进程树有内存采样');
  console.log(JSON.stringify({ images, allLive, ...result, samples }));
  assert.ok(result.medianFps >= 45, '5 秒 100% 缩放平移中位帧率至少 45fps');
}, ['S1'], { sizes: [viewport], performanceFixture: {
  urlBoards: images ? 0 : boardCount,
  ...(allLive && { policy: { maxFrames: boardCount, areaRatio: 1 } }),
} });
