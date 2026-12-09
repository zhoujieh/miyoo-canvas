import { MiB, canvasSurface, measure, paintBitmap, paintBoard, quantiles, record, save, vue } from './s1b.js';

const widths = [195, 390, 780];
const heights = [422, 844, 1688];

export function paintFixture(g, width, height, id) {
  const gradient = g.createLinearGradient(0, 0, width, height);
  gradient.addColorStop(0, 'hsl(' + id * 47 % 360 + ' 53% 41%)');
  gradient.addColorStop(.35, '#f2edfa');
  gradient.addColorStop(1, 'hsl(' + (id * 47 + 115) % 360 + ' 43% 68%)');
  g.fillStyle = gradient;
  g.fillRect(0, 0, width, height);
  const unit = width / 780;
  g.font = 'bold ' + 47 * unit + 'px system-ui';
  g.fillStyle = '#fff';
  g.fillText('浏览记录 ' + (id + 1), 40 * unit, 72 * unit);
  for (let row = 0, y = 125 * unit; y < height; row++, y += 198 * unit) {
    g.fillStyle = '#ffffffed';
    g.fillRect(35 * unit, y, width - 70 * unit, 171 * unit);
    g.fillStyle = 'hsl(' + (id * 31 + row * 53) % 360 + ' 61% 52%)';
    g.fillRect(52 * unit, y + 18 * unit, 144 * unit, 136 * unit);
    for (let i = 0; i < 25; i++) {
      g.fillStyle = 'hsla(' + (id * 11 + row * 37 + i * 23) % 360 + ' 68% 54% / .6)';
      g.fillRect((52 + i * 37 % 114) * unit, y + (21 + i * 29 % 105) * unit, 30 * unit, 28 * unit);
    }
    g.fillStyle = '#243148';
    g.font = 'bold ' + 33 * unit + 'px system-ui';
    g.fillText('分类 ' + (row + 1) + ' · 内容摘要', 220 * unit, y + 55 * unit);
    g.font = 22 * unit + 'px system-ui';
    g.fillText('浏览项目并查看详细信息', 220 * unit, y + 92 * unit);
    g.fillStyle = '#6774af';
    g.fillRect(220 * unit, y + 123 * unit, (110 + (row * 73 + id * 17) % 280) * unit, 12 * unit);
  }
}

async function fixtures() {
  const source = new OffscreenCanvas(widths[2], heights[2]);
  const g = source.getContext('2d', { willReadFrequently: true });
  const reductions = widths.slice(0, 2).map((w, i) => new OffscreenCanvas(w, heights[i]));
  const options = { type: 'image/jpeg', quality: .8 };
  const photos = [];
  for (let id = 0; id < 60; id++) {
    say('生成缩略图 ' + (id + 1) + '/60');
    paintFixture(g, source.width, source.height, id);
    const original = g.getImageData(0, 0, source.width, source.height);
    const image = g.createImageData(source.width, source.height);
    let strength = .125 + id % 12 * .0055;
    let full;
    for (let attempt = 0; attempt < 5; attempt++) {
      image.data.set(original.data);
      let seed = 1013 + id * 971;
      for (let offset = 0; offset < image.data.length; offset += 4) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const noise = ((seed >>> 24) - 128) * strength;
        image.data[offset] += noise;
        image.data[offset + 1] += noise;
        image.data[offset + 2] += noise;
      }
      g.putImageData(image, 0, 0);
      full = await source.convertToBlob(options);
      if (full.size >= 150000 && full.size <= 400000) break;
      strength *= full.size < 150000 ? 1.3 : .75;
    }
    if (full.size < 150000 || full.size > 400000) {
      throw new Error('缩略图 ' + id + ' 未达到 150–400 KB：' + full.size + ' 字节');
    }
    const levels = [];
    for (const reduced of reductions) {
      reduced.getContext('2d').drawImage(source, 0, 0, reduced.width, reduced.height);
      levels.push(await reduced.convertToBlob(options));
    }
    levels.push(full);
    photos.push(levels);
  }
  return photos;
}

const bitmapBytes = level => widths[level] * heights[level] * 4;

function bitmapCache(photos, budget) {
  const entries = new Map(), pending = new Map(), samples = [];
  let used = 0, reserved = 0, peak = 0, evictions = 0, failure, closed = false;
  let desired = new Map();
  function evict(needed) {
    for (const [key, entry] of entries) {
      if (used + reserved + needed <= budget) break;
      if (desired.has(key)) continue;
      entry.bitmap.close();
      entries.delete(key);
      used -= entry.bytes;
      evictions++;
    }
  }
  function update(wanted) {
    if (failure) throw failure;
    // 可见位图超过预算时优先保中心；解码开始前预留预计字节。
    desired = new Map();
    let bytes = 0;
    for (const photo of wanted) {
      if (desired.has(photo.key)) continue;
      const size = bitmapBytes(photo.level);
      if (bytes + size <= budget) {
        desired.set(photo.key, photo);
        bytes += size;
      }
    }
    for (const [key, photo] of desired) {
      if (pending.size >= 4) break;
      if (entries.has(key) || pending.has(key)) continue;
      const size = bitmapBytes(photo.level);
      evict(size);
      if (used + reserved + size > budget) continue;
      const start = performance.now();
      reserved += size;
      peak = Math.max(peak, used + reserved);
      const task = createImageBitmap(photos[photo.id][photo.level]).then(bitmap => {
        if (closed || !desired.has(key)) bitmap.close();
        else {
          entries.set(key, { bitmap, bytes: size });
          used += size;
        }
        samples.push({ level: photo.level, ms: performance.now() - start });
      }).catch(error => { failure = error; }).finally(() => {
        reserved -= size;
        pending.delete(key);
      });
      pending.set(key, task);
    }
  }
  return {
    update,
    get(key) {
      const entry = entries.get(key);
      if (entry) { entries.delete(key); entries.set(key, entry); }
      return entry?.bitmap;
    },
    stats() {
      if (failure) throw failure;
      return { peakBytes: peak, residentBytes: used, pendingBytes: reserved, evictions, decodes: samples.length,
        decode: quantiles(samples.map(({ ms }) => ms)),
        decodedByLevel: widths.map((_, level) => samples.filter(sample => sample.level === level).length) };
    },
    async dispose() {
      closed = true;
      for (const entry of entries.values()) entry.bitmap.close();
      entries.clear();
      await Promise.all(pending.values());
    },
  };
}

function pan(u, elapsed, boards, w, h) {
  const phase = Math.min(2, Math.floor(u * 3));
  const s = [.18, .35, .75][phase];
  const travel = Math.max(1, boards.W - w / s);
  const offset = (elapsed * .002 * w / s) % (2 * travel);
  const x = offset <= travel ? offset : 2 * travel - offset;
  const y = Math.max(0, boards.H - h / s) * [.16, .43, .72][phase];
  return { x, y, s, phase };
}

function mipLevel(scale, dpr) {
  const pixels = BW * scale * dpr;
  const match = widths.findIndex(w => w >= pixels);
  return match < 0 ? widths.length - 1 : match;
}

async function prepare(photos, strategy, budget, boards, index) {
  const rss0 = await ps();
  const heap0 = performance.memory?.usedJSHeapSize;
  const cache = bitmapCache(photos, budget * MiB);
  const surface = canvasSurface();
  const dpr = vue().dpr;
  const tally = widths.map(() => ({ frames: 0, missingFrames: 0, visible: 0, misses: 0 }));
  return {
    draw(u, ms) {
      const camera = pan(u, ms, boards, surface.w, surface.h);
      const { x0, x1, y0, y1 } = surface.begin(camera);
      const stat = tally[camera.phase];
      const level = strategy === 'single' ? 2 : mipLevel(camera.s, dpr);
      const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
      const visible = [...index.query(x0, y0, x1, y1)].sort((a, b) =>
        Math.hypot(a.x + a.w / 2 - cx, a.y + a.h / 2 - cy) - Math.hypot(b.x + b.w / 2 - cx, b.y + b.h / 2 - cy));
      const wanted = visible.map(b => ({ b, id: b.th, level, key: b.th * widths.length + level }));
      cache.update(wanted);
      let missing = 0;
      for (const { b, key } of wanted) {
        const bitmap = cache.get(key);
        if (!bitmap) missing++;
        paintBoard(surface.g, b, camera.s, bitmap ? (g, b) => paintBitmap(g, b, bitmap) : undefined);
      }
      stat.frames++;
      stat.visible += wanted.length;
      stat.misses += missing;
      if (missing) stat.missingFrames++;
    },
    async result() {
      const stats = cache.stats();
      const heap1 = performance.memory?.usedJSHeapSize;
      const rss1 = await ps();
      const sum = field => tally.reduce((acc, item) => acc + item[field], 0);
      return { ...stats, strategy, budgetMiB: budget, panScreensPerSec: 2,
        missingFrameRatio: sum('missingFrames') / sum('frames'), missingBoardRatio: sum('misses') / sum('visible'),
        phases: tally, heapMiB: heap0 === undefined ? null : (heap1 - heap0) / MiB,
        rssMiB: rss0 && rss1 ? rss1.mib - rss0.mib : null, rssBefore: rss0, rssAfter: rss1 };
    },
    async dispose() { surface.dispose(); await cache.dispose(); },
  };
}

export async function thumbs() {
  const photos = await fixtures();
  const levels = [];
  for (let level = 0; level < widths.length; level++) {
    const bytes = photos.map(photo => photo[level].size);
    const decode = [];
    for (const photo of photos) {
      const start = performance.now();
      const bitmap = await createImageBitmap(photo[level]);
      decode.push(performance.now() - start);
      bitmap.close();
    }
    levels.push({ size: [widths[level], heights[level]], count: bytes.length, bytes: { min: Math.min(...bytes), ...quantiles(bytes) },
      decode: quantiles(decode), estimateBytes: bitmapBytes(level) });
  }
  await save('thumbs/fixtures', { quality: .8, levels });
  if (q.has('fixtures-only')) return;
  const boards = makeBoards(300);
  const index = buildIndex(boards);
  for (const budget of [32, 64, 128]) for (const strategy of ['single', 'mipmap']) {
    const label = 'thumbs/' + strategy + '/' + budget;
    await record(label, () => measure(label, () => prepare(photos, strategy, budget, boards, index), 6000));
  }
}
