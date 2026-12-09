// iframe 与命中层分离。画布接收输入，iframe 负责显示。
export function liveLayer(host, heavy, project = true, experiment) {
  const world = document.createElement('div');
  world.className = 'live-world';
  host.append(world);
  const frames = new Map();
  let created = 0, removed = 0, loaded = 0, four = 0, readyFour = 0, samples = 0;
  let minActive = Infinity, maxActive = 0;
  let bridgeReady = 0;
  let originKeyed = 0;
  function receive({ source, origin, data }) {
    if (!data?.miyooReal2) return;
    for (const [id, entry] of frames) {
      if (source !== entry.frame.contentWindow || origin !== entry.origin) continue;
      if (data.miyooReal2 === 'ready' && !entry.bridge) {
        entry.bridge = true;
        bridgeReady++;
        originKeyed += Number(data.cluster === true);
        source.postMessage({ miyooReal2: 'watch' }, origin);
      }
      experiment.message(id, data);
      break;
    }
  }
  if (experiment) addEventListener('message', receive);

  function update(boards, camera, marks) {
    const ids = new Set(boards.map(b => b.id));
    for (const [id, entry] of frames) {
      if (ids.has(id)) continue;
      entry.frame.src = 'about:blank';
      entry.shell.remove();
      frames.delete(id);
      removed++;
    }
    for (const b of boards) {
      let entry = frames.get(b.id);
      if (!entry) {
        const shell = document.createElement('div');
        const frame = document.createElement('iframe');
        shell.className = 'live-board';
        frame.title = b.title;
        frame.tabIndex = -1;
        entry = { shell, frame, ready: false, points: [] };
        frame.onload = () => {
          if (frames.get(b.id) !== entry || frame.src === 'about:blank') return;
          if (!experiment || !entry.ready) {
            entry.ready = true;
            loaded++;
          }
          if (experiment) frame.contentWindow.postMessage({ miyooReal2: 'inspect' }, entry.origin);
        };
        frame.src = heavy ? 'http://p.canvas.localhost:47720/heavy/anim' : b.url;
        if (experiment) entry.origin = new URL(frame.src).origin;
        shell.append(frame);
        frames.set(b.id, entry);
        world.append(shell);
        created++;
      }
      entry.shell.style.left = b.x + 'px';
      entry.shell.style.top = b.y + 'px';
      entry.shell.style.width = b.w + 'px';
      entry.shell.style.height = b.h + 'px';
      const points = marks.get(b.id) ?? [];
      if (entry.points !== points) {
        for (const node of entry.shell.querySelectorAll('i')) node.remove();
        for (const point of points) {
          const element = document.createElement('i');
          element.className = 'mark';
          element.style.left = point.x * 100 + '%';
          element.style.top = point.y * 100 + '%';
          entry.shell.append(element);
        }
        entry.points = points;
      }
    }
    if (project) world.style.transform = 'translate(' + -camera.x * camera.s + 'px,' + -camera.y * camera.s
      + 'px) scale(' + camera.s + ')';
  }
  return {
    update, active: frames,
    sample() {
      const active = frames.size;
      samples++;
      minActive = Math.min(minActive, active);
      maxActive = Math.max(maxActive, active);
      if (active === 4) {
        four++;
        if ([...frames.values()].every(entry => entry.ready)) readyFour++;
      }
    },
    stats: () => ({ created, removed, loaded, four, readyFour, samples,
      minActive: samples ? minActive : null, maxActive, ...(experiment && { bridgeReady, originKeyed }) }),
    dispose() {
      if (experiment) removeEventListener('message', receive);
      update([], { x: 0, y: 0, s: 1 }, new Map());
      world.remove();
    },
  };
}
