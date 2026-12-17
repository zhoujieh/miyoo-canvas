import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { waitFor } from './cdp.mjs';
import { runDesignStates } from '../audit/design-states.mjs';

export const iconStates = ['S1', 'S2', 'S4a', 'S5a'];
export const morphKinds = ['disclosure', 'theme', 'pin', 'drawer', 'visibility', 'sheet'];
const action = label => `button[aria-label="${label}"]`;
const mark = (selector, kind) => `${selector} [data-morph="${kind}"]`;
const fontPattern = /\/scene-nav-icons(?:-[A-Z\d]+)?\.woff2(?:$|\?)/i;
const liveMenu = '[popover]:popover-open [role="menu"][aria-label="画板操作"]';

export function iconNetwork(browser) {
  const files = [...new Set(browser.networkRequests.map(url => new URL(url).pathname))]
    .filter(pathname => pathname.startsWith('/ui/')).sort();
  assert.ok(files.includes('/ui/workspace.js'), 'CDP 网络记录包含工作区入口');
  assert.deepEqual(browser.networkRequests.filter(url => fontPattern.test(url)), []);
  return files;
}

async function menuItem(browser, text) {
  const point = await browser.evaluate((selector, label) => {
    const item = [...document.querySelectorAll(selector + ' [role="menuitem"]')]
      .find(node => node.textContent.trim() === label);
    if (!item) return;
    const { x, y, width, height } = item.getBoundingClientRect();
    return [x + width / 2, y + height / 2];
  }, liveMenu, text);
  assert.ok(point, text);
  await browser.clickAt(...point);
}

async function guidesMenu(browser) {
  const point = await browser.evaluate(() => {
    for (let y = innerHeight - 100; y > 110; y -= 25) {
      for (let x = 330; x < innerWidth - 100; x += 35) {
        const hit = document.elementFromPoint(x, y);
        if (hit?.closest('.canvas-plane') && !hit.closest('[data-board], [data-guide-id], button, [data-canvas-controls]')) {
          return [x, y];
        }
      }
    }
  });
  assert.ok(point, '画布空白位置');
  return async () => {
    await browser.clickAt(...point, 'right');
    await browser.wait(liveMenu);
  };
}

async function crop(browser, selector, padding = 4) {
  return browser.evaluate((sel, margin) => {
    const node = document.querySelector(sel);
    const rect = node.getBoundingClientRect();
    const x = Math.max(0, rect.left - margin), y = Math.max(0, rect.top - margin);
    return { x, y, width: Math.min(innerWidth, rect.right + margin) - x,
      height: Math.min(innerHeight, rect.bottom + margin) - y, scale: 2 };
  }, selector, padding);
}

async function screenshot(browser, file, clip) {
  const { data } = await browser.call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, clip });
  await writeFile(file, Buffer.from(data, 'base64'));
}

async function stable(browser, selector, expected, policy) {
  await waitFor(() => browser.evaluate((sel, name, motion) => {
    const node = document.querySelector(sel);
    const glyph = node?.querySelector(`[data-glyph="${name}"]:not([data-morph-frame])`);
    const svg = glyph?.matches('svg') ? glyph : glyph?.querySelector('svg');
    return node?.dataset.motion === motion && svg?.checkVisibility() &&
      Number(getComputedStyle(svg).strokeWidth.replace('px', '')) === 1.5;
  }, selector, expected, policy), `${selector} 的 ${expected} 静止帧`);
  if (policy === 'reduce') assert.equal(await browser.query(selector + ' [data-morph-frame]'), false);
}

async function recordFrames(browser, selector, trigger, directory) {
  const clip = await crop(browser, selector, 6);
  const first = await browser.evaluate(sel => document.querySelector(sel + ' svg:not([data-morph-frame])').innerHTML, selector);
  await screenshot(browser, path.join(directory, 'disclosure-0ms.png'), clip);
  await trigger();
  const started = performance.now();
  const shapes = [];
  for (const offset of [80, 160]) {
    await delay(Math.max(0, offset - (performance.now() - started)));
    const shape = await browser.evaluate(sel => {
      const svg = document.querySelector(sel + ' [data-morph-frame]');
      return svg?.checkVisibility() && svg.firstElementChild.getAttribute('d');
    }, selector);
    assert.ok(shape, '折叠变形在 ' + offset + 'ms 有可见帧');
    shapes.push(shape);
    await screenshot(browser, path.join(directory, `disclosure-${offset}ms.png`), clip);
  }
  assert.equal(new Set([first, ...shapes]).size, 3, '连拍包含三个不同形状');
}

export async function verifyIconState(browser, { state, drawer }, { directory, policy = 'reduce' } = {}) {
  const checked = [];
  async function pair(kind, { before, after = before, from, to, trigger, beforeCrop, afterCrop = beforeCrop }) {
    await stable(browser, before, from, policy);
    if (directory) {
      await delay(160);
      await screenshot(browser, path.join(directory, `${kind}-before.png`), await crop(browser, beforeCrop ?? before));
    }
    await browser.evaluate(kind => {
      const paths = new Set();
      const observe = new MutationObserver(records => {
        for (const { target } of records) {
          if (target.closest(`[data-morph="${kind}"] [data-morph-frame]`)) paths.add(target.getAttribute('d'));
        }
      });
      observe.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['d'] });
      window.miyooMorphSamples = () => {
        observe.disconnect();
        return paths.size;
      };
    }, kind);
    if (kind === 'disclosure' && directory && policy === 'animate') {
      await recordFrames(browser, before, trigger, directory);
    } else {
      await trigger();
    }
    await stable(browser, after, to, policy);
    if (directory) {
      await delay(160);
      await screenshot(browser, path.join(directory, `${kind}-after.png`), await crop(browser, afterCrop ?? after));
    }
    const frames = await browser.evaluate(() => window.miyooMorphSamples());
    if (policy === 'reduce') assert.equal(frames, 0, kind + ' 减少动态效果时没有中间帧');
    else assert.ok(frames > 1, kind + ' 有多帧实际形变，实测帧数 ' + frames);
    checked.push(kind);
  }
  if (state === 'S1') {
    await pair('theme', {
      before: mark(action('主题：跟随系统'), 'theme'), after: mark(action('主题：浅色'), 'theme'),
      from: 'Monitor', to: 'Sun', trigger: () => browser.click(action('主题：跟随系统')),
      beforeCrop: action('主题：跟随系统'), afterCrop: action('主题：浅色'),
    });
    await pair('theme', {
      before: mark(action('主题：浅色'), 'theme'), after: mark(action('主题：深色'), 'theme'),
      from: 'Sun', to: 'Moon', trigger: () => browser.click(action('主题：浅色')),
      beforeCrop: action('主题：浅色'), afterCrop: action('主题：深色'),
    });
  } else if (state === 'S2' && drawer) {
    const close = action('关闭场景菜单'), open = action('切换场景');
    await browser.click(close);
    await waitFor(async () => !await browser.query('.workspace-drawer[open]'), '场景抽屉关闭');
    await pair('drawer', {
      before: mark(open, 'drawer'), from: 'Menu', to: 'X', trigger: () => browser.click(open),
      beforeCrop: open, afterCrop: close,
    });
  } else if (state === 'S2') {
    const group = '.scene-nav-group[aria-label="用户使用场景"] .ui-section-header';
    await pair('disclosure', { before: mark(group, 'disclosure'), from: 'ChevronDown', to: 'ChevronRight',
      trigger: () => browser.click(group), beforeCrop: group });
    const open = await guidesMenu(browser);
    await open();
    await menuItem(browser, '添加竖向辅助线');
    await waitFor(async () => !await browser.query(liveMenu), '辅助线菜单关闭');
    await open();
    const eye = mark(liveMenu, 'visibility');
    await pair('visibility', {
      before: eye, from: 'EyeOff', to: 'Eye',
      trigger: async () => {
        await menuItem(browser, '隐藏辅助线');
        await waitFor(async () => !await browser.query(liveMenu), '显隐后菜单关闭');
        await open();
      },
      beforeCrop: eye, afterCrop: eye,
    });
    await browser.key('Escape');
  } else if (state === 'S4a') {
    const pin = action('固定到右侧'), unpin = action('取消固定');
    await pair('pin', {
      before: mark(pin, 'pin'), after: mark(unpin, 'pin'), from: 'Pin', to: 'PinOff',
      trigger: () => browser.click(pin), beforeCrop: pin, afterCrop: unpin,
    });
  } else if (state === 'S5a' && !drawer) {
    const button = '[data-testid="change-sheet-trigger"]';
    const sheet = mark(button, 'sheet');
    await pair('sheet', {
      before: sheet, from: 'ChevronDown', to: 'ChevronRight', trigger: () => browser.click(button),
      beforeCrop: button,
    });
    await browser.click(button);
    await stable(browser, sheet, 'ChevronDown', policy);
  }
  return checked;
}

async function run(directory) {
  const output = directory ?? await mkdtemp(path.join(tmpdir(), 'miyoo-icon-motion-'));
  try {
    await mkdir(output, { recursive: true });
    const checked = new Set();
    for (const theme of directory ? ['light', 'dark'] : ['light']) {
      await runDesignStates(output, async (browser, context) => {
        const { state, drawer } = context;
        if (directory && !drawer && state !== 'S5a') {
          await browser.shot(path.join(output, `${state}-${theme}-1440x900.png`));
        }
        if (state === 'S2' && !drawer) {
          const files = iconNetwork(browser);
          if (directory && theme === 'light') {
            await screenshot(browser, path.join(output, 'scene-configured-and-default.png'),
              await crop(browser, '.workspace-scene-directory', 0));
            console.log('实测 S2 CDP 网络资源', JSON.stringify(files));
          }
        }
        if (theme === 'dark') return;
        const kinds = await verifyIconState(browser, context);
        for (const kind of kinds) checked.add(kind);
      }, directory && theme === 'dark' ? iconStates.slice(0, 3) : iconStates,
      { sizes: [[1440, 900]], drawers: theme === 'light', theme });
    }
    assert.deepEqual([...checked].sort(), [...morphKinds].sort());
    console.log('实测 六处状态控件在 prefers-reduced-motion: reduce 下直接切换');
    if (directory) {
      await runDesignStates(output, async (browser, context) => {
        await browser.call('Emulation.setEmulatedMedia', { features: [
          { name: 'prefers-reduced-motion', value: 'no-preference' }, { name: 'prefers-color-scheme', value: 'light' },
        ] });
        await verifyIconState(browser, context, { directory, policy: 'animate' });
      }, iconStates, { sizes: [[1440, 900]], drawers: true, theme: 'light' });
    }
  } finally {
    if (!directory) await rm(output, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  assert.ok(!process.argv[2] || process.argv[2] === '--shots', '参数仅支持 --shots');
  const directory = process.argv[2] && fileURLToPath(new URL('../../../.artifacts/shots/p7-shots/', import.meta.url));
  await run(directory);
}
