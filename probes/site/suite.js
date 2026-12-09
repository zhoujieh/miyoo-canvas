import { stage, say, sleep, pct, makeBoards, smallThumbs, boardLayer, BW, BH, CW, CH, GAP } from './canvas.js';

const query = new URLSearchParams(location.search);
const batch = query.get('batch') ?? crypto.randomUUID();
const mode = query.get('mode') ?? 'base';
const paced = query.has('paced');
const oac = ['b', 'bp', 'bc'].includes(mode);
const cross = ['a', 'ac'].includes(mode);
const strategy = { c: 'unload', hide: 'hide', bc: 'unload', ac: 'unload',
  pixels: 'unload', recover: 'unload' }[mode];
const origin = cross ? 'http://127.0.0.1:47742'
  : 'http://app.canvas.localhost:' + (oac ? 47744 : 47741);
const threshold = Number(query.get('threshold') ?? 200);
const now = () => performance.timeOrigin + performance.now();
const viewport = () => [stage.clientWidth, stage.clientHeight, devicePixelRatio];
const processes = async () => (await fetch('/processes')).json();
const boards = makeBoards(300);
const center = { x: 7 * CW + BW + GAP / 2, y: 5 * CH + BH + GAP / 2 };
const group = boards.arr.filter(b => [7, 8].includes(b.i % boards.cols) &&
  [5, 6].includes(Math.floor(b.i / boards.cols)));

async function save(data) {
  const response = await fetch('/results', { method: 'POST',
    body: JSON.stringify({ batch, mode, ...data }) });
  if (!response.ok) throw new Error('Results POST failed');
}

function waitFor(predicate, timeout = 7000) {
  const deadline = performance.now() + timeout;
  return (async () => {
    while (!predicate()) {
      if (performance.now() > deadline) throw new Error('Timed out waiting for project response');
      await sleep(35);
    }
  })();
}

function frames(host, world, onWeight = () => {}) {
  const active = new Map();
  function receive(event) {
    const f = active.get(event.source);
    if (!f || event.origin !== host) return;
    const { s1d, miyoo, result, data } = event.data ?? {};
    if (miyoo === 1 && event.data.id === 's1d-inspect') f.pong = result;
    if (!s1d) return;
    if (s1d === 'error') f.error = data;
    else if (s1d === 'sample') f.samples.set(data.request, data);
    else if (s1d === 'weight') onWeight(f, data);
    else f[s1d] = data;
  }
  addEventListener('message', receive);
  return {
    attach(path, board = null) {
      const el = document.createElement('iframe');
      el.src = host + path;
      if (board) el.style.cssText =
        'left:' + board.x + 'px;top:' + board.y + 'px;width:' + board.w + 'px;height:' + board.h + 'px';
      else el.style.cssText = 'width:1px;height:1px';
      world.append(el);
      const win = el.contentWindow;
      const f = { el, board, samples: new Map(),
        send(data) { win.postMessage(data, host); },
        remove() { active.delete(win); el.remove(); },
      };
      active.set(win, f);
      return f;
    },
    dispose() {
      removeEventListener('message', receive);
      world.remove();
    },
  };
}

function statistics(samples) {
  const gaps = samples.map(sample => sample.gap);
  let consecutive = 0;
  let longestSecondGapRun = 0;
  let oneSecondGaps = 0;
  let oneSecondMs = 0;
  for (const gap of gaps) {
    if (gap >= 900 && gap <= 1150) {
      consecutive++;
      oneSecondGaps++;
      oneSecondMs += gap;
      longestSecondGapRun = Math.max(longestSecondGapRun, consecutive);
    } else {
      consecutive = 0;
    }
  }
  const span = gaps.reduce((sum, gap) => sum + gap, 0);
  return { n: gaps.length, p50: pct(gaps, .5), p95: pct(gaps, .95), p99: pct(gaps, .99),
    max: pct(gaps, 1), oneSecondGaps, longestSecondGapRun,
    secondGapShare: span ? oneSecondMs / span : 0 };
}

function record(draw) {
  const samples = [];
  const tasks = [];
  let last;
  let tickId;
  let visibilityChanged = document.hidden;
  const view = viewport();
  const visibility = () => { visibilityChanged = true; };
  addEventListener('visibilitychange', visibility);
  const observer = PerformanceObserver.supportedEntryTypes.includes('longtask')
    ? new PerformanceObserver(list => tasks.push(...list.getEntries())) : null;
  observer?.observe({ type: 'longtask' });
  function tick(ts) {
    const time = performance.timeOrigin + ts;
    if (last !== undefined) samples.push({ time, gap: time - last });
    last = time;
    draw(time);
    tickId = requestAnimationFrame(tick);
  }
  tickId = requestAnimationFrame(tick);
  return {
    stop() {
      cancelAnimationFrame(tickId);
      removeEventListener('visibilitychange', visibility);
      tasks.push(...(observer?.takeRecords() ?? []));
      observer?.disconnect();
      const resized = String(view) !== String(viewport());
      return { view, samples, tasks, resized, visibilityChanged, observer: Boolean(observer) };
    },
  };
}

function quietTime(samples, since, p95Limit) {
  const candidates = samples.filter(sample => sample.time - sample.gap >= since);
  for (let i = 29; i < candidates.length; i++) {
    const window = candidates.slice(i - 29, i + 1);
    if (window.every(sample => sample.gap <= 50) && pct(window.map(sample => sample.gap), .95) <= p95Limit) {
      return Math.round(window.at(-1).time - since);
    }
  }
  return null;
}

function priority(camera, width, height) {
  const { x, y, s } = camera;
  return group.map(board => {
    const left = (board.x - x) * s;
    const top = (board.y - y) * s;
    const w = Math.max(0, Math.min(width, left + board.w * s) - Math.max(0, left));
    const h = Math.max(0, Math.min(height, top + board.h * s) - Math.max(0, top));
    const distance = Math.hypot(left + board.w * s / 2 - width / 2,
      top + board.h * s / 2 - height / 2);
    return { board, area: w * h, distance };
  }).sort((a, b) => a.distance - b.distance);
}

async function trial(thumbs, cpu, repeat, attempt, burst = false) {
  const before = await processes();
  const layer = boardLayer(boards, thumbs);
  const world = stage.appendChild(document.createElement('div'));
  world.className = 'world';
  const events = [];
  const live = new Map();
  let pixelBudget = null;
  let recorder;
  let stopped = false;
  let at;
  let startRecovery;
  const stopAt = () => mode === 'recover' ? at + 4000 : Infinity;
  const route = '/heavy?cpu=' + cpu + (burst ? '&burst' : '') + (paced ? '&paced' : '');
  const pool = frames(origin, world, (f, data) => {
    if (strategy && !f.dropped && !stopped) downgrade(f, 'longtask', data);
  });
  function attach(board) {
    const f = pool.attach(route + '&id=' + group.indexOf(board), board);
    live.set(board.i, f);
    return f;
  }
  function downgrade(f, reason, data = {}) {
    events.push({ kind: reason, board: f.board.i, time: now(),
      duration: data.duration, childEnd: data.end });
    f.dropped = true;
    if (strategy === 'hide') f.el.style.display = 'none';
    else {
      f.remove();
      live.delete(f.board.i);
    }
  }
  function camera(time) {
    const u = at === undefined ? 0 : Math.min(1, Math.max(0, (time - at) / 3500));
    const { w, h } = layer;
    const s = Math.min(.9, (w - 36) / (2 * BW + GAP + 160), (h - 20) / (2 * BH + GAP));
    return { x: center.x + (Math.cos(Math.PI * u) * 2 - 1) * 45 - w / s / 2,
      y: center.y - h / s / 2, s };
  }
  function draw(time) {
    const cam = camera(time);
    layer.draw(cam);
    world.style.transform = 'translate(' + -cam.x * cam.s + 'px,' + -cam.y * cam.s + 'px) scale(' + cam.s + ')';
  }
  async function ready(f) {
    await waitFor(() => f.ready || f.error);
    if (f.error) throw new Error(f.error);
  }
  function start(f, timestamp) {
    f.send({ cmd: 'start', at: timestamp, stopAt: stopAt(),
      threshold: strategy ? threshold : null });
  }
  async function sample(request) {
    const cohort = [...live.values()];
    for (const f of cohort) f.send({ cmd: 'sample', request });
    await Promise.all(cohort.map(f => waitFor(() => f.dropped && strategy !== 'hide' || f.samples.has(request))));
    return cohort.map(f => ({ board: f.board.i, dropped: Boolean(f.dropped), ...f.samples.get(request) }));
  }
  try {
    draw();
    const initial = group.map(attach);
    await Promise.all(initial.map(ready));
    const loaded = await processes();
    const visible = priority(camera(now()), layer.w, layer.h);
    if (visible.some(row => row.area <= 0)) throw new Error('Trial requires all four visible');
    if (mode === 'pixels') {
      const fraction = Number(query.get('budget') ?? .14);
      pixelBudget = { fraction, limit: layer.w * layer.h * fraction, candidates: visible };
      let pixels = 0;
      for (const { board, area } of visible) {
        if (pixels + area <= pixelBudget.limit) pixels += area;
        else downgrade(live.get(board.i), 'pixels');
      }
      pixelBudget.admitted = pixels;
    }
    recorder = record(draw);
    const startSample = await sample('start');
    at = now() + 400;
    live.forEach(f => start(f, at));
    const mid = sleep(1350).then(processes);
    const middleSample = sleep(3050).then(() => sample('middle'));
    const duration = mode === 'recover' ? 6700 : 3500;
    if (mode === 'recover') {
      // One canary can retry once after cooldown while the load is still present.
      startRecovery = (async () => {
        await waitFor(() => live.size === 0, 2500);
        const lastDrop = events.at(-1).time;
        await sleep(Math.max(0, lastDrop + 1200 - now()));
        const canary = attach(group[0]);
        await ready(canary);
        events.push({ kind: 'canary', board: canary.board.i, time: now() });
        start(canary, now() + 40);
        await waitFor(() => canary.dropped, 2500);
        // Simulated operator retry after the work ends. Admit one at a time.
        await sleep(Math.max(0, at + 4350 - now()));
        for (const board of group) {
          const f = attach(board);
          await ready(f);
          events.push({ kind: 'restore', board: board.i, time: now() });
          start(f, now() + 40);
          await sleep(280);
        }
      })();
      // The error is also surfaced below, after all timed samples have been collected.
      startRecovery.catch(() => {});
    }
    await waitFor(() => now() >= at + duration, duration + 8000);
    const end = now();
    const observed = recorder.stop();
    recorder = null;
    stopped = true;
    const endSample = await sample('end');
    await startRecovery;
    const active = recorderSamples(observed, at, end);
    const warmup = statistics(observed.samples.filter(sample => sample.time < at));
    const drops = events.filter(event => event.kind === 'longtask');
    const firstLull = drops[3];
    const since = mode === 'recover' ? firstLull?.time : drops.at(-1)?.time;
    const postSince = mode === 'recover' ? events.filter(event => event.kind === 'restore').at(-1)?.time : since;
    const afterDrops = postSince === undefined ? null
      : active.samples.filter(sample => sample.time - sample.gap >= postSince + 250);
    const metrics = statistics(active.samples);
    const secondGapAtMs = active.samples.filter(sample => sample.gap >= 900 && sample.gap <= 1150)
      .map(sample => Math.round(sample.time - at));
    return { type: 'trial', cpu, repeat, attempt, burst, paced, metrics, warmup,
      post: afterDrops ? statistics(afterDrops) : null,
      lastDropMs: since === undefined ? null : Math.round(since - at),
      quietAfterDropMs: since === undefined ? null : quietTime(active.samples, since, 33.5),
      strictQuietAfterDropMs: since === undefined ? null : quietTime(active.samples, since, 25),
      view: observed.view, longTasks: active.tasks,
      valid: !observed.visibilityChanged && !observed.resized && metrics.n > 0 &&
        (metrics.oneSecondGaps === 0 ||
          (metrics.longestSecondGapRun < 2 && metrics.secondGapShare < .55 && metrics.n >= 8)),
      secondGapAtMs,
      visibilityChanged: observed.visibilityChanged, resized: observed.resized,
      events: events.map(({ time, childEnd, ...event }) => ({ ...event,
        at: Math.round(time - at), deliveryMs: childEnd === undefined ? undefined : Math.round(time - childEnd) })),
      processes: { before, loaded, mid: await mid, end: await processes() },
      initial: initial.map(f => f.ready), children: { start: startSample, middle: await middleSample, end: endSample },
      visible: visible.map(({ board, ...geometry }) => ({ id: board.i, ...geometry })), pixelBudget,
    };
  } finally {
    recorder?.stop();
    pool.dispose();
    layer.dispose();
  }

  function recorderSamples(observed, start, end) {
    return { samples: observed.samples.filter(s => s.time >= start && s.time <= end),
      tasks: observed.observer ? observed.tasks.filter(task => {
        const ts = performance.timeOrigin + task.startTime;
        return ts >= start && ts <= end;
      }).map(task => ({ name: task.name, duration: task.duration })) : null };
  }
}

async function inspect() {
  const pool = frames(origin, stage.appendChild(document.createElement('div')));
  try {
    const f = pool.attach('/heavy?cpu=0');
    await waitFor(() => f.ready);
    let parentError = null;
    const parentBefore = document.domain;
    try { document.domain = 'canvas.localhost'; } catch (err) { parentError = err.name; }
    f.send({ miyoo: 1, id: 's1d-inspect', cmd: 'ping' });
    f.send({ cmd: 'inspect' });
    await waitFor(() => f.error || (f.inspect && f.pong));
    if (f.error) throw new Error(f.error);
    return { topOac: window.originAgentCluster, parentBefore, parentAfter: document.domain, parentError,
      syncAcrossHosts: Boolean(f.el.contentDocument), ping: f.pong, project: f.inspect };
  } finally { pool.dispose(); }
}

async function cookieCase(label, host, rewrite, explicit) {
  const pool = frames(host, stage.appendChild(document.createElement('div')));
  const path = '/cookie/' + crypto.randomUUID() + '/';
  try {
    const flags = new URLSearchParams({ rewrite: Number(rewrite) });
    if (explicit) flags.set('explicit', '1');
    const f = pool.attach(path + '?' + flags);
    await waitFor(() => f.cookie);
    const result = f.cookie;
    f.remove();
    flags.set('cleanup', '1');
    const cleanup = pool.attach(path + '?' + flags);
    await waitFor(() => cleanup.cleanup);
    return { label, ...result };
  } finally { pool.dispose(); }
}

let started = false;
async function run() {
  if (started) return;
  started = true;
  try {
    await save({ type: 'environment', ua: navigator.userAgent, view: viewport(),
      oac: window.originAgentCluster, secure: isSecureContext, cores: navigator.hardwareConcurrency,
      hidden: document.hidden });
    if (query.has('inspect')) {
      await save({ type: 'inspect', ...await inspect() });
      if (mode === 'base' || oac) {
        await save({ type: 'cookie', ...await cookieCase('same-site', origin, false, false) });
      }
      if (mode === 'a') {
        await save({ type: 'cookie', ...await cookieCase('cross-site-raw', origin, false, false) });
        await save({ type: 'cookie', ...await cookieCase('cross-site-rewrite', origin, true, false) });
        await save({ type: 'cookie', ...await cookieCase('cross-site-rewrite-explicit-pref', origin, true, true) });
      }
    } else {
      const thumbs = await smallThumbs();
      const cpus = (query.get('cpu') ?? (mode === 'recover' ? '60' : '0,10,30,60')).split(',').map(Number);
      const repeats = Number(query.get('repeats') ?? 3);
      const firstRepeat = Number(query.get('repeatStart') ?? 1);
      const firstAttempt = Number(query.get('attempt') ?? 1);
      const lastAttempt = query.has('attempt') ? firstAttempt : 4;
      try {
        // Idle pages can stop requesting compositor frames between trials. Start the
        // drawing surface first and validate the actual timed samples below.
        for (let repeat = firstRepeat; repeat < firstRepeat + repeats; repeat++) {
          for (const cpu of cpus) {
            for (let attempt = firstAttempt; attempt <= lastAttempt; attempt++) {
              say(mode + ' · ' + cpu + '% · repeat ' + repeat + ' · attempt ' + attempt);
              const row = await trial(thumbs, cpu, repeat, attempt, query.has('burst'));
              await save(row);
              if (row.valid) break;
              if (attempt < lastAttempt) await sleep(600);
            }
          }
        }
      } finally { thumbs.forEach(thumb => thumb.close()); }
    }
    await save({ type: 'done' });
    say(mode + ' · complete');
  } catch (error) {
    say(String(error));
    await save({ type: 'error', error: String(error.stack ?? error) });
  }
}
window.S1d = { run };
say(mode + ' · ready');
