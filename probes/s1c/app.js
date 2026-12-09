import { synthetic, rect, extent, boardBox, intersects } from './scene.mjs';
import { prepareThumbs, thumbCache } from './thumbs.js';
import { liveLayer } from './live.js';
import { viewSize, cases, path, measure } from './bench.js';
import { loadScene, scenePath, scenePhotos } from './real-scene.js';

const stage = document.querySelector('#stage');
const run = document.querySelector('#run');
const status = document.querySelector('#status');
const query = new URLSearchParams(location.search);
const minScale = .005, maxScale = 2;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const say = text => { status.textContent = text; };

async function save(engine, tag, data) {
  const response = await fetch('/results', { method: 'POST',
    body: JSON.stringify({ engine, tag, data }) });
  if (!response.ok) throw new Error('保存结果失败：' + response.status);
}

function mount(engine, scene, photos, liveEnabled, preview = false, resource, experiment) {
  const surface = document.createElement('div');
  surface.className = 'surface';
  stage.append(surface);
  const marks = new Map();
  const byId = new Map(scene.boards.map(b => [b.id, b]));
  const thumbs = thumbCache(photos, schedule, resource);
  const layout = new Map();
  let size = viewSize(stage), camera = { x: 0, y: 0, s: .08 };
  let frame, renderer, visible = 0, maxVisible = 0, live;
  let selectedLive = [];
  const move = (id, x, y, dropped) => {
    const b = byId.get(id);
    b.x = x;
    b.y = y;
    renderer.moved?.(b);
    if (dropped) {
      layout.set(id, { x, y });
      say(b.title + ' 已记录落点');
    }
    schedule();
  };
  const api = {
    focusThumbs: Boolean(experiment),
    camera: () => camera,
    invalidate: schedule,
    byId,
    replaceScene(next) {
      scene = next;
      byId.clear();
      for (const board of next.boards) byId.set(board.id, board);
      marks.clear();
      layout.clear();
    },
    renderCamera: next => render(next),
    setCamera(next) {
      camera = next;
      schedule();
    },
    zoom(x, y, factor) {
      const s = clamp(camera.s * factor, minScale, maxScale);
      api.setCamera({ s, x: camera.x + x / camera.s - x / s, y: camera.y + y / camera.s - y / s });
    },
    move,
    annotate(id, x, y) {
      const b = byId.get(id);
      const point = { x: clamp((x - b.x) / b.w, 0, 1), y: clamp((y - b.y) / b.h, 0, 1) };
      marks.set(id, [...(marks.get(id) ?? []), point]);
      say(b.title + ' 标注 ' + point.x.toFixed(3) + ', ' + point.y.toFixed(3));
      schedule();
    },
  };

  renderer = engine(surface, scene, api);
  const adapter = renderer.adapter;
  if (adapter) {
    adapter.onBoardDrop(({ id, x, y }) => move(id, x, y, true));
    adapter.onViewportChange(next => {
      if (next !== camera) api.setCamera(next);
    });
    adapter.registerLayer('实时页', (host, { camera, visibleBoards }) => {
      live ??= liveLayer(host, query.has('heavy'), false, experiment);
      const active = experiment ? selectedLive : activeBoards(visibleBoards, camera);
      live.update(active, camera, marks);
    });
  } else {
    live = liveLayer(stage, query.has('heavy'));
  }
  const resize = new ResizeObserver(() => {
    const next = viewSize(stage);
    if (size.w !== next.w || size.h !== next.h || size.dpr !== next.dpr) schedule();
  });
  resize.observe(stage);
  function schedule() {
    if (preview && frame === undefined) frame = requestAnimationFrame(() => {
      frame = undefined;
      render(camera);
    });
  }
  function closestBoards(boards, camera) {
    if (camera.s < .12) return [];
    const cx = camera.x + size.w / camera.s / 2, cy = camera.y + size.h / camera.s / 2;
    const rank = b => (b.x + b.w / 2 - cx) ** 2 + (b.y + b.h / 2 - cy) ** 2;
    return [...boards].sort((a, b) => rank(a) - rank(b));
  }
  const activeBoards = (boards, camera) => liveEnabled && camera.s >= .6
    ? closestBoards(boards, camera).filter(b => b.url).slice(0, 4) : [];
  function render(next, sample = false, frameTime) {
    camera = next;
    size = viewSize(stage);
    const box = rect(camera.x, camera.y, camera.x + size.w / camera.s, camera.y + size.h / camera.s);
    const boards = renderer.visible?.(box) ?? scene.boards.filter(b => intersects(boardBox(b), box));
    const cx = (box.minX + box.maxX) / 2, cy = (box.minY + box.maxY) / 2;
    const rank = b => (b.x + b.w / 2 - cx) ** 2 + (b.y + b.h / 2 - cy) ** 2;
    const closest = camera.s >= .12 ? [...boards].sort((a, b) => rank(a) - rank(b)) : [];
    const candidates = liveEnabled && camera.s >= .6 ? closest.filter(b => b.url).slice(0, 4) : [];
    const active = experiment
      ? experiment.select(candidates, camera, size, sample, frameTime, live?.active) : candidates;
    selectedLive = active;
    const liveIds = new Set(experiment ? [] : active.map(b => b.id));
    thumbs.update(renderer.usesThumbnails?.(camera.s) === false ? [] : closest, camera, size, liveIds);
    renderer.draw({ camera, size, box, boards, thumbs, marks, minZoom: preview ? minScale : .05 });
    if (!adapter) live.update(active, camera, marks);
    visible = boards.length;
    if (sample) {
      maxVisible = Math.max(maxVisible, visible);
      live.sample();
    }
  }
  function center(bounds, s) {
    const { w, h } = viewSize(stage);
    render({ s, x: (bounds.minX + bounds.maxX - w / s) / 2,
      y: (bounds.minY + bounds.maxY - h / s) / 2 });
  }
  return {
    render,
    focus(id) {
      if (adapter) return adapter.focus(id);
      if (!byId.has(id)) throw new Error('不存在的板：' + id);
      center(boardBox(byId.get(id)), .9);
      return camera;
    },
    fitView() {
      if (adapter) return adapter.fitView();
      const bounds = extent(scene.boards);
      const { w, h } = viewSize(stage);
      const s = clamp(.9 * Math.min(w / (bounds.maxX - bounds.minX), h / (bounds.maxY - bounds.minY)), minScale, maxScale);
      center(bounds, s);
      return camera;
    },
    toggleMap: renderer.toggleMap,
    adapter,
    state: () => ({ camera, layout: Object.fromEntries(layout), marks: Object.fromEntries(marks), visible, ...renderer.stats?.() }),
    stats: () => ({ maxVisible, thumbs: thumbs.stats(), live: live.stats(), ...renderer.stats?.(),
      ...(experiment && { experiment: experiment.stats() }) }),
    async dispose() {
      cancelAnimationFrame(frame);
      resize.disconnect();
      live?.dispose();
      renderer.dispose();
      surface.remove();
      await thumbs.dispose();
    },
  };
}

export function start(name, engine, options = {}) {
  void initialize().catch(async error => {
    say('失败：' + error);
    await save(name, 'init/error', String(error.stack ?? error));
  });
  async function initialize() {
    const external = query.get('scene');
    const selected = Number(query.get('n') ?? 300);
    if (![300, 1000, 3000].includes(selected)) throw new Error('n 须为 300、1000 或 3000');
    const real = external && (options.external || query.has('miyoo-real'));
    const fixture = external ? await loadScene(external) : synthetic(selected);
    const photos = real ? await scenePhotos(fixture.boards, say) : await prepareThumbs(say);
    const preparation = await options.prepare?.(photos, fixture.boards, say);
    const storageKey = external ? '外部/' + fixture.boards.length : '合成';
    let preview;
    let running = false;
    function showPreview() {
      const scene = external ? fixture : options.fixture?.(selected) ?? fixture;
      preview = mount(engine, structuredClone(scene), photos, true, true, options.resource);
      preview.fitView();
      const focusBoard = (real && fixture.boards.find(b => b.url)) || fixture.boards[0];
      document.querySelector('#focus').onclick = () => preview.focus(focusBoard.id);
      document.querySelector('#fit').onclick = () => preview.fitView();
      document.querySelector('#minimap').hidden = !preview.toggleMap;
      document.querySelector('#minimap').onclick = () => preview.toggleMap?.();
      for (const button of document.querySelectorAll('#bar button')) button.disabled = false;
      say(name + ' · 就绪 · ' + fixture.boards.length + ' 板');
    }
    async function suite({ sizes = [selected], modes = cases, runId = new Date().toISOString(), repeats = 1 } = {}) {
      if (running) throw new Error('对标正在运行');
      if (sizes.some(size => ![300, 1000, 3000].includes(size)) ||
        modes.some(mode => !cases.includes(mode) && !(options.liveExperiment && mode === 'idle-live'))) {
        throw new Error('测试档位无效');
      }
      running = true;
      for (const button of document.querySelectorAll('#bar button')) button.disabled = true;
      await preview.dispose();
      let count = 0;
      try {
        for (let repetition = 1; repetition <= repeats; repetition++) {
          for (const n of external ? [fixture.boards.length] : sizes) {
            const scene = external ? fixture : options.fixture?.(n) ?? synthetic(n);
            const bounds = extent(scene.boards);
            for (const kind of modes) {
              const live = kind.endsWith('-live');
              const label = name + ' / ' + n + ' / ' + kind;
              const data = await measure(stage, say, async () => {
                const experiment = live ? options.liveExperiment?.() : undefined;
                const job = mount(engine, structuredClone(scene), photos, live, false, options.resource, experiment);
                const size = viewSize(stage);
                const framePath = Array.from({ length: 201 }, (_, i) =>
                  real ? scenePath(kind === 'idle-live' ? 'pan-live' : kind, scene, size,
                    kind === 'idle-live' ? 0 : i / 200) : (options.path ?? path)(kind, bounds, size, i / 200));
                const started = performance.now();
                try { job.render(framePath[0]); }
                catch (error) {
                  await job.dispose();
                  throw error;
                }
                const initialCommitMs = performance.now() - started;
                const firstPaintOpportunityMs = options.fixture
                  ? await new Promise(resolve => requestAnimationFrame(() =>
                    requestAnimationFrame(() => resolve(performance.now() - started))))
                  : undefined;
                return { draw: (u, timestamp) => job.render(framePath[Math.round(u * 200)], true, timestamp),
                  stats: () => options.variant ? { ...job.stats(), initialCommitMs, firstPaintOpportunityMs } : job.stats(), dispose: job.dispose };
              }, label, { strictThrottle: Boolean(real) });
              const key = storageKey + (query.has('heavy') ? '/重页/' : '/') + n + '/' + kind;
              await save(name, query.has('repeat') ? [runId, options.variant ?? '原版', key, repetition].join('/') : key, {
                ...data, kind, count: n, edges: scene.edges.length, labels: scene.edges.filter(e => e.label).length,
                ...photos.preparation, ...preparation, thumbJPEGBytes: photos.sizes, ua: navigator.userAgent,
                ...(!real && { url: location.href }), runId,
              });
              count++;
            }
          }
        }
        say(name + ' · 完成 ' + count + ' 项');
        return count;
      } finally {
        showPreview();
        running = false;
      }
    }
    showPreview();
    window.miyooS1c = {
      run: suite, ready: true, scene: { boards: fixture.boards.length, edges: fixture.edges.length },
      focus: id => preview.focus(id), fitView: () => preview.fitView(), state: () => preview.state(),
      setViewport: camera => preview.render(camera),
      ...(real && { interact: enabled => stage.toggleAttribute('data-miyoo-interact', enabled) }),
      ...(options.variant && { adapter: () => preview.adapter }),
    };
    run.onclick = () => void suite().catch(error => say(String(error)));
  }
}
