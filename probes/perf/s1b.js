// S1b 共用测量入口。S1 的渲染与相机辅助函数来自 render.js。
export const MiB = 1024 ** 2;
export const vue = () => ({ w: stage.clientWidth, h: stage.clientHeight, dpr: devicePixelRatio });
export const quantiles = samples => ({
  p50: pct(samples, .5), p95: pct(samples, .95), p99: pct(samples, .99),
  max: samples.length ? pct(samples, 1) : null,
});
export const runId = q.get('run') ?? new Date().toISOString();
const failedKeys = [];

export async function save(key, data) {
  const response = await fetch('/results', {
    method: 'POST',
    body: JSON.stringify({ tag: 's1b/' + key, data: { ...data, run: runId } }),
  });
  if (!response.ok) throw new Error('写入结果失败 ' + response.status);
}

export async function record(key, fn) {
  say('实测 ' + key);
  try { await save(key, await fn()); }
  catch (error) {
    failedKeys.push(key);
    await save(key, { error: String(error.stack ?? error), rejected: error.rejected });
  }
}

function collect(duration, draw) {
  return new Promise((resolve, reject) => {
    const deltas = [], js = [];
    const initial = vue();
    let first, last, id;
    let hidden = document.hidden;
    const visibility = () => { hidden ||= document.hidden; };
    document.addEventListener('visibilitychange', visibility);
    const timer = setTimeout(() => finish(new Error('动画帧等待超时')), 12000);
    function finish(error) {
      clearTimeout(timer);
      cancelAnimationFrame(id);
      document.removeEventListener('visibilitychange', visibility);
      if (error) reject(error);
      else resolve({ ...quantiles(deltas), over33: deltas.filter(ms => ms > 33).length,
        oneSecondGaps: deltas.filter(ms => ms >= 900 && ms <= 1150).length,
        jsP95: pct(js, .95), frames: deltas.length, hidden, view: initial,
        resized: JSON.stringify(initial) !== JSON.stringify(vue()) });
    }
    function tick(ts) {
      try {
        first ??= ts;
        if (last !== undefined) deltas.push(ts - last);
        last = ts;
        const elapsed = ts - first;
        if (draw) {
          const start = performance.now();
          draw(Math.min(1, elapsed / duration), elapsed);
          js.push(performance.now() - start);
        }
        if (elapsed >= duration) finish();
        else id = requestAnimationFrame(tick);
      } catch (error) { finish(error); }
    }
    id = requestAnimationFrame(tick);
  });
}

export async function foreground(label) {
  const start = performance.now();
  for (;;) {
    const idle = await collect(185);
    if (!idle.hidden && idle.p50 <= 25 && idle.max < 200) return performance.now() - start;
    say('等待页面恢复前台（rAF 被降频）… ' + label);
    if (performance.now() - start > 120000) throw new Error('等待页面恢复前台超时');
    await sleep(500);
  }
}

export async function measure(label, prepare, duration = 2500) {
  const rejected = [];
  let waitedMs = 0;
  for (let attempt = 1; attempt <= 4; attempt++) {
    say('实测 ' + label + ' · ' + attempt);
    waitedMs += await foreground(label).catch(error => {
      error.rejected = rejected;
      throw error;
    });
    const job = await prepare();
    try {
      const tasks = [];
      const observer = PerformanceObserver.supportedEntryTypes.includes('longtask')
        ? new PerformanceObserver(list => tasks.push(...list.getEntries())) : null;
      observer?.observe({ entryTypes: ['longtask'] });
      const start = performance.now();
      let timing, end;
      try {
        timing = await collect(duration, job.draw);
        end = performance.now();
        await sleep(0);
        tasks.push(...(observer?.takeRecords() ?? []));
      } finally {
        observer?.disconnect();
      }
      const sampled = tasks.filter(task => task.startTime >= start && task.startTime <= end);
      const taskStats = {
        longTasks: observer ? sampled.length : null,
        longTaskMs: observer ? Math.round(sampled.reduce((total, task) => total + task.duration, 0)) : null,
      };
      if (!timing.hidden && !timing.resized && timing.oneSecondGaps < 2 && timing.p50 <= 25) {
        return {
          ...timing, attempt, waitedMs: Math.round(waitedMs), rejected,
          ...taskStats,
          ...await job.result?.(),
        };
      }
      rejected.push({ ...timing, ...taskStats, ...job.diagnostics?.() });
    } finally {
      await job.dispose?.();
    }
    await sleep(500);
  }
  const error = new Error('四次测量均遇到不可见、视口改变、约 1 秒一帧或帧间隔 P50 > 25 ms');
  throw Object.assign(error, { rejected });
}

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

export function panCamera(boards, w, h, s, u) {
  const x = Math.max(0, boards.W - w / s) * (.15 + .7 * ease(u));
  const y = Math.max(0, boards.H - h / s) * (.38 + .24 * ease(u));
  return { x, y, s };
}

export function zoomCamera(boards, w, h, low, high, u) {
  const s = low * (high / low) ** ease(1 - Math.abs(2 * u - 1));
  return { x: boards.W * .48 - w / s / 2, y: boards.H * .47 - h / s / 2, s };
}

const suites = {
  heavy: async () => (await import('./s1b-heavy.js')).heavy(),
  thumbs: async () => (await import('./s1b-thumbs.js')).thumbs(),
  edges: async () => (await import('./s1b-edges.js')).edges(),
  mixed: async () => (await import('./s1b-mixed.js')).mixed(),
  bigview: async () => (await import('./s1b-heavy.js')).bigview(),
};

const suite = q.get('suite');
let started = false;
async function run() {
  if (started) return;
  started = true;
  let prefix = suite;
  if (suite === 'bigview') prefix += '/' + (q.get('size') ?? 'native');
  if (suite === 'heavy' && q.has('cases')) prefix += '/retry';
  try {
    await save(prefix + '/baseline', {
      ...await measure(prefix + '/baseline', async () => ({}), 1500),
      ua: navigator.userAgent, inner: [innerWidth, innerHeight], cores: navigator.hardwareConcurrency,
    });
    await suites[suite]();
    await save(prefix + '/done', { ok: failedKeys.length === 0, failedKeys });
    const status = failedKeys.length ? '完成但有失败场景 ' : '完成 ';
    say(status + prefix);
    document.title = status + prefix;
  } catch (error) {
    await save(prefix + '/done', { error: String(error.stack ?? error), rejected: error.rejected });
    say('失败 ' + prefix + ' ' + error);
    document.title = '失败 ' + prefix;
  }
}

window.S1b = { run };
say('准备 ' + suite);
if (!q.has('manual')) void run();
