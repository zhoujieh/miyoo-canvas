// S1 性能探针：三种渲染底层（DOM 全量 / DOM 视口裁剪 / Canvas2D）+ 实时页面层。纯浏览器内置能力，无依赖。
'use strict';
const BW = 390, BH = 844, GAP = 60, CW = BW + GAP, CH = BH + GAP;
const TW = 260, TH = 563; // 缩略图像素
const q = new URLSearchParams(location.search);
const stage = document.getElementById('stage');
const bar = document.getElementById('bar');
const say = (t) => { bar.textContent = t; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const raf = () => new Promise(r => requestAnimationFrame(r));
const post = (tag, data) => fetch('/results', { method: 'POST', body: JSON.stringify({ tag, data }) }).catch(() => {});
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

// ---- LOD（三档语义缩放里与渲染相关的两档；第三档由 LiveLayer 负责）----
const lodOf = (s) => s < 0.12 ? 'vec' : 'thumb';

// ---- 渲染底层 ----
function domRenderer({ cull }) {
  const world = document.createElement('div'); world.className = 'world'; stage.appendChild(world);
  const els = new Map(); let boards, index, lastLod = '', vis = new Set();
  function mk(b) {
    const e = document.createElement('div'); e.className = 'b';
    e.style.cssText = `left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px`;
    const img = document.createElement('img'); img.decoding = 'async'; img.loading = 'lazy'; img.src = THUMBS[b.th].url;
    const sp = document.createElement('span'); sp.textContent = b.t; e.append(img, sp); return e;
  }
  return {
    name: cull ? 'dom-cull' : 'dom-all',
    setup(bs) {
      boards = bs; index = buildIndex(bs);
      if (!cull) { const f = document.createDocumentFragment(); for (const b of bs.arr) { const e = mk(b); els.set(b.i, e); f.appendChild(e); } world.appendChild(f); }
    },
    frame(cam, VW, VH) {
      const s = cam.s, lod = lodOf(s);
      world.style.transform = `translate(${-cam.x * s}px,${-cam.y * s}px) scale(${s})`;
      if (lod !== lastLod) { world.className = 'world ' + (lod === 'vec' ? 'vec' : ''); lastLod = lod; }
      if (cull) {
        const nv = index.query(cam.x - 200, cam.y - 200, cam.x + VW / s + 200, cam.y + VH / s + 200);
        for (const b of vis) if (!nv.has(b)) { els.get(b.i).remove(); els.delete(b.i); }
        for (const b of nv) if (!vis.has(b)) { const e = mk(b); els.set(b.i, e); world.appendChild(e); }
        vis = nv;
      }
    },
    drawn() { return cull ? vis.size : boards.arr.length; },
    destroy() { world.remove(); els.clear(); }
  };
}

function canvasRenderer({ lru = 96 }) {
  const cv = document.createElement('canvas'); stage.appendChild(cv);
  const g = cv.getContext('2d'); let boards, index, dpr = window.devicePixelRatio || 1, VWc = 0, VHc = 0, drawn = 0;
  const cache = new Map(); // th -> ImageBitmap（LRU）
  const pending = new Set();
  function bitmap(th) {
    let bm = cache.get(th);
    if (bm) { cache.delete(th); cache.set(th, bm); return bm; }
    if (!pending.has(th)) {
      pending.add(th);
      createImageBitmap(THUMBS[th].blob).then(b => { pending.delete(th); cache.set(th, b); while (cache.size > lru) { const k = cache.keys().next().value; cache.get(k).close(); cache.delete(k); } });
    }
    return null;
  }
  return {
    name: 'canvas2d',
    setup(bs) { boards = bs; index = buildIndex(bs); },
    frame(cam, VW, VH) {
      if (VW !== VWc || VH !== VHc) { VWc = VW; VHc = VH; cv.width = VW * dpr; cv.height = VH * dpr; cv.style.width = VW + 'px'; cv.style.height = VH + 'px'; }
      const s = cam.s, lod = lodOf(s);
      g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, cv.width, cv.height);
      g.setTransform(dpr * s, 0, 0, dpr * s, -cam.x * s * dpr, -cam.y * s * dpr);
      const vis = index.query(cam.x - 50, cam.y - 50, cam.x + VW / s + 50, cam.y + VH / s + 50);
      drawn = vis.size;
      g.lineWidth = 6; g.strokeStyle = '#8a8fa3'; g.fillStyle = '#fff';
      for (const b of vis) {
        g.beginPath(); g.roundRect(b.x, b.y, b.w, b.h, 24); g.fill(); g.stroke();
        if (lod === 'thumb') { const bm = bitmap(b.th); if (bm) g.drawImage(bm, b.x + 6, b.y + 6, b.w - 12, b.h - 12); }
        if (s > 0.06) { g.fillStyle = '#334'; g.font = '60px system-ui'; g.fillText(b.t, b.x + 24, b.y + 76); g.fillStyle = '#fff'; }
      }
    },
    drawn() { return drawn; },
    destroy() { cv.remove(); for (const b of cache.values()) b.close(); cache.clear(); }
  };
}

// ---- 实时页面层：按距离视口中心预算 K 个 iframe（DOM 叠加，与世界同坐标）----
function liveLayer(K) {
  const world = document.createElement('div'); world.className = 'world'; stage.appendChild(world);
  const live = new Map(); let boards, index, created = 0, destroyed = 0;
  return {
    setup(bs) { boards = bs; index = buildIndex(bs); },
    frame(cam, VW, VH) {
      const s = cam.s;
      world.style.transform = `translate(${-cam.x * s}px,${-cam.y * s}px) scale(${s})`;
      let want = new Set();
      if (K > 0 && s >= 0.6) {
        const vis = [...index.query(cam.x, cam.y, cam.x + VW / s, cam.y + VH / s)];
        const cx = cam.x + VW / s / 2, cy = cam.y + VH / s / 2;
        vis.sort((a, b) => Math.hypot(a.x + BW / 2 - cx, a.y + BH / 2 - cy) - Math.hypot(b.x + BW / 2 - cx, b.y + BH / 2 - cy));
        want = new Set(vis.slice(0, K).map(b => b.i));
      }
      for (const [i, f] of live) if (!want.has(i)) { f.src = 'about:blank'; f.remove(); live.delete(i); destroyed++; }
      for (const i of want) if (!live.has(i)) {
        const b = boards.arr[i], f = document.createElement('iframe');
        f.style.cssText = `left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px`;
        f.src = `http://p.canvas.localhost:47720/page/${i}`; world.appendChild(f); live.set(i, f); created++;
      }
    },
    stats() { return { live: live.size, created, destroyed }; },
    frames() { return live; },
    destroy() { for (const f of live.values()) f.remove(); world.remove(); }
  };
}

// ---- 相机路径 ----
const ease = (t) => t < .5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
function path(kind, bs, VW, VH, D) {
  return (t) => {
    const u = Math.min(1, t / D);
    if (kind === 'pan-vec' || kind === 'pan-thumb') {
      const s = kind === 'pan-vec' ? 0.08 : 0.35;
      const maxX = Math.max(0, bs.W - VW / s), maxY = Math.max(0, bs.H - VH / s);
      return { s, x: maxX * ease(u), y: maxY * (0.5 - 0.5 * Math.cos(u * Math.PI * 2)) };
    }
    if (kind === 'zoom') {
      const lo = 0.05, hi = 1.0, k = u < .5 ? u * 2 : (1 - u) * 2, s = lo * Math.pow(hi / lo, ease(k));
      const wx = bs.W / 2, wy = bs.H / 2; return { s, x: wx - VW / s / 2, y: wy - VH / s / 2 };
    }
    if (kind === 'pan-live') { // s=0.9，在一行里横移约 3 张板
      const s = 0.9; return { s, x: 400 + 3 * CW * ease(u) - VW / s / 2 + BW / 2, y: 40 };
    }
    throw new Error(kind);
  };
}

async function untilUnthrottled(maxMs = 180000) {
  const t0 = performance.now();
  for (;;) {
    const d = []; let l = 0;
    for (let k = 0; k < 12; k++) { await raf(); const n = performance.now(); if (l) d.push(n - l); l = n; if (d.length > 2 && d[d.length - 1] > 200) break; }
    if (pct(d, .5) <= 20 && d.every(x => x < 200)) return performance.now() - t0;
    say('等待页面恢复前台（rAF 被降频）…');
    if (performance.now() - t0 > maxMs) throw new Error('throttled too long');
    await sleep(1000);
  }
}
async function runScenario(mk, nBoards, kind, D = 2500, K = 0) {
  for (let attempt = 1; ; attempt++) {
    const r = await runScenarioOnce(mk, nBoards, kind, D, K);
    if (r.p50 <= 25 || attempt >= 4) return Object.assign(r, { attempt });
    await sleep(1000);
  }
}
async function runScenarioOnce(mk, nBoards, kind, D = 2500, K = 0) {
  await untilUnthrottled(); // 窗口被遮挡/失焦时 rAF 会被降到 1 fps，必须等恢复正常才有效
  const bs = makeBoards(nBoards), VW = stage.clientWidth, VH = stage.clientHeight;
  const m0 = await ps(), h0 = heap();
  const R = mk(); R.setup(bs);
  const L = liveLayer(K); L.setup(bs);
  const cam = path(kind, bs, VW, VH, D);
  await raf(); await raf();
  const deltas = [], jsms = []; let last = 0, t0 = 0, drawnMax = 0;
  await new Promise((resolve) => {
    function tick(ts) {
      if (!t0) t0 = ts;
      const t = ts - t0, c = cam(t);
      const a = performance.now(); R.frame(c, VW, VH); L.frame(c, VW, VH); jsms.push(performance.now() - a);
      drawnMax = Math.max(drawnMax, R.drawn());
      if (last) deltas.push(ts - last); last = ts;
      if (t >= D) return resolve();
      requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  });
  const m1 = await ps(), h1 = heap();
  const res = { rssMiB: m1 && m0 ? m1.mib - m0.mib : null, heapMiB: h1 - h0, renderer: R.name, n: nBoards, kind, K, frames: deltas.length, fps: +(1000 / (deltas.reduce((a, b) => a + b, 0) / deltas.length)).toFixed(1),
    p50: pct(deltas, .5), p95: pct(deltas, .95), p99: pct(deltas, .99), max: +Math.max(...deltas).toFixed(1), over33: deltas.filter(d => d > 33.4).length,
    jsP50: pct(jsms, .5), jsP95: pct(jsms, .95), drawnMax, live: L.stats() };
  R.destroy(); L.destroy(); await raf();
  return res;
}

const RENDERERS = {
  'dom-all': () => domRenderer({ cull: false }),
  'dom-cull': () => domRenderer({ cull: true }),
  'canvas2d': () => canvasRenderer({}),
  'none': () => ({ name: 'none', setup() {}, frame() {}, drawn() { return 0; }, destroy() {} }),
};

// ---- 套件 ----
async function suiteRender(sizes = [100, 300, 1000, 3000], renderers = ['none', 'dom-all', 'dom-cull', 'canvas2d'], kinds = ['pan-vec', 'pan-thumb', 'zoom']) {
  await makeThumbs();
  const out = [];
  for (const n of sizes) for (const r of renderers) for (const k of kinds) {
    if (r === 'none' && n !== sizes[0]) continue;
    say(`render ${r} n=${n} ${k}`);
    try {
      const res = await Promise.race([runScenario(RENDERERS[r], n, k), sleep(30000).then(() => { throw new Error('timeout'); })]);
      out.push(res); await post(`render/${r}/${n}/${k}`, res);
    } catch (e) { const res = { renderer: r, n, kind: k, error: String(e) }; out.push(res); await post(`render/${r}/${n}/${k}`, res); }
    await sleep(300);
  }
  return out;
}

async function suiteLive(renderer = 'canvas2d', n = 300, Ks = [0, 1, 2, 4, 8, 16]) {
  await makeThumbs(); const out = [];
  for (const K of Ks) { say(`live K=${K}`); const r = await runScenario(RENDERERS[renderer], n, 'pan-live', 4000, K); out.push(r); await post(`live/${renderer}/${K}`, r); await sleep(500); }
  return out;
}

async function ps() { try { return await (await fetch('/ps')).json(); } catch { return null; } }
const heap = () => performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null;

// 连续聚焦：每次聚焦一张新板（创建 iframe 并等 load），销毁上一张；记录堆与进程 RSS
async function suiteFocus(rounds = 30, blankFirst = true) {
  await makeThumbs();
  const bs = makeBoards(300), R = RENDERERS['canvas2d'](); R.setup(bs);
  const world = document.createElement('div'); world.className = 'world'; stage.appendChild(world);
  const VW = stage.clientWidth, VH = stage.clientHeight, s = 0.9;
  const samples = []; let cur = null; const loadMs = [];
  const base = { rss: (await ps()), heap: heap() };
  for (let k = 0; k < rounds; k++) {
    const i = (k * 37) % 300, b = bs.arr[i];
    const cam = { s, x: b.x + BW / 2 - VW / s / 2, y: b.y + BH / 2 - VH / s / 2 };
    R.frame(cam, VW, VH); world.style.transform = `translate(${-cam.x * s}px,${-cam.y * s}px) scale(${s})`;
    if (cur) { if (blankFirst) cur.src = 'about:blank'; cur.remove(); }
    const f = document.createElement('iframe'); f.style.cssText = `left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px`;
    const t0 = performance.now(); const loaded = new Promise(r => f.addEventListener('load', () => r(performance.now() - t0), { once: true }));
    f.src = `http://p.canvas.localhost:47720/page/${i}`; world.appendChild(f); cur = f;
    loadMs.push(await loaded); await sleep(250);
    if (k % 5 === 4) { say(`focus ${k + 1}/${rounds}`); samples.push({ k: k + 1, heap: heap(), rss: (await ps()) }); }
  }
  if (cur) cur.remove(); world.remove(); R.destroy(); await sleep(1500);
  const end = { heap: heap(), rss: await ps() };
  return { blankFirst, rounds, base, samples, end, loadP50: pct(loadMs, .5), loadP95: pct(loadMs, .95) };
}

// 已就绪页面单次刷新：重设 src 到 load 事件
async function suiteRefresh(delays = [0, 300], reps = 20) {
  const out = [];
  for (const d of delays) {
    const f = document.createElement('iframe'); f.style.cssText = 'left:0;top:0;width:390px;height:844px'; stage.appendChild(f);
    const ms = [];
    for (let k = 0; k < reps + 1; k++) {
      const t0 = performance.now(); const p = new Promise(r => f.addEventListener('load', () => r(performance.now() - t0), { once: true }));
      f.src = `http://p.canvas.localhost:47720/page/${k % 7}?delay=${d}&r=${k}`; const v = await p; if (k) ms.push(v); await sleep(100);
    }
    f.remove(); out.push({ serverDelayMs: d, reps, p50: pct(ms, .5), p95: pct(ms, .95), max: +Math.max(...ms).toFixed(1) });
  }
  return out;
}

async function env() {
  // 估测显示刷新间隔
  const d = []; let l = 0; for (let k = 0; k < 90; k++) { const t = await raf(); const n = performance.now(); if (l) d.push(n - l); l = n; }
  return { ua: navigator.userAgent, dpr: devicePixelRatio, inner: [innerWidth, innerHeight], stage: [stage.clientWidth, stage.clientHeight], idleFrameP50: pct(d, .5), idleFrameP95: pct(d, .95), memoryApi: !!performance.memory, cores: navigator.hardwareConcurrency, thumbBytesAvg: THUMBS ? Math.round(THUMBS.reduce((a, b) => a + b.bytes, 0) / THUMBS.length) : null };
}

window.S1 = { suiteRender, suiteLive, suiteFocus, suiteRefresh, env, makeThumbs, post, sleep };
(async () => {
  const suite = q.get('suite'); if (!suite) { say('ready (use ?suite=env|render|live|focus|refresh)'); return; }
  if (['heavy', 'thumbs', 'edges', 'mixed', 'bigview'].includes(suite)) {
    await import('./s1b.js');
    return;
  }
  await makeThumbs();
  try {
    let r;
    if (suite === 'env') r = await env();
    else if (suite === 'render') r = await suiteRender(q.get('sizes') ? q.get('sizes').split(',').map(Number) : undefined, q.get('r') ? q.get('r').split(',') : undefined, q.get('k') ? q.get('k').split(',') : undefined);
    else if (suite === 'live') r = await suiteLive(q.get('r') || 'canvas2d');
    else if (suite === 'focus') r = [await suiteFocus(Number(q.get('rounds') || 30), true), await suiteFocus(Number(q.get('rounds') || 30), false)];
    else if (suite === 'refresh') r = await suiteRefresh();
    await post('suite/' + suite, r); say('DONE ' + suite); document.title = 'DONE ' + suite;
  } catch (e) { say('ERR ' + e); await post('suite/' + suite + '/err', String(e && e.stack || e)); document.title = 'ERR'; }
})();
