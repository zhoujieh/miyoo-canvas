import { MiB, canvasSurface, measure, paintBitmap, paintBoard, panCamera, quantiles, record, save, smallThumbs, vue, zoomCamera } from './s1b.js';
import { paintFixture } from './s1b-thumbs.js';

const longWidth = 780, longHeight = 12000, tileHeight = 1024;

function mixedBoards() {
  const cell = 450;
  const heights = Array(22).fill(0);
  const sizes = [[390, 844], [768, 1024], [1440, 900], [390, 6000]];
  const counts = Array(4).fill(0);
  const arr = Array.from({ length: 300 }, (_, i) => {
    const bucket = i * 7 % 20;
    const size = bucket < 12 ? 0 : bucket < 15 ? 1 : bucket < 18 ? 2 : 3;
    const [w, h] = sizes[size];
    const span = Math.ceil((w + 60) / cell);
    let x = 0, y = Infinity;
    for (let col = 0; col <= heights.length - span; col++) {
      const top = Math.max(...heights.slice(col, col + span));
      if (top < y) { x = col; y = top; }
    }
    heights.fill(y + h + 60, x, x + span);
    counts[size]++;
    return { i, x: x * cell, y, w, h, t: 'P' + i, th: i % 60, long: size === 3 };
  });
  return { arr, W: heights.length * cell, H: Math.max(...heights), sizes, counts };
}

async function longFixtures() {
  const source = new OffscreenCanvas(longWidth, longHeight);
  const g = source.getContext('2d');
  paintFixture(g, longWidth, longHeight, 21);
  const options = { type: 'image/jpeg', quality: .8 };
  const full = await source.convertToBlob(options);
  const reducedHeight = 4096;
  const reducedWidth = Math.round(longWidth * reducedHeight / longHeight);
  const reduced = new OffscreenCanvas(reducedWidth, reducedHeight);
  reduced.getContext('2d').drawImage(source, 0, 0, reducedWidth, reducedHeight);
  const scaled = await reduced.convertToBlob(options);
  const tiles = [];
  const tile = new OffscreenCanvas(longWidth, tileHeight);
  const t = tile.getContext('2d');
  for (let y = 0; y < longHeight; y += tileHeight) {
    tile.height = Math.min(tileHeight, longHeight - y);
    t.drawImage(source, 0, y, longWidth, tile.height, 0, 0, longWidth, tile.height);
    tiles.push(await tile.convertToBlob(options));
  }
  source.width = reduced.width = tile.width = 0;
  return { full: [full], reduced: [scaled], tiles };
}

async function decodeMany(files) {
  const bitmaps = [];
  try {
    for (const file of files) bitmaps.push(await createImageBitmap(file));
    return bitmaps;
  } catch (error) {
    for (const bitmap of bitmaps) bitmap.close();
    throw error;
  }
}

async function sampleDecode(files) {
  const samples = [], itemSamples = [];
  const sizes = [];
  const test = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });
  for (let repeat = 0; repeat < 10; repeat++) {
    let elapsed = 0;
    const bitmaps = [];
    try {
      for (const file of files) {
        const start = performance.now();
        const bitmap = await createImageBitmap(file);
        const ms = performance.now() - start;
        elapsed += ms;
        itemSamples.push(ms);
        bitmaps.push(bitmap);
        if (!repeat) {
          sizes.push([bitmap.width, bitmap.height]);
          test.drawImage(bitmap, bitmap.width - 1, bitmap.height - 1, 1, 1, 0, 0, 1, 1);
          if (test.getImageData(0, 0, 1, 1).data[3] !== 255) throw new Error('长图末端像素不可读');
          test.clearRect(0, 0, 1, 1);
        }
      }
      samples.push(elapsed);
    } finally { for (const bitmap of bitmaps) bitmap.close(); }
  }
  return { sizes, jpegBytes: files.reduce((sum, file) => sum + file.size, 0),
    decodedBytes: sizes.reduce((sum, [w, h]) => sum + w * h * 4, 0),
    decodeTotal: quantiles(samples), decodeItem: quantiles(itemSamples), repeats: samples.length };
}

function canvasPixel(w, h) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  try {
    const g = canvas.getContext('2d', { willReadFrequently: true });
    g.fillStyle = '#d2512b';
    g.fillRect(w - 1, h - 1, 1, 1);
    return g.getImageData(w - 1, h - 1, 1, 1).data[0] === 210;
  } catch { return false; }
  finally { canvas.width = 0; }
}

async function bitmapPixel(w, h) {
  const source = new OffscreenCanvas(1, 1);
  const g = source.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#d2512b';
  g.fillRect(0, 0, 1, 1);
  let resized, corner;
  try {
    resized = await createImageBitmap(source, { resizeWidth: w, resizeHeight: h });
    if (resized.width !== w || resized.height !== h) return false;
    corner = await createImageBitmap(resized, w - 1, h - 1, 1, 1);
    g.clearRect(0, 0, 1, 1);
    g.drawImage(corner, 0, 0);
    return g.getImageData(0, 0, 1, 1).data[0] === 210;
  } catch { return false; }
  finally { resized?.close(); corner?.close(); }
}

async function jpegLine(w, h) {
  const canvas = new OffscreenCanvas(w, h);
  let bitmap, phase = '编码';
  try {
    const g = canvas.getContext('2d');
    g.fillStyle = '#aaa';
    g.fillRect(0, 0, w, h);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: .8 });
    phase = '解码';
    bitmap = await createImageBitmap(blob);
    phase = '读回';
    const pixel = new OffscreenCanvas(1, 1).getContext('2d');
    pixel.drawImage(bitmap, w - 1, h - 1, 1, 1, 0, 0, 1, 1);
    return bitmap.width === w && bitmap.height === h && pixel.getImageData(0, 0, 1, 1).data[0] > 160
      ? null : phase;
  } catch { return phase; }
  finally { bitmap?.close(); canvas.width = 0; }
}

async function axisLimit(predicate) {
  // 薄条单独验证边长，避免与大面积分配失败混淆。
  const cap = 2 ** 23;
  let good = 1, bad = 1;
  while (bad <= cap && await predicate(bad)) {
    good = bad;
    bad *= 2;
  }
  if (good === cap) return { maxPassed: good, firstFailed: null };
  while (bad - good > 1) {
    const mid = Math.floor((good + bad) / 2);
    if (await predicate(mid)) good = mid;
    else bad = mid;
  }
  return { maxPassed: good, firstFailed: bad };
}

async function limits() {
  async function jpegLimit(test) {
    const result = await axisLimit(async n => (await test(n)) === null);
    return { ...result, phase: result.firstFailed && await test(result.firstFailed) };
  }
  return {
    method: '单像素厚，二分后读回远端像素；ImageBitmap 用 resize 生成并裁取远端像素',
    canvas: { width: await axisLimit(n => canvasPixel(n, 1)), height: await axisLimit(n => canvasPixel(1, n)),
      long: canvasPixel(longWidth, longHeight) },
    imageBitmap: { width: await axisLimit(n => bitmapPixel(n, 1)), height: await axisLimit(n => bitmapPixel(1, n)),
      long: await bitmapPixel(longWidth, longHeight) },
    jpegPipeline: { width: await jpegLimit(n => jpegLine(n, 1)), height: await jpegLimit(n => jpegLine(1, n)) },
  };
}

function mixedRender(bitmaps, size, boards, index, thumbs, motion) {
  const surface = canvasSurface();
  const { w, h } = vue();
  let maxLong = 0, maxTilesPerBoard = 0, maxVisible = 0;
  return {
    draw(u) {
      const cam = motion === 'pan' ? panCamera(boards, w, h, .35, u) : zoomCamera(boards, w, h, .12, .9, u);
      const { x0, x1, y0, y1 } = surface.begin(cam);
      const visible = index.query(x0, y0, x1, y1);
      maxVisible = Math.max(maxVisible, visible.size);
      let numLong = 0;
      for (const b of visible) {
        if (b.long) numLong++;
        paintBoard(surface.g, b, cam.s, (g, board) => {
          if (!board.long) paintBitmap(g, board, thumbs[board.th]);
          else if (size !== 'tiles') paintBitmap(g, board, bitmaps[0]);
          else {
            let tiles = 0;
            const contentHeight = board.h - 12;
            for (let i = 0; i < bitmaps.length; i++) {
              const bitmap = bitmaps[i];
              const y = board.y + 6 + contentHeight * i * tileHeight / longHeight;
              const height = contentHeight * bitmap.height / longHeight;
              if (y + height <= y0 || y >= y1) continue;
              g.drawImage(bitmap, board.x + 6, y, board.w - 12, height);
              tiles++;
            }
            maxTilesPerBoard = Math.max(maxTilesPerBoard, tiles);
          }
        });
      }
      maxLong = Math.max(maxLong, numLong);
    },
    dispose: surface.dispose,
    result: () => ({ maxLong, maxVisible, maxTilesPerBoard, largestTileMiB: longWidth * tileHeight * 4 / MiB }),
  };
}

export async function mixed() {
  await record('mixed/limits', limits);
  const boards = mixedBoards();
  await save('mixed/boards', { sizes: boards.sizes, counts: boards.counts });
  const files = await longFixtures();
  for (const [name, blobs] of Object.entries(files)) {
    await record('mixed/' + name + '/decode', () => sampleDecode(blobs));
  }
  if (q.has('decode-only')) return;
  const index = buildIndex(boards);
  const thumbs = await smallThumbs();
  try {
    for (const [name, blobs] of Object.entries(files)) {
      const prefix = 'mixed/' + name;
      let bitmaps;
      try {
        bitmaps = await decodeMany(blobs);
        for (const motion of ['pan', 'zoom']) {
          const label = prefix + '/' + motion;
          await record(label, () => measure(label, async () => mixedRender(bitmaps, name, boards, index, thumbs, motion)));
        }
      } catch (error) {
        for (const motion of ['pan', 'zoom']) await record(prefix + '/' + motion, () => { throw error; });
      } finally { for (const bitmap of bitmaps ?? []) bitmap.close(); }
    }
  } finally { for (const image of thumbs) image.close(); }
}
