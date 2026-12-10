import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitFor } from './cdp.mjs';
import { runDesignStates } from './design-states.mjs';

const args = process.argv.slice(2);
const sceneNavigation = args[0] === '--p6e';
assert.ok(args.length === 0 || (sceneNavigation && args.length === 1), '参数为 --p6e 或留空');
const directory = sceneNavigation
  ? fileURLToPath(new URL('../../../docs/results/p6e-shots/', import.meta.url))
  : await mkdtemp(path.join(tmpdir(), 'miyoo-design-screens-'));
await mkdir(directory, { recursive: true });
console.log('截图目录 ' + directory);
await runDesignStates(directory, async (browser, { state, width, height }) => {
  if (sceneNavigation && state === 'S9') {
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
  const filename = path.join(directory, `${state}-${width}x${height}.png`);
  await browser.shot(filename);
  console.log(filename);
}, sceneNavigation ? ['S2', 'S9'] : undefined);
