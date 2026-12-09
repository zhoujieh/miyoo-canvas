// The S0-b ping contract plus per-project long-task telemetry.
(() => {
  const origin = new URL(document.referrer || location.href).origin;
  const publish = (type, data) => parent.postMessage({ s1d: type, data }, origin);
  const entries = [];
  let selfCount = 0;
  let threshold = Infinity;
  let signalled = false;
  let observer;
  function start(limit) {
    threshold = limit;
    entries.length = 0;
    selfCount = 0;
    signalled = false;
    if (!PerformanceObserver.supportedEntryTypes.includes('longtask')) return;
    observer?.disconnect();
    observer = new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        if (entry.name !== 'self') continue;
        const end = entry.startTime + entry.duration;
        entries.push({ end, duration: entry.duration, start: entry.startTime });
        selfCount++;
        const floor = end - 1000;
        while (entries.length && entries[0].end <= floor) entries.shift();
        const duration = entries.reduce((sum, task) =>
          sum + task.end - Math.max(floor, task.start), 0);
        if (duration >= threshold && !signalled) {
          signalled = true;
          publish('weight', { duration, end: performance.timeOrigin + end });
        }
      }
    });
    observer.observe({ type: 'longtask' });
  }
  addEventListener('message', ({ source, origin: sender, data }) => {
    if (source !== parent || sender !== origin) return;
    if (data?.miyoo === 1 && data.cmd === 'ping') {
      source.postMessage({ miyoo: 1, id: data.id, ok: true, result: 'pong' }, sender);
    }
  });
  window.s1dBridge = { origin, publish, start, longTasks: () => selfCount };
})();
