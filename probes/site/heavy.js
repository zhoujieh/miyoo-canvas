// CPU duty-cycle workload adapted from S1b probes/perf/heavy-page.js.
const { origin, publish, start, longTasks } = window.s1dBridge;
const query = new URLSearchParams(location.search);
const cpu = Number(query.get('cpu'));
const period = query.has('burst') ? 300 : 100;
const paced = query.has('paced');
const duration = period * cpu / 100;
const phase = Number(query.get('id')) * 19;
let runs = 0;
let busyMs = 0;
let interval;
let starter;
let stopAt = Infinity;
let startAt;
document.querySelector('main').textContent = 'CPU ' + cpu + '% · ' + duration + ' ms / ' + period + ' ms';

function tick() {
  const began = performance.now();
  if (performance.timeOrigin + began >= stopAt) {
    clearInterval(interval);
    return;
  }
  // Diagnostic control with a shared quiet window in each 600 ms cycle.
  if (paced && (performance.timeOrigin + began - startAt) % 600 >= 400) return;
  while (performance.now() - began < duration) {}
  busyMs += performance.now() - began;
  runs++;
}

function launch(data) {
  clearTimeout(starter);
  clearInterval(interval);
  start(data.threshold ?? Infinity);
  startAt = data.at;
  stopAt = data.stopAt ?? Infinity;
  if (duration && data.at < stopAt) {
    starter = setTimeout(() => {
      tick();
      interval = setInterval(tick, period);
    }, Math.max(0, data.at + phase - performance.timeOrigin - performance.now()));
  }
}

async function inspect() {
  const nested = document.createElement('iframe');
  nested.src = '/nested';
  const loaded = new Promise(resolve => { nested.onload = resolve; });
  document.body.append(nested);
  await loaded;
  const sameOriginSync = nested.contentDocument.title === 'Same-origin child';
  const before = document.domain;
  let error = null;
  if (before.endsWith('.canvas.localhost')) {
    try { document.domain = 'canvas.localhost'; } catch (err) { error = err.name; }
  }
  publish('inspect', { before, after: document.domain, error, sameOriginSync,
    originAgentCluster: window.originAgentCluster,
    originAgentClusteredType: typeof window.originAgentClustered, secure: isSecureContext });
}

addEventListener('message', ({ source, origin: sender, data }) => {
  if (source !== parent || sender !== origin || !data) return;
  if (data.cmd === 'start') launch(data);
  if (data.cmd === 'sample') {
    publish('sample', { request: data.request, runs, busyMs: Math.round(busyMs),
      longTasks: longTasks(), visibility: document.visibilityState });
  }
  if (data.cmd === 'inspect') inspect().catch(error => publish('error', String(error)));
});
publish('ready', { originAgentCluster: window.originAgentCluster, secure: isSecureContext,
  site: window.s1dSite,
  longTaskSupport: PerformanceObserver.supportedEntryTypes.includes('longtask') });
