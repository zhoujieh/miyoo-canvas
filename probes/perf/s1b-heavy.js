import { boardLayer, measure, panCamera, record, smallThumbs, vue, zoomCamera } from './s1b.js';

const kinds = ['dom20k', 'anim', 'gl', 'cv2d', 'video', 'cpu30', 'cpu100', 'images', 'poll'];

function viewportIntersection(b, camera, w, h) {
  const width = Math.max(0, Math.min(b.x + b.w, camera.x + w / camera.s) - Math.max(b.x, camera.x));
  const height = Math.max(0, Math.min(b.y + b.h, camera.y + h / camera.s) - Math.max(b.y, camera.y));
  return width * height / (b.w * b.h);
}

function liveCamera(scene, w, h, u) {
  const zoom = scene === 'zoom-live';
  const s = zoom ? .6 + .4 * ease(1 - Math.abs(2 * u - 1)) : .9;
  const x = 7 * CW + BW + GAP / 2 + (zoom ? 0 : (ease(u) - .5) * 180);
  const y = 5 * CH + BH + GAP / 2;
  return { x: x - w / s / 2, y: y - h / s / 2, s };
}

function selectLive(boards, K, w, h, camera) {
  // 两个站点用同一批全程可见的板，避免导航、销毁与页面负载混在一起。
  const samples = [0, .25, .5, .75, 1].map(camera);
  return boards.arr.map(b => ({ b, fraction: Math.min(...samples.map(cam => viewportIntersection(b, cam, w, h))) }))
    .filter(({ fraction }) => fraction > 0)
    .sort((a, b) => b.fraction - a.fraction)
    .slice(0, K);
}

function liveFrames(cohort, kind, site) {
  const world = document.createElement('div');
  world.className = 'world';
  stage.append(world);
  const origin = site === 'cross' ? 'http://127.0.0.1:47720' : 'http://p.canvas.localhost:47720';
  const frames = [];
  let failure;
  function receive(event) {
    const frame = frames.find(entry => entry.el.contentWindow === event.source);
    if (!frame || event.origin !== origin || event.data?.kind !== kind) return;
    if (event.data.miyooHeavy === 'error') {
      failure = new Error(kind + ' 子页：' + event.data.detail);
    } else if (event.data.miyooHeavy === 'ready' || event.data.miyooHeavy === 'sample') {
      frame[event.data.miyooHeavy] = event.data.detail;
    }
  }
  addEventListener('message', receive);
  for (const { b } of cohort) {
    const el = document.createElement('iframe');
    el.style.cssText = 'left:' + b.x + 'px;top:' + b.y + 'px;width:' + b.w + 'px;height:' + b.h + 'px';
    el.src = origin + '/heavy/' + kind;
    frames.push({ el });
    world.append(el);
  }
  async function wait(field) {
    const deadline = performance.now() + 30000;
    while (!frames.every(frame => frame[field])) {
      if (failure) throw failure;
      if (performance.now() > deadline) throw new Error(kind + ' 子页等待超时 ' + field);
      await sleep(60);
    }
    if (failure) throw failure;
  }
  async function sample() {
    for (const frame of frames) {
      delete frame.sample;
      frame.el.contentWindow.postMessage('miyooHeavy:sample', origin);
    }
    await wait('sample');
    return frames.map(frame => frame.sample);
  }
  return {
    draw(cam) {
      if (failure) throw failure;
      world.style.transform = 'translate(' + -cam.x * cam.s + 'px,' + -cam.y * cam.s + 'px) scale(' + cam.s + ')';
    },
    async ready() { await wait('ready'); },
    sample,
    dispose() { removeEventListener('message', receive); world.remove(); },
  };
}

function assertActivity(kind, before, after) {
  const key = { gl: 'draws', cv2d: 'draws', video: 'videoFrames', cpu30: 'busyRuns', cpu100: 'busyRuns', poll: 'messages' }[kind];
  for (let i = 0; i < after.length; i++) {
    const value = after[i];
    const active = before[i];
    if ((key && !(value[key] > (active[key] ?? 0)))
        || (kind === 'poll' && !(value.fetches > active.fetches))
        || (kind === 'dom20k' && value.elements !== 20000)
        || (kind === 'anim' && value.animatedElements !== 48)
        || (kind === 'images' && (value.images !== 40 || value.imageLoads < 8))) {
      throw new Error(kind + ' 子页负载未运行 ' + JSON.stringify({ active, value }));
    }
  }
}

async function runLive(label, boards, thumbs, kind, K, site, camera, duration) {
  return measure(label, async () => {
    const layer = boardLayer(boards, thumbs);
    const cohort = selectLive(boards, K, layer.w, layer.h, camera);
    const live = liveFrames(cohort, kind, site);
    function draw(u) {
      const cam = camera(u);
      layer.draw(cam);
      live.draw(cam);
    }
    function dispose() { live.dispose(); layer.dispose(); }
    try {
      draw(0);
      await live.ready();
      await sleep(400);
      const before = await live.sample();
      const details = () => ({ kind, K, actualK: cohort.length,
        minVisibleFractions: cohort.map(({ fraction }) => +fraction.toFixed(3)), site, backing: layer.dimensions });
      return {
        draw, dispose, diagnostics: details,
        async result() {
          const after = await live.sample();
          assertActivity(kind, before, after);
          return { ...details(), before, after };
        },
      };
    } catch (error) { dispose(); throw error; }
  }, duration);
}

export async function heavy() {
  const boards = makeBoards(300);
  const thumbs = await smallThumbs();
  const { w, h } = vue();
  const selected = q.get('cases')?.split(',');
  const cpuKinds = ['cpu100', 'cpu30'];
  const order = selected ? [...kinds.filter(kind => !cpuKinds.includes(kind)), ...cpuKinds] : kinds;
  try {
    for (const kind of order) {
      for (const K of [1, 4, 8]) {
        const modes = K === 4 ? [['pan-live', 'same'], ['pan-live', 'cross'], ['zoom-live', 'same']]
          : [['pan-live', 'same'], ['zoom-live', 'same']];
        for (const [scene, site] of modes) {
          const key = kind + '/' + K + '/' + scene + '/' + site;
          if (selected && !selected.includes(key)) continue;
          const label = 'heavy/' + key;
          await record(label, () => runLive(label, boards, thumbs, kind, K, site, u => liveCamera(scene, w, h, u), 2500));
        }
      }
    }
  } finally { for (const image of thumbs) image.close(); }
}

export async function bigview() {
  const boards = makeBoards(300);
  const thumbs = await smallThumbs();
  const { w, h } = vue();
  const prefix = 'bigview/' + (q.get('size') ?? 'native') + '/';
  try {
    const scenes = ['pan', 'zoom'];
    for (const scene of scenes) {
      const canvasCamera = u => scene === 'pan'
        ? panCamera(boards, w, h, .35, u)
        : zoomCamera(boards, w, h, .08, 1, u);
      await record(prefix + scene + '/canvas', () => measure(prefix + scene + '/canvas', async () => {
        const layer = boardLayer(boards, thumbs);
        const [width, height] = layer.dimensions;
        try {
          layer.g.fillStyle = '#d2512b';
          layer.g.fillRect(width - 1, height - 1, 1, 1);
          if (layer.g.getImageData(width - 1, height - 1, 1, 1).data[0] !== 210) {
            throw new Error('大屏画布末端像素不可读');
          }
        } catch (error) { layer.dispose(); throw error; }
        return { draw: u => layer.draw(canvasCamera(u)), dispose: layer.dispose,
          result: () => ({ boards: 300, backing: layer.dimensions, readableBacking: true }) };
      }));
    }
    for (const scene of scenes) {
      const liveScene = scene === 'pan' ? 'pan-live' : 'zoom-live';
      await record(prefix + scene + '/live', () =>
        runLive(prefix + scene + '/live', boards, thumbs, 'anim', 4, 'same', u => liveCamera(liveScene, w, h, u), 2500));
    }
  } finally { for (const image of thumbs) image.close(); }
}
