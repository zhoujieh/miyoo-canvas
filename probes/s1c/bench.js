export const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const raf = () => new Promise(resolve => requestAnimationFrame(resolve));
export const viewSize = stage => ({ w: stage.clientWidth, h: stage.clientHeight, dpr: devicePixelRatio });
export const cases = ['pan-vec', 'pan-thumb', 'zoom', 'pan-live', 'zoom-live'];
const ease = u => u < .5 ? 2 * u * u : 1 - (-2 * u + 2) ** 2 / 2;

export function path(kind, b, { w, h }, u) {
  const midX = (b.minX + b.maxX) / 2, midY = (b.minY + b.maxY) / 2;
  const pulse = ease(1 - Math.abs(2 * u - 1));
  if (kind === 'zoom' || kind === 'zoom-live') {
    const live = kind === 'zoom-live';
    const low = live ? .6 : .05;
    const s = low * (1 / low) ** pulse;
    return { s, x: (live ? b.minX + 1100 : midX) - w / s / 2,
      y: (live ? b.minY + 990 : midY) - h / s / 2 };
  }
  if (kind === 'pan-live') {
    const s = .9;
    return { s, x: b.minX + 800 + 3 * 465 * ease(u) - w / s / 2,
      y: b.minY + 990 - h / s / 2 };
  }
  const s = kind === 'pan-vec' ? .08 : .35;
  const px = Math.max(w / s * .2, b.maxX - b.minX - w / s);
  const py = Math.max(h / s * .1, b.maxY - b.minY - h / s);
  return { s, x: midX - w / s / 2 + px * (ease(u) - .5),
    y: midY - h / s / 2 - py * .5 * Math.cos(2 * Math.PI * u) };
}

function quantile(values, q) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? +sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))].toFixed(2) : null;
}

function collect(stage, duration, draw) {
  return new Promise((resolve, reject) => {
    const startSize = viewSize(stage), gaps = [], js = [];
    const tasks = [];
    const observer = PerformanceObserver.supportedEntryTypes.includes('longtask')
      ? new PerformanceObserver(list => tasks.push(...list.getEntries())) : null;
    observer?.observe({ entryTypes: ['longtask'] });
    let first, last, frame, start, end;
    let hidden = document.hidden, resized = false;
    const visibility = () => { hidden ||= document.hidden; };
    document.addEventListener('visibilitychange', visibility);
    const resize = new ResizeObserver(() => { resized ||= JSON.stringify(startSize) !== JSON.stringify(viewSize(stage)); });
    resize.observe(stage);
    const timer = setTimeout(() => finish(new Error('动画帧等待超时')), 12000);
    async function finish(error) {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      document.removeEventListener('visibilitychange', visibility);
      resize.disconnect();
      if (draw && !error) await delay(0);
      tasks.push(...(observer?.takeRecords() ?? []));
      observer?.disconnect();
      if (error) return reject(error);
      const measuredTasks = tasks.filter(task => task.startTime >= start && task.startTime <= end);
      resolve({
        p50: quantile(gaps, .5), p95: quantile(gaps, .95), p99: quantile(gaps, .99),
        max: quantile(gaps, 1), over33: gaps.filter(gap => gap > 33).length,
        over900: gaps.filter(gap => gap >= 900).length, frames: gaps.length,
        jsP95: quantile(js, .95), longTasks: observer ? measuredTasks.length : null,
        longTaskMs: observer ? measuredTasks.reduce((sum, task) => sum + task.duration, 0) : null,
        hidden, resized, view: startSize, frameGapsMs: gaps, frameJsMs: js,
      });
    }
    function tick(ts) {
      try {
        first ??= ts;
        if (last !== undefined) gaps.push(ts - last);
        last = ts;
        const elapsed = ts - first;
        if (draw) {
          const before = performance.now();
          start ??= before;
          draw(Math.min(1, elapsed / duration), ts);
          end = performance.now();
          js.push(end - before);
        }
        if (elapsed >= duration) void finish();
        else frame = requestAnimationFrame(tick);
      } catch (error) { void finish(error); }
    }
    frame = requestAnimationFrame(tick);
  });
}

export async function foreground(stage, say) {
  const start = performance.now();
  for (;;) {
    const idle = await collect(stage, 185);
    if (!idle.hidden && !idle.resized && idle.p50 <= 25 && idle.max < 200) return {
      ...idle, waitedMs: Math.round(performance.now() - start),
    };
    if (performance.now() - start > 60000) {
      throw Object.assign(new Error('等待前台帧率恢复超时'), { idle });
    }
    say('等待前台帧率恢复');
    await delay(300);
  }
}

async function memory() {
  const heap = performance.memory?.usedJSHeapSize ?? null;
  const rss = await fetch('/ps').then(r => r.ok ? r.json() : null).catch(() => null);
  return { heap, rss };
}

export async function measure(stage, say, prepare, label, { strictThrottle = false } = {}) {
  const rejected = [];
  const duration = 3000;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const idle = await foreground(stage, say);
      const before = await memory();
      const job = await prepare();
      let timing, stats, after;
      try {
        say(label + ' · 第 ' + attempt + ' 次');
        await raf();
        timing = await collect(stage, duration, job.draw);
        stats = job.stats();
        after = await memory();
      } finally {
        await job.dispose();
      }
      const slowCadence = strictThrottle
        ? timing.frameGapsMs.filter(gap => gap >= 900 && gap <= 1100).length : 0;
      const throttled = strictThrottle ? slowCadence >= 2 && slowCadence >= timing.frames / 2
        : timing.p50 >= 500 || timing.over900 >= 2;
      if (!throttled && !timing.resized && !timing.hidden) {
        const mib = 1024 ** 2;
        return { ...timing, ...stats, attempt, rejected, idle, duration,
          stutter: timing.p50 > 25, heapMiB: before.heap == null ? null : (after.heap - before.heap) / mib,
          rssMiB: before.rss && after.rss ? after.rss.mib - before.rss.mib : null,
          memoryBefore: before, memoryAfter: after };
      }
      rejected.push({ ...timing, throttled });
      await delay(500);
    } catch (error) {
      return { error: String(error.stack ?? error), rejected, attempt, idle: error.idle };
    }
  }
  return { error: '四次采样均遇到降频、隐藏或视口改变', rejected };
}
