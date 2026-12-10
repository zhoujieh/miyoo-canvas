import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitFor } from '../e2e/cdp.mjs';
import { runDesignStates, sampleOriginalGlassEdges, themeScreens } from './design-states.mjs';

const args = process.argv.slice(2);
assert.ok(args.length === 0 || (args.length === 1 && ['--p6b', '--p6d', '--p6e', '--p6-integrate', '--p8', '--p8-before', '--p13', '--p17', '--p18', '--p19'].includes(args[0])),
  '参数为 --p6b、--p6d、--p6e、--p6-integrate、--p8 、--p8-before 、--p13 、--p17、--p18 或 --p19');
const p6b = args.includes('--p6b');
const p6d = args.includes('--p6d');
const p6e = args.includes('--p6e');
const integration = args.includes('--p6-integrate');
const p19 = args.includes('--p19');
const p18 = args.includes('--p18');
const p17 = args.includes('--p17');
const p13 = args.includes('--p13');
const p8Before = args.includes('--p8-before');
const p8 = args.includes('--p8') || p8Before;
const directory = p19 ? fileURLToPath(new URL('../../../.artifacts/shots/p19-shots/', import.meta.url))
  : p18 ? fileURLToPath(new URL('../../../.artifacts/shots/p18-shots/', import.meta.url))
  : p17 ? fileURLToPath(new URL('../../../.artifacts/shots/p17-shots/', import.meta.url))
  : p13 ? fileURLToPath(new URL('../../../.artifacts/shots/p13-shots/', import.meta.url))
  : p6d ? fileURLToPath(new URL('../../../.artifacts/shots/p6d-shots/', import.meta.url))
  : p6b ? fileURLToPath(new URL('../../../.artifacts/shots/p6b-shots/', import.meta.url))
  : p6e ? fileURLToPath(new URL('../../../.artifacts/shots/p6e-shots/', import.meta.url))
  : integration ? fileURLToPath(new URL('../../../.artifacts/shots/p6-integrate-shots/', import.meta.url))
  : p8 ? fileURLToPath(new URL('../../../.artifacts/shots/p8-shots/', import.meta.url))
  : await mkdtemp(path.join(tmpdir(), 'miyoo-design-screens-'));
await mkdir(directory, { recursive: true });
console.log('截图目录 ' + directory);

async function capture(browser, { state, width, height, theme, variant }) {
  if (p6e && state === 'S9') {
    const longRow = '[data-scene-order-id="flow-5"] .scene-nav-item';
    const label = longRow + ' .ui-list-text';
    const title = await browser.text(label);
    assert.ok(await browser.evaluate(selector => {
      const text = document.querySelector(selector);
      return text.scrollWidth > text.clientWidth && getComputedStyle(text).textOverflow === 'ellipsis';
    }, label), '场景长标题在目录中以省略号截断');
    if (width === 1440) {
      const clip = await browser.evaluate(() => {
        const panel = document.querySelector('.workspace-scene-surface').getBoundingClientRect();
        const selected = document.querySelector('[data-scene-order-id="flow-1"]').getBoundingClientRect();
        const page = document.querySelector('[data-scene-order-id="state-1"]').getBoundingClientRect();
        return { x: panel.left, y: selected.top - 4, width: panel.width, height: page.bottom - selected.top + 8, scale: 2 };
      });
      await browser.shot(path.join(directory, 'selected-and-default-icons.png'), clip);
    }
    await browser.mouse('mouseMoved', ...await browser.point(longRow), 'none');
    await waitFor(() => browser.evaluate(title => [...document.querySelectorAll('[role="tooltip"]')]
      .some(node => node.checkVisibility() && node.textContent.includes(title)), title), '场景悬停显示完整标题');
  }
  const filename = path.join(directory, `${state}${variant ? '-' + variant : ''}${p6d || integration || p8 || p13 || p17 || p18 ? '-' + theme : ''}-${width}x${height}.png`);
  await browser.shot(filename);
  console.log(filename);
  if (p6d && state === 'S4a') {
    const { clip, overlapsBoard } = await browser.evaluate(() => {
      const panel = document.querySelector('.ui-inspector').getBoundingClientRect();
      const x = Math.max(0, Math.floor(panel.left) - 72);
      const y = Math.max(0, Math.floor(panel.top) - 16);
      const height = 268;
      const overlapsBoard = [...document.querySelectorAll('[data-board-surface]')].some(node => {
        const board = node.getBoundingClientRect();
        const width = Math.min(panel.right, board.right) - Math.max(panel.left, board.left);
        const visibleHeight = Math.min(panel.bottom, board.bottom, y + height) - Math.max(panel.top, board.top);
        return width > 100 && visibleHeight > 60;
      });
      return { clip: { x, y, width: Math.min(innerWidth - x, Math.ceil(panel.width) + 88), height, scale: 2 }, overlapsBoard };
    });
    assert.ok(overlapsBoard, '局部截图中的检查器覆盖画板');
    await browser.shot(path.join(directory, `S4a-${theme}-glass-detail.png`), clip);
  }
}

function emulate(browser, theme, transparency = 'no-preference') {
  return browser.call('Emulation.setEmulatedMedia', { features: [
    { name: 'prefers-color-scheme', value: theme },
    { name: 'prefers-reduced-motion', value: 'reduce' },
    { name: 'prefers-reduced-transparency', value: transparency },
  ] });
}

async function samplePan(browser) {
  const x = 720, y = 760;
  const position = () => browser.evaluate(() => document.querySelector('.canvas-plane').style.getPropertyValue('--miyoo-camera-x'));
  await browser.focus('.canvas-plane');
  await browser.keyEvent(' ');
  await browser.mouse('mousePressed', x, y, 'left', 1);
  const before = await position();
  await browser.evaluate(() => {
    window.panFrames = new Promise(resolve => {
      const intervals = [];
      requestAnimationFrame(start => {
        let previous = start;
        function frame(timestamp) {
          intervals.push(timestamp - previous);
          previous = timestamp;
          if (timestamp - start < 3000) requestAnimationFrame(frame);
          else resolve(intervals);
        }
        requestAnimationFrame(frame);
      });
    });
  });
  const start = performance.now();
  while (performance.now() - start < 3000) {
    const elapsed = performance.now() - start;
    await browser.mouse('mouseMoved', x + elapsed / 10, y + Math.sin(elapsed / 400) * 55, 'left', 1);
  }
  await browser.mouse('mouseReleased', x + 300, y, 'left');
  await browser.keyEvent(' ', 0, 'keyUp');
  assert.notEqual(await position(), before, '空格加拖动使画布发生位移');
  const samples = (await browser.evaluate(() => window.panFrames)).sort((a, b) => a - b);
  return { frames: samples.length, p50Ms: samples[Math.floor(samples.length * 0.5)],
    p95Ms: samples[Math.floor(samples.length * 0.95)], maxMs: samples.at(-1), over25Ms: samples.filter(ms => ms > 25).length };
}

async function verifyTheme(browser) {
  await emulate(browser, 'dark', 'reduce');
  const glass = () => browser.evaluate(() => {
    const style = getComputedStyle(document.querySelector('.ui-tool-capsule'));
    return [style.backgroundColor, style.backdropFilter];
  });
  await waitFor(async () => (await glass())[1] === 'none', '减少透明度');
  const reduced = await glass();
  assert.deepEqual(reduced, ['rgb(26, 26, 29)', 'none']);
  const opaquePan = await samplePan(browser);
  await emulate(browser, 'dark');
  await waitFor(async () => (await glass())[1] === 'blur(24px) saturate(1.5)', '恢复玻璃');
  const glassPan = await samplePan(browser);

  const button = name => `button[aria-label="主题：${name}"]`;
  const mode = () => browser.evaluate(() => document.documentElement.dataset.theme);
  const boardPaint = () => browser.evaluate(() => {
    const style = getComputedStyle(document.querySelector('[data-board-surface]'));
    return [style.backgroundColor, style.colorScheme, style.backdropFilter];
  });
  const board = await boardPaint();
  assert.deepEqual(board, ['rgb(255, 255, 255)', 'light dark', 'none']);
  await browser.click(button('跟随系统'));
  assert.equal(await mode(), 'light');
  assert.deepEqual(await boardPaint(), board);
  await browser.click(button('浅色'));
  assert.equal(await mode(), 'dark');
  await emulate(browser, 'light');
  assert.equal(await mode(), 'dark', '显式深色优先于系统浅色');

  const script = await browser.call('Page.addScriptToEvaluateOnNewDocument', {
    source: '(' + function () {
      if (window !== window.top) return;
      const read = () => ({ ready: document.readyState, theme: document.documentElement.dataset.theme,
        background: getComputedStyle(document.documentElement).backgroundColor });
      const observer = new MutationObserver(() => {
        if (!document.documentElement?.dataset.theme) return;
        window.themeBeforeReady = read();
        observer.disconnect();
      });
      observer.observe(document, { subtree: true, attributes: true, attributeFilter: ['data-theme'] });
      document.addEventListener('DOMContentLoaded', () => {
        requestAnimationFrame(() => { window.themeAfterReady = read(); });
      }, { once: true });
    }.toString() + ')();',
  });
  await browser.call('Page.reload');
  await waitFor(() => browser.evaluate(() => window.themeAfterReady), 'DOMContentLoaded 后采样');
  const startUp = await browser.evaluate(() => [window.themeBeforeReady, window.themeAfterReady]);
  assert.equal(startUp[0].ready, 'loading');
  assert.ok(['interactive', 'complete'].includes(startUp[1].ready));
  for (const frame of startUp) {
    assert.equal(frame.theme, 'dark');
    assert.equal(frame.background, 'rgb(14, 14, 16)');
  }
  await browser.call('Page.removeScriptToEvaluateOnNewDocument', { identifier: script.identifier });
  await browser.click(button('深色'));
  assert.equal(await mode(), 'light');
  await emulate(browser, 'dark');
  await waitFor(async () => await mode() === 'dark', '跟随系统实时变深');
  await emulate(browser, 'light');
  await waitFor(async () => await mode() === 'light', '跟随系统实时变浅');
  await emulate(browser, 'dark');
  console.log(JSON.stringify({ startUp, reduced, opaquePan, glassPan, liveSystemSwitch: true }));
}

async function verifyWorkspaceControls(browser) {
  for (const [width, height] of [[1440, 900], [1024, 720], [560, 720]]) {
    await browser.call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    const geometry = await browser.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const regions = ['.workspace-topbar', '.workspace-tabs', '.workspace-top-actions', '.canvas-controls', '[aria-label^="主题："]'];
      const boxes = regions.map(selector => document.querySelector(selector).getBoundingClientRect().toJSON());
      const overlaps = boxes.flatMap((a, index) => boxes.slice(index + 1).flatMap((b, offset) =>
        a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
          ? [[regions[index], regions[index + offset + 1]]] : []));
      const controls = [...document.querySelectorAll('.workspace-top-actions button, .canvas-controls button, button[aria-label^="主题："]')];
      const blocked = controls.filter(button => {
        const { x, y, width, height } = button.getBoundingClientRect();
        return width && height && !button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      }).map(button => button.getAttribute('aria-label'));
      return { overlaps, blocked, controls: controls.length };
    });
    assert.ok(geometry.controls >= 3);
    assert.deepEqual(geometry.overlaps, [], `${width}px 工作区控件不重叠`);
    assert.deepEqual(geometry.blocked, [], `${width}px 工作区按钮可命中`);
    console.log(`${width}px 控件几何：${JSON.stringify(geometry)}`);
  }
  await browser.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
}

if (p19) {
  async function captureP19(browser, { state, variant, theme, width, height, reviewRow }) {
    const label = [state, variant, theme, width === 1440 ? null : width + "x" + height].filter(Boolean).join('-');
    const full = path.join(directory, 'after-' + label + '.png');
    await browser.shot(full);
    if (reviewRow) {
      const png = await browser.evaluate(async (selector, imageData) => {
        const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
        const image = new Image();
        image.src = 'data:image/png;base64,' + imageData;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = (width + 8) * 2;
        canvas.height = (height + 8) * 2;
        canvas.getContext('2d').drawImage(image, x - 4, y - 4, width + 8, height + 8, 0, 0, canvas.width, canvas.height);
        return canvas.toDataURL().split(',')[1];
      }, reviewRow, (await readFile(full)).toString('base64'));
      await writeFile(path.join(directory, 'detail-' + label + '.png'), Buffer.from(png, 'base64'));
    }
    console.log(label);
  }
  for (const theme of ['light', 'dark']) {
    await runDesignStates(directory, captureP19, ['S13', 'S16', 'S17', 'S18'], { theme, sizes: [[1440, 900]] });
  }
  await runDesignStates(directory, captureP19, ['S4a', 'S4c', 'S6', 'S6b', 'S11', 'S14'], {
    sizes: [[1440, 900]], panelVariants: true,
  });
} else if (p8) {
  async function captureDefaultEdge(browser) {
    // 固定比较两版本中位置和标签均保持不变的首条连线，裁切在画板边缘之间。
    const clip = await browser.evaluate(() => {
      const line = document.querySelector('[data-link-from="board-1"][data-link-to="board-2"] > path.flow-link');
      const start = line.getPointAtLength(0).matrixTransform(line.getScreenCTM());
      // 取胶囊前的一段，独立比较路径描边的像素。
      const x = Math.ceil(start.x) + 24;
      return { x, y: Math.floor(start.y) - 12, width: 45, height: 24, scale: 1 };
    });
    await browser.shot(path.join(directory, 'default-edge-' + (p8Before ? 'before' : 'after') + '.png'), clip);
    if (!p8Before) await compareFlowScreens(browser);
  }
  async function compareFlowScreens(browser) {
    const files = ['S1-before-light-1440x900.png', 'S1-light-1440x900.png', 'default-edge-before.png', 'default-edge-after.png'];
    const images = await Promise.all(files.map(async name =>
      'data:image/png;base64,' + (await readFile(path.join(directory, name))).toString('base64')));
    const { png, differentPixels, pixels } = await browser.evaluate(async sources => {
      const [before, after, edgeBefore, edgeAfter] = await Promise.all(sources.map(async src => {
        const image = new Image();
        image.src = src;
        await image.decode();
        return image;
      }));
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      const pixels = edgeBefore.width * edgeBefore.height;
      if (edgeBefore.width !== edgeAfter.width || edgeBefore.height !== edgeAfter.height) throw Error('连线裁切尺寸不同');
      canvas.width = edgeBefore.width;
      canvas.height = edgeBefore.height;
      ctx.drawImage(edgeBefore, 0, 0);
      const a = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(edgeAfter, 0, 0);
      const b = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let differentPixels = 0;
      for (let i = 0; i < a.length; i += 4) {
        if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2] || a[i + 3] !== b[i + 3]) differentPixels++;
      }
      canvas.width = before.width + after.width;
      canvas.height = Math.max(before.height, after.height);
      ctx.drawImage(before, 0, 0);
      ctx.drawImage(after, before.width, 0);
      return { png: canvas.toDataURL().split(',')[1], differentPixels, pixels };
    }, images);
    await writeFile(path.join(directory, 'S1-before-after-light.png'), Buffer.from(png, 'base64'));
    console.log(`默认曲线像素比较 ${differentPixels}/${pixels}`);
    assert.equal(differentPixels, 0);
  }
  if (p8Before) {
    await runDesignStates(directory, browser =>
      browser.shot(path.join(directory, 'S1-before-light-1440x900.png')), ['S1'], { sizes: [[1440, 900]] });
  } else {
    for (const theme of ['light', 'dark']) {
      await runDesignStates(directory, capture, ['S1', 'S2'], { theme, sizes: [[1440, 900]], verifyLinks: true });
      await runDesignStates(directory, capture, ['S2'], { theme, sizes: [[1024, 720]], verifyLinks: true });
    }
  }
  await runDesignStates(directory, captureDefaultEdge, ['S2'], { sizes: [[1440, 900]], cameraZoom: 1 });
} else if (p18) {
  for (const theme of ['light', 'dark']) {
    await runDesignStates(directory, async (browser, info) => {
      if (info.width !== 1440) return;
      if (info.state === 'S2') {
        await sampleOriginalGlassEdges(browser, '.canvas-controls .ui-tool-capsule',
          path.join(directory, `tool-capsule-${theme}.png`));
      } else if (info.state === 'S5a') {
        await browser.evaluate(() => { document.querySelector('.style-handoff .ui-panel-body').scrollTop = 32; });
        await browser.shot(path.join(directory, 'handoff-footer-light.png'));
      } else await capture(browser, info);
    }, theme === 'light' ? ['S2', 'S5a', 'S13'] : ['S2', 'S13'], { theme, sizes: [[1440, 900]] });
  }
  await runDesignStates(directory, (browser, info) => (info.variant === 'edge-strip'
    ? browser.shot(path.join(directory, 'edge-strip-light.png')) : undefined), ['S1'],
  { sizes: [[1440, 900]], verifyBoards: true, edgeStripFixture: true });
  await runDesignStates(directory, () => {}, ['S1'], { sizes: [[1440, 900]], cameraZoom: 0.8,
    loadingFixture: browser => browser.shot(path.join(directory, 'slow-loading-light.png')),
  });
  await runDesignStates(directory, () => {}, ['S15'], { sizes: [[1440, 900]], cameraZoom: 0.4, reboundChecks: true,
    captureDrag: (browser, name) => browser.shot(path.join(directory, `rebound-${name}.png`)),
  });
} else if (p17) {
  for (const theme of ['light', 'dark']) {
    await runDesignStates(directory, async (browser, info) => {
      if (info.state === 'S4a' && info.width === 1440) {
        await waitFor(() => browser.evaluate(() => {
          const panel = document.querySelector('.workspace-inspector .ui-panel').getBoundingClientRect();
          return [...document.querySelectorAll('.board-live-frame:not([hidden])')].some(frame => {
            const page = frame.getBoundingClientRect();
            return panel.left < page.right && page.left < panel.right && panel.top < page.bottom && page.top < panel.bottom;
          });
        }), '检查器实际覆盖实时画板');
      }
      if (info.width === 1440 && (!info.variant || info.variant === 'fixed')) return capture(browser, info);
    }, ['S1', 'S2', 'S4a', 'S11', 'S13', 'S14'], { theme, sizes: [[1440, 900]], verifyBoards: true });
  }
  await runDesignStates(directory, () => {}, ['S15'], {
    sizes: [[1440, 900]], dragChecks: true,
    captureDrag: (browser, name) => ['S15-dragging', 'S15-dropped'].includes(name)
      ? browser.shot(path.join(directory, `${name}-light-1440x900.png`)) : undefined,
  });
} else if (p13) {
  const comparisons = {
    'S4a-light': ['inspector', [550, 56, 320, 240]],
    'S14-dark': ['annotation', [525, 288, 390, 332]],
    'S13-light': ['shortcuts', [430, 12, 580, 876]],
  };
  async function captureP13(browser, info) {
    if (info.variant && info.variant !== 'fixed') return;
    await capture(browser, info);
    const comparison = comparisons[info.state + '-' + info.theme];
    if (info.width !== 1440 || !comparison) return;
    const [name, clip] = comparison;
    const files = [`before-${name}.png`, `${info.state}-${info.theme}-1440x900.png`];
    const images = await Promise.all(files.map(async file => (await readFile(path.join(directory, file))).toString('base64')));
    const png = await browser.evaluate(async (images, [x, y, width, height]) => {
      const canvas = document.createElement('canvas');
      canvas.width = width * 2 + 24;
      canvas.height = height + 44;
      const context = canvas.getContext('2d');
      context.fillStyle = '#F6F6F7';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.fillStyle = '#18181B';
      context.font = '600 15px sans-serif';
      for (const [index, data] of images.entries()) {
        const image = new Image();
        image.src = 'data:image/png;base64,' + data;
        await image.decode();
        const left = index * (width + 8) + 8;
        context.fillText(index === 0 ? '修复前' : '修复后', left, 24);
        context.drawImage(image, x, y, width, height, left, 36, width, height);
      }
      return canvas.toDataURL().split(',')[1];
    }, images, clip);
    await writeFile(path.join(directory, `compare-${name}.png`), Buffer.from(png, 'base64'));
  }
  for (const theme of ['light', 'dark']) {
    await runDesignStates(directory, captureP13, ['S2', 'S4a', 'S11', 'S13', 'S14'], { theme, sizes: [[1440, 900]] });
  }
} else if (integration) {
  async function captureIntegration(browser, info) {
    if (info.state === 'S11' && info.variant !== 'fixed') return;
    if (info.state === 'S4a') await browser.wait('#canvas-inspector[data-floating-side]:not([inert])');
    if (info.variant === 'fixed') {
      const selectedPin = await browser.evaluate(() => {
        const pin = document.querySelector('button[aria-label="取消固定"][aria-pressed="true"]');
        if (!pin) return false;
        const style = getComputedStyle(pin);
        const color = token => {
          const sample = document.createElement('span');
          sample.style.color = `var(${token})`;
          pin.append(sample);
          const result = getComputedStyle(sample).color;
          sample.remove();
          return result;
        };
        return style.backgroundColor === color('--colors-primary') && style.color === color('--colors-on-primary');
      });
      assert.ok(selectedPin, '固定图钉使用成对的选中态前景和背景 token');
    }
    await capture(browser, info);
    if (info.state === 'S1') await verifyWorkspaceControls(browser);
  }
  for (const theme of ['light', 'dark']) {
    await runDesignStates(directory, captureIntegration, ['S1', 'S2', 'S4a', 'S10', 'S11'], { theme, sizes: [[1440, 900]] });
  }
  await runDesignStates(directory, captureIntegration, ['S2', 'S4a'], { sizes: [[1024, 720]] });
} else if (p6d) {
  for (const theme of ['light', 'dark']) {
    await runDesignStates(directory, async (browser, info) => {
      await capture(browser, info);
      if (theme === 'dark' && info.state === 'S1') await verifyTheme(browser);
    }, themeScreens, { theme, sizes: [[1440, 900]] });
  }
} else if (p6b) {
  await runDesignStates(directory, capture, ['S10', 'S11'], { evidence: capture });
} else {
  await runDesignStates(directory, capture, p6e ? ['S2', 'S9'] : undefined);
}
