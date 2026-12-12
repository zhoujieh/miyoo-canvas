import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDesignStates } from '../audit/design-states.mjs';
import { uiBoundaryViolations } from '../audit/ui-boundary.mjs';
import { frameSummary } from './fixtures/frame-intervals.mjs';

const args = process.argv.slice(2);
const shots = args.includes('--shots');
const menuCounterexample = args.includes('--self-test-menu');
const output = shots ? fileURLToPath(new URL('../../../.artifacts/shots/p20-shots/', import.meta.url))
  : await mkdtemp(path.join(tmpdir(), 'miyoo-motion-'));
await mkdir(output, { recursive: true });
const report = [];
let performanceSamples = new Map();
let retryScenarios;
const action = label => `button[aria-label="${label}"]`;
const plane = '.canvas-plane';
const camera = '.react-flow__viewport';
const cssName = property => property.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
const allowed = new Set(['opacity', 'transform', 'height', 'maxHeight', 'backgroundColor', 'color', 'boxShadow', 'stroke', 'strokeDashoffset']);
const discrete = new Set(['display', 'overlay', 'visibility']);
const repeats = 5;
const dragLabels = { show: '辅助线出现', hide: '辅助线消失', rebound: '松手回弹' };
const sceneKey = (name, reduced) => JSON.stringify({ name, reduced });

function recordIntervals(name, reduced, intervals) {
  assert.ok(intervals.length, '动画期间没有采到帧间隔');
  const key = sceneKey(name, reduced);
  const samples = performanceSamples.get(key) ?? [];
  samples.push(...intervals);
  performanceSamples.set(key, samples);
}

async function frameCapture(browser, trigger, name) {
  const frames = [];
  const off = browser.on('Page.screencastFrame', ({ sessionId, data, metadata }) => {
    frames.push({ data, time: metadata.timestamp });
    void browser.call('Page.screencastFrameAck', { sessionId }).catch(() => {});
  });
  try {
    await browser.call('Page.startScreencast', { format: 'jpeg', quality: 82, maxWidth: 1080, maxHeight: 675, everyNthFrame: 1 });
    const result = await trigger();
    assert.ok(frames.length >= 5, name + ' 至少有五帧');
    const subset = frames.length <= 12 ? frames : Array.from({ length: 12 }, (_, index) => frames[Math.round(index * (frames.length - 1) / 11)]);
    await Promise.all(subset.map(({ data }, index) => writeFile(
      path.join(output, `motion-${name}-${String(index + 1).padStart(2, '0')}.jpg`), Buffer.from(data, 'base64'))));
    return result;
  } finally {
    await browser.call('Page.stopScreencast');
    off();
  }
}

async function arm(browser, selector, duration, trackCamera = false) {
  await browser.evaluate((selector, duration, trackCamera) => {
    const snapshot = () => {
      const nodes = [...document.querySelectorAll(selector)];
      const style = nodes.map(node => {
        const css = getComputedStyle(node);
        return [css.opacity, css.transform, css.height, css.backgroundColor, css.color, css.boxShadow];
      });
      const animations = nodes.flatMap(node => node.getAnimations()).flatMap(animation => {
        const target = animation.effect?.target;
        if (!(target instanceof Element) || !target.matches(selector) || animation.playState !== 'running') return [];
        const attrs = animation.transitionProperty ? [animation.transitionProperty] :
          [...new Set(animation.effect.getKeyframes().flatMap(frame => Object.keys(frame)))]
            .filter(key => !['offset', 'computedOffset', 'easing', 'composite'].includes(key));
        return [{ attrs, duration: animation.effect.getComputedTiming().duration, elapsed: animation.currentTime }];
      });
      return { style, animations };
    };
    const before = snapshot().style;
    window.p20Motion = new Promise(resolve => {
      const frames = [];
      const intervals = [];
      const longFrames = [];
      const observer = PerformanceObserver.supportedEntryTypes.includes('long-animation-frame')
        ? new PerformanceObserver(list => longFrames.push(...list.getEntries())) : null;
      observer?.observe({ type: 'long-animation-frame' });
      let start, last, intermediate;
      let frameWindow = duration;
      const timestamp = performance.now();
      const collect = now => {
        if (start === undefined) {
          const initial = snapshot();
          if (initial.animations.length || JSON.stringify(initial.style) !== JSON.stringify(before)) {
            start = now;
            frames.push(initial);
            if (!trackCamera && initial.animations.length) {
              frameWindow = Math.max(...initial.animations.map(animation => animation.duration));
            }
          }
        }
        if (start !== undefined) {
          if (last !== undefined && last - start < frameWindow) intervals.push(now - last);
          last = now;
          if (!intermediate && now - start >= 40) {
            intermediate = snapshot();
            frames.push(intermediate);
          }
        }
        if ((start !== undefined && now - start >= duration + 80) || now - timestamp >= 2800) {
          if (observer) longFrames.push(...observer.takeRecords());
          observer?.disconnect();
          const blocking = longFrames.filter(frame => frame.startTime < start + frameWindow &&
            frame.startTime + frame.duration > start).map(frame => ({
            duration: frame.duration, blocking: frame.blockingDuration,
            scripts: frame.scripts.map(script => ({ function: script.sourceFunctionName,
              duration: script.duration, layout: script.forcedStyleAndLayoutDuration })),
          }));
          resolve({ before, intermediate, end: snapshot(), frames, intervals, blocking });
        } else requestAnimationFrame(collect);
      };
      requestAnimationFrame(collect);
    });
  }, selector, duration, trackCamera);
}

async function inspect(browser, { tools, project, width }, reduced) {
  const failures = [];
  const pause = async () => browser.evaluate(() => new Promise(resolve => setTimeout(resolve, 300)));
  const click = selector => browser.click(selector);
  const activate = selector => browser.evaluate(selector => {
    const button = document.querySelector(selector);
    if (!button || button.closest('[inert]')) throw Error('找不到可用控件 ' + selector);
    button.click();
  }, selector);
  const hover = async selector => browser.mouse('mouseMoved', ...await browser.point(selector), 'none');
  const keyboard = async key => { await browser.focus(plane); await browser.key(key); };
  const desktop = '#desktop-scenes';
  const inspector = '#canvas-inspector';
  const menu = '[popover]:has([role="menu"]), [popover][role="menu"]';
  const dialog = 'dialog.ui-dialog';
  const list = '.review-sidebar-list';
  const movingSelectors = `${plane} .react-flow__node, ${plane} .react-flow__node *, ${plane} .react-flow__edge, ${plane} .react-flow__edge *`;

  async function sample(name, selector, trigger, { duration = 180, trackCamera = false, evidence, simultaneous = false } = {}) {
    const measure = async () => {
      await arm(browser, selector, duration, trackCamera);
      await trigger();
      return browser.evaluate(() => window.p20Motion);
    };
    try {
      const result = shots && evidence ? await frameCapture(browser, measure, evidence) : await measure();
      if (retryScenarios && !retryScenarios.has(sceneKey(name, reduced))) return;
      const active = result.frames.flatMap(frame => frame.animations)
        .map(entry => ({ ...entry, attrs: entry.attrs.map(cssName) }))
        .filter(item => item.attrs.some(attr => !discrete.has(attr)));
      const transientCamera = trackCamera && result.intermediate &&
        result.intermediate.style[0]?.[1] !== result.end.style[0]?.[1];
      const ongoing = result.end.animations.filter(item => item.attrs.some(attr => !discrete.has(attr)));
      if (!reduced) {
        assert.ok(result.intermediate && (result.intermediate.animations.some(item => item.attrs.some(attr => !discrete.has(attr))) || transientCamera),
          '40ms 缺少中间态');
        assert.ok(active.length || transientCamera, '没有动画');
        if (simultaneous) assert.ok(transientCamera && active.some(entry => entry.attrs.includes('transform')), '没有同时捕获镜头与面板位移');
        assert.ok(!ongoing.length, '超时后动画尚未结束 ' + JSON.stringify(ongoing));
        assert.ok(active.every(({ duration, attrs }) => duration >= 100 && duration <= 400 &&
          attrs.every(attr => allowed.has(attr) || discrete.has(attr))), JSON.stringify(active.slice(0, 12)));
      } else {
        assert.ok(active.every(({ duration, attrs }) => duration <= 120 &&
          attrs.every(attr => attr === 'opacity' || discrete.has(attr))), JSON.stringify(active.slice(0, 12)));
        assert.ok(!transientCamera, '减少动态效果下镜头仍移动');
      }
      if (!shots && (active.length || transientCamera || result.intervals.length)) {
        recordIntervals(name, reduced, result.intervals);
      }
      const max = Math.max(0, ...result.intervals);
      report.push({ name, reduced, attempt: retryScenarios ? 2 : 1, frames: result.intervals.length, max,
        ...(max > 50 && { blocking: result.blocking }),
        duration: [...new Set(active.map(entry => entry.duration))], camera: Boolean(transientCamera) });
    } catch (error) {
      failures.push({ name, reduced, error: error.message });
    }
  }

  const board = '[data-board="board-1"]';
  if (menuCounterexample) {
    await browser.evaluate(() => document.head.append(Object.assign(document.createElement('style'), {
      textContent: '[popover]:has([role="menu"]), [popover][role="menu"] { transition: none !important; animation: none !important; }',
    })));
    await sample('菜单展开', menu, () => click('.workspace-zoom'));
    assert.ok(failures.some(result => result.name === '菜单展开'), '菜单入场反例未触发');
    report.push(...failures);
    return;
  }

  if (width <= 600) {
    const drawer = 'dialog.ui-drawer';
    await sample('窄屏抽屉打开', drawer, () => click(action('切换场景')));
    await sample('窄屏抽屉关闭', drawer, () => browser.key('Escape'), { duration: 120 });
    report.push(...failures);
    return;
  }

  await sample('画板加载完成', board + ' .ui-board-content-cover', () => {});
  const cupboard = action('切换场景菜单');
  if (await browser.query(desktop + ':not([inert])')) await click(cupboard);
  await pause();
  await sample('场景面板展开', desktop, () => click(cupboard), { evidence: 'panel-open' });
  await sample('场景面板收起', desktop, () => click(cupboard), { duration: 120, evidence: 'panel-close' });
  await sample('菜单展开', menu, () => click('.workspace-zoom'), { evidence: 'menu' });
  await sample('菜单收起', menu, () => browser.key('Escape'), { duration: 120 });
  await sample('对话框打开', dialog, () => click(action('打开快捷键一览')), { evidence: 'dialog' });
  await sample('对话框关闭', dialog, () => browser.key('Escape'), { duration: 120 });
  await sample('悬停提示', '.ui-tool-tip', () => hover(action('编辑元素')), { duration: 120 });
  await sample('悬停提示退场', '.ui-tool-tip', () => browser.mouse('mouseMoved', 700, 760, 'none'), { duration: 120 });
  await sample('检查器展开', inspector, () => keyboard('v'));
  await sample('检查器固定', inspector, () => click(action('固定到右侧')), { duration: 280 });
  await sample('检查器取消固定', inspector, () => click(action('取消固定')), { duration: 280 });
  const other = '[data-board="board-2"] .board-title';
  await sample('跟随检查器换对象', inspector, () => click(other), { duration: 280 });
  await activate('[data-board="board-1"] .board-title');
  await pause();
  if (!await browser.query(plane + '[data-mode="edit"]')) await keyboard('v');
  await browser.wait('[data-board="board-1"] iframe[data-interactive="true"]');
  const boardTargets = await browser.evaluate(() => {
    const iframe = document.querySelector('[data-board="board-1"] iframe');
    const box = iframe.getBoundingClientRect();
    return [
      [box.left + box.width * 0.5, box.top + box.height * 0.22],
      [box.left + box.width * 0.5, box.top + box.height * 0.45],
    ];
  });
  await browser.mouse('mouseMoved', ...boardTargets[0], 'none');
  await browser.clickAt(...boardTargets[0]);
  await browser.wait('[data-testid="selected-element"]');
  await pause();
  const firstSubtitle = await browser.text('.workspace-inspector .ui-panel-subtitle');
  await browser.evaluate(() => {
    window.__censusStyleRoot = document.querySelector('#canvas-inspector .canvas-style-inspector');
    window.p20ElementSwitch = new Promise(resolve => {
      const start = performance.now();
      let active = 0;
      function measure(now) {
        active += document.getAnimations().filter(animation =>
          animation.playState === 'running' && animation.effect?.target?.matches?.('#canvas-inspector [data-motion-collapse]')).length;
        if (now - start >= 200) resolve(active);
        else requestAnimationFrame(measure);
      }
      requestAnimationFrame(measure);
    });
  });
  await browser.mouse('mouseMoved', ...boardTargets[1], 'none');
  await browser.clickAt(...boardTargets[1]);
  const switchAnims = await browser.evaluate(() => window.p20ElementSwitch);
  const secondSubtitle = await browser.text('.workspace-inspector .ui-panel-subtitle');
  const sameRootAfterSwitch = await browser.evaluate(() => window.__censusStyleRoot === document.querySelector('#canvas-inspector .canvas-style-inspector'));
  assert.notEqual(secondSubtitle, firstSubtitle, '切换元素不重放展开动画：实际切换到不同元素');
  assert.equal(sameRootAfterSwitch, true, '切换元素不重放展开动画：面板根节点保持同一个');
  assert.equal(switchAnims, 0, '切换元素不重放展开动画：无展开动画运行');
  report.push({ name: '切换元素不重放展开动画', reduced, activeAnimations: switchAnims });
  await activate(other);
  await pause();
  await sample('选中框', '.ui-board-selection', () => activate(board + ' .board-title'), { duration: 120 });
  await keyboard('c');
  await click('[data-testid="change-sheet-trigger"]');
  await click('[data-board="board-1"] .board-title');
  await pause();
  const row = '.review-row[data-annotation-id]';
  const filter = '.change-sheet-popover .ui-segmented';
  await browser.wait(row);
  await sample('标注气泡打开', '.ui-annotation-presence', () => click(row + ' .review-row-main'));
  await sample('标注气泡关闭', '.ui-annotation-presence', () => click(action('收起讨论')), { duration: 120 });
  await sample('行内操作', '.review-row-actions', () => hover('[data-annotation-id="note-2"] .review-row-main'), { duration: 120 });
  await sample('分段滑块', filter + ' .ui-segment-thumb', () => activate(filter + ' button[data-value="all"]'));
  await sample('筛选内容替换', list, () => activate(filter + ' button[data-value="open"]'), { duration: 180 });

  await click('[data-board="board-1"] .board-title');
  await pause();
  const file = path.join(project, 'canvas/annotations.json');
  const data = JSON.parse(await readFile(file));
  const note = { ...data.items[0], id: 'note-motion-census', scene: 'board-1', point: { x: .44, y: .55 }, text: '动效普查临时标注', status: 'open' };
  const temporaryRow = `[data-motion-presence="row"]:has([data-annotation-id="${note.id}"])`;
  const writeNotes = items => writeFile(file, JSON.stringify({ ...data, items }));
  await sample('评审行新增', temporaryRow, () => writeNotes([...data.items, note]), { evidence: 'row-add' });
  await sample('评审行删除', temporaryRow, () => writeNotes(data.items), { duration: 120, evidence: 'row-remove' });

  // A second insert/delete measures the floating pin independent of the review-row height.
  const pin = '[data-motion-presence="pin"]:has([data-annotation-pin-id="note-motion-census"]), [data-annotation-pin-id="note-motion-census"]';
  await sample('标注钉新增', pin, () => writeNotes([...data.items, note]));
  await sample('标注钉删除', pin, () => writeNotes(data.items), { duration: 120 });
  await click('[data-testid="change-sheet-trigger"]');
  if (!await browser.query(desktop + ':not([inert])')) await activate(cupboard);
  await pause();
  const group = '.scene-nav-group button.ui-section-header';
  await sample('分组折叠', '.scene-nav-group [data-motion-collapse]', () => activate(group));
  await sample('分组展开', '.scene-nav-group [data-motion-collapse]', () => activate(group));
  await sample('按钮悬停底色', '.workspace-scene-trigger', () => hover(cupboard), { duration: 120 });

  if (!await browser.query(desktop + ':not([inert])')) await activate(cupboard);
  // 折叠用例之后确保目标分组可见，并在同一次交互启动镜头与检查器。
  await keyboard('v');
  await pause();
  const scene = '[data-scene-order-id="state-1"] .scene-nav-item';
  await sample('场景切换与检查器同时移动', camera + ', ' + inspector, async () => {
    await browser.evaluate(([scene, pin]) => {
      document.querySelector(scene).click();
      document.querySelector(pin)?.click();
    }, [scene, action('固定到右侧')]);
  },
    { duration: 280, trackCamera: true, simultaneous: true, evidence: 'scene' });
  await browser.focus(plane);
  await browser.key('-', 4);
  await browser.key('-', 4);
  await pause();
  await sample('显示全部', camera, async () => {
    await browser.focus(plane);
    await browser.key('0', 4);
  }, { duration: 280, trackCamera: true });
  const focus = action('聚焦当前页面');
  await browser.focus(plane);
  await browser.key('-', 4);
  await browser.key('-', 4);
  await pause();
  await sample('聚焦当前页面', camera, () => activate(focus), { duration: 280, trackCamera: true });
  await activate(action('主题：跟随系统'));
  await sample('主题切换', '.workspace', () => activate(action('主题：浅色')), { evidence: 'theme' });

  const agent = { agentId: 'motion-census', name: '动效普查', boardId: 'board-1', sceneId: 'flow-1', x: .5, y: .6 };
  await sample('协作者进入', '.ui-agent-presence', () => tools('miyoo_set_presence', agent));
  await sample('协作者离开', '.ui-agent-presence', () => tools('miyoo_clear_presence', { agentId: agent.agentId }), { duration: 120 });
  await sample('错误提示', '.workspace-statusbar [data-motion-presence="notice"]', async () => {
    await browser.evaluate(() => {
      const original = window.fetch;
      window.fetch = (resource, ...options) => resource === '/api/open-external'
        ? Promise.resolve(new Response(JSON.stringify({ message: '系统浏览器不可用' }), { status: 503 }))
        : original(resource, ...options);
    });
    await click(action('在系统浏览器打开'));
  });
  await sample('连接中断', '.workspace-connection > span', async () => {
    await browser.evaluate(() => {
      window.p20Events.close();
      window.p20Events.dispatchEvent(new Event('error'));
    });
  });
  const background = await browser.evaluate(() => {
    for (const y of [770, 670, 570, 470]) {
      for (const x of [770, 670, 570, 470, 370]) {
        if (document.elementFromPoint(x, y)?.matches('.canvas-plane, .react-flow__pane')) return [x, y];
      }
    }
  });
  assert.ok(background, '有可实际操作的画布空白处');
  const transform = () => browser.evaluate(selector => document.querySelector(selector)?.style.transform, camera);
  const captureGesture = async (name, trigger) => {
    const before = await transform();
    await browser.evaluate(selectors => {
      window.p20Gesture = new Promise(resolve => {
        const start = performance.now();
        let active = 0;
        function measure(now) {
          active += document.getAnimations().filter(animation =>
            animation.effect?.target?.matches(selectors) && animation.playState === 'running').length;
          if (now - start >= 200) resolve(active);
          else requestAnimationFrame(measure);
        }
        requestAnimationFrame(measure);
      });
    }, movingSelectors);
    await trigger();
    const active = await browser.evaluate(() => window.p20Gesture);
    assert.notEqual(await transform(), before, name + '触发实际相机变化');
    assert.equal(active, 0, name + '期间画板和连线没有活动动效');
    report.push({ name, reduced, activeAnimations: active });
  };
  const [x, y] = background;
  await browser.focus(plane);
  await captureGesture('画布平移', async () => {
    await browser.keyEvent(' ');
    await browser.mouse('mouseMoved', x, y, 'none');
    await browser.mouse('mousePressed', x, y, 'left', 1);
    await browser.mouse('mouseMoved', x + 30, y + 12, 'left', 1);
    await browser.mouse('mouseReleased', x + 30, y + 12);
    await browser.keyEvent(' ', 0, 'keyUp');
  });
  await captureGesture('画布滚轮缩放', () => browser.call('Input.dispatchMouseEvent', {
    type: 'mouseWheel', x, y, deltaX: 0, deltaY: 120, modifiers: 4,
  }));
  report.push(...failures);
}

async function measureDrag(browser, name, run) {
  const selector = name === 'rebound' ? '.react-flow__node[data-id="board-1"]'
    : '.ui-alignment-layer [data-motion-presence]';
  const duration = name === 'rebound' ? 280 : 120;
  await arm(browser, selector, duration);
  const value = await run();
  if (name === 'show') {
    const active = await browser.evaluate(() => document.getAnimations().filter(animation =>
      animation.effect?.target?.closest?.('.react-flow__node, .react-flow__edge')).length);
    assert.equal(active, 0, '拖动时画板和连线没有活动动效');
  }
  const sample = await browser.evaluate(() => window.p20Motion);
  const label = dragLabels[name];
  if (retryScenarios && !retryScenarios.has(sceneKey(label, false))) return value;
  const active = sample.intermediate?.animations ?? [];
  const middle = active.some(animation => animation.attrs.includes(name === 'rebound' ? 'transform' : 'opacity'));
  if (middle) recordIntervals(label, false, sample.intervals);
  report.push({ name: label, frames: sample.intervals.length, duration, error: middle ? undefined : '40ms 缺少中间态' });
  return value;
}

const modes = menuCounterexample || shots ? ['no-preference']
  : ['no-preference', 'reduce'].flatMap(mode => Array(repeats).fill(mode));
for (const mode of modes) {
  await runDesignStates(output, (browser, context) => inspect(browser, context, mode === 'reduce'),
    ['S19'], { sizes: shots || menuCounterexample ? [[1440, 900]] : [[1440, 900], [560, 720]], motionPreference: mode });
}
const runDrag = measureDragPerformance => runDesignStates(output, () => {}, ['S15'], {
    measureDragPerformance,
    sizes: [[1440, 900]], motionPreference: 'no-preference', dragChecks: true, motionDrag: measureDrag,
});
for (let repeat = 0; !shots && !menuCounterexample && repeat < repeats; repeat++) {
  await runDrag(true);
}
const firstAttempt = new Map([...performanceSamples].map(([key, samples]) => [key, frameSummary(samples)]));
retryScenarios = new Set([...firstAttempt].filter(([, stats]) => stats.overBudget).map(([key]) => key));
performanceSamples = new Map();
if (retryScenarios.size) {
  const dragNames = Object.values(dragLabels);
  for (const reduced of [false, true]) {
    const names = [...retryScenarios].map(key => JSON.parse(key))
      .filter(scene => scene.reduced === reduced && !dragNames.includes(scene.name)).map(scene => scene.name);
    if (!names.length) continue;
    const sizes = [];
    if (names.some(name => !name.startsWith('窄屏抽屉'))) sizes.push([1440, 900]);
    if (names.some(name => name.startsWith('窄屏抽屉'))) sizes.push([560, 720]);
    for (let attempt = 0; attempt < repeats; attempt++) {
      await runDesignStates(output, (browser, context) => inspect(browser, context, reduced),
        ['S19'], { sizes, motionPreference: reduced ? 'reduce' : 'no-preference' });
    }
  }
  if (dragNames.some(name => retryScenarios.has(sceneKey(name, false)))) {
    for (let attempt = 0; attempt < repeats; attempt++) await runDrag(false);
  }
}
for (const [key, first] of firstAttempt) {
  const attempts = [first];
  if (performanceSamples.has(key)) attempts.push(frameSummary(performanceSamples.get(key)));
  const latest = attempts.at(-1);
  const error = !latest.enough ? '帧间隔样本少于 30 个'
    : latest.overBudget ? '帧间隔超限' : undefined;
  report.push({ ...JSON.parse(key), p95: latest.p95Ms, frames: latest.frames, max: latest.maxMs, attempts, summary: true, error });
}
const staticFailures = await uiBoundaryViolations();
for (const result of report) console.log(JSON.stringify(result));
const failures = report.filter(item => item.error);
assert.deepEqual(staticFailures, []);
if (failures.length || menuCounterexample) process.exitCode = 1;
