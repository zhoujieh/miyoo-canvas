// Canvas2D surface and board primitives adapted from S1/S1b.
const BW = 390, BH = 844, GAP = 60, CW = BW + GAP, CH = BH + GAP;
const TW = 260, TH = 563; // 缩略图像素
const stage = document.getElementById('stage');
const bar = document.getElementById('bar');
const say = (t) => { bar.textContent = t; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(2); };

// ---- 合成数据 ----
function makeBoards(n) {
  const cols = Math.max(1, Math.round(Math.sqrt(n * 1.4)));
  const arr = [];
  for (let i = 0; i < n; i++) arr.push({ i, x: (i % cols) * CW, y: Math.floor(i / cols) * CH, w: BW, h: BH, t: 'P' + i, th: i % 60 });
  return { arr, cols, rows: Math.ceil(n / cols), W: cols * CW, H: Math.ceil(n / cols) * CH };
}
// 空间索引：均匀桶（真实布局不规则时同样适用）
function buildIndex(boards, cell = 1000) {
  const m = new Map();
  for (const b of boards.arr) {
    for (let gx = Math.floor(b.x / cell); gx <= Math.floor((b.x + b.w) / cell); gx++)
      for (let gy = Math.floor(b.y / cell); gy <= Math.floor((b.y + b.h) / cell); gy++) {
        const k = gx * 100003 + gy; let l = m.get(k); if (!l) m.set(k, l = []); l.push(b);
      }
  }
  return { cell, m, query(x0, y0, x1, y1) {
    const out = new Set();
    for (let gx = Math.floor(x0 / cell); gx <= Math.floor(x1 / cell); gx++)
      for (let gy = Math.floor(y0 / cell); gy <= Math.floor(y1 / cell); gy++) {
        const l = m.get(gx * 100003 + gy); if (l) for (const b of l) if (b.x < x1 && b.x + b.w > x0 && b.y < y1 && b.y + b.h > y0) out.add(b);
      }
    return out;
  } };
}
let THUMBS = null; // [{blob,url}]
async function makeThumbs() {
  if (THUMBS) return THUMBS;
  THUMBS = [];
  for (let k = 0; k < 60; k++) {
    const c = new OffscreenCanvas(TW, TH), g = c.getContext('2d'), hue = (k * 47) % 360;
    g.fillStyle = `hsl(${hue} 40% 96%)`; g.fillRect(0, 0, TW, TH);
    g.fillStyle = `hsl(${hue} 60% 45%)`; g.fillRect(0, 0, TW, 52);
    for (let r = 0; r < 9; r++) { g.fillStyle = '#fff'; g.fillRect(10, 64 + r * 58, TW - 20, 48); g.fillStyle = `hsl(${hue} 60% 55%)`; g.fillRect(18, 100 + r * 58, ((r * 37 + k * 13) % 80 + 10) * 1.9, 6); g.fillStyle = '#555'; g.fillRect(18, 74 + r * 58, 90, 8); }
    g.fillStyle = '#fff'; g.font = '28px system-ui'; g.fillText('' + k, 14, 36);
    const blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
    THUMBS.push({ blob, url: URL.createObjectURL(blob), bytes: blob.size });
  }
  return THUMBS;
}

const vue = () => ({ w: stage.clientWidth, h: stage.clientHeight, dpr: devicePixelRatio });
export function canvasSurface() {
  const { w, h, dpr } = vue();
  const cv = document.createElement('canvas');
  cv.width = Math.round(w * dpr);
  cv.height = Math.round(h * dpr);
  cv.style.width = w + 'px';
  cv.style.height = h + 'px';
  stage.append(cv);
  const g = cv.getContext('2d');
  const begin = cam => {
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, cv.width, cv.height);
    const scale = dpr * cam.s;
    g.setTransform(scale, 0, 0, scale, -cam.x * scale, -cam.y * scale);
    return { x0: cam.x, y0: cam.y, x1: cam.x + w / cam.s, y1: cam.y + h / cam.s };
  };
  return { g, w, h, begin, dimensions: [cv.width, cv.height], dispose: () => { cv.remove(); cv.width = 0; } };
}

export function paintBoard(g, b, s, paintImage) {
  g.beginPath();
  g.roundRect(b.x, b.y, b.w, b.h, 24);
  g.fillStyle = '#fff';
  g.fill();
  g.lineWidth = 6;
  g.strokeStyle = '#8a8fa3';
  g.stroke();
  paintImage?.(g, b);
  if (s > .06) {
    g.fillStyle = '#334';
    g.font = '42px system-ui';
    g.fillText(b.t, b.x + 24, b.y + 62);
  }
}

export function paintBitmap(g, b, bitmap) {
  g.drawImage(bitmap, b.x + 6, b.y + 6, b.w - 12, b.h - 12);
}

export function boardLayer(boards, thumbs) {
  const surface = canvasSurface();
  const index = buildIndex(boards);
  const draw = cam => {
    const box = surface.begin(cam);
    const visible = index.query(box.x0, box.y0, box.x1, box.y1);
    for (const b of visible) {
      paintBoard(surface.g, b, cam.s, cam.s >= .12 && thumbs
        ? (g, board) => paintBitmap(g, board, thumbs[board.th]) : undefined);
    }
    return box;
  };
  return { ...surface, draw };
}

export async function smallThumbs() {
  const thumbs = await makeThumbs();
  const images = [];
  try {
    for (const thumb of thumbs) images.push(await createImageBitmap(thumb.blob));
    return images;
  } catch (error) {
    for (const image of images) image.close();
    throw error;
  }
}

export { BW, BH, CW, CH, GAP, stage, say, sleep, pct, makeBoards };
