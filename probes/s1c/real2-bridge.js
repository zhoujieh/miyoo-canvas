;(() => {
  if (parent === window || !document.referrer) return;
  const parentOrigin = new URL(document.referrer).origin;
  const publish = (type, data) => parent.postMessage({ miyooReal2: type, ...data }, parentOrigin);
  let observer;
  addEventListener('message', ({ source, origin, data }) => {
    if (source !== parent || origin !== parentOrigin) return;
    if (data?.miyooReal2 === 'inspect') {
      const body = document.body;
      publish('inspection', {
        text: body?.innerText.trim().length ?? 0,
        graphics: body?.querySelectorAll('img, svg, canvas, video').length ?? 0,
        password: Boolean(body?.querySelector('input[type=password]')),
      });
    }
    if (data?.miyooReal2 !== 'watch' || observer ||
      !PerformanceObserver.supportedEntryTypes.includes('longtask')) return;
    const tasks = [];
    observer = new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        if (entry.name !== 'self') continue;
        const end = entry.startTime + entry.duration;
        tasks.push({ start: entry.startTime, end });
        const floor = end - 1000;
        while (tasks.length && tasks[0].end <= floor) tasks.shift();
        const busy = tasks.reduce((sum, task) => sum + task.end - Math.max(floor, task.start), 0);
        if (busy >= 200) publish('busy', { at: performance.timeOrigin + end });
      }
    });
    observer.observe({ type: 'longtask', buffered: true });
  });
  publish('ready', { cluster: window.originAgentCluster });
})();
