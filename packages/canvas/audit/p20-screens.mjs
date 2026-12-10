import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDesignStates, states } from './design-states.mjs';

const phase = process.argv[2];
if (!['before', 'after'].includes(phase)) throw new Error('参数为 before 或 after');
const output = fileURLToPath(new URL('../../../.artifacts/shots/p20-shots/', import.meta.url));
const photographed = ['S1', 'S4a', 'S6', 'S13', 'S14', 'S16', 'S17'];
await mkdir(output, { recursive: true });
const entries = new Map();
for (const theme of ['light', 'dark']) {
  await runDesignStates(output, async (browser, { state, variant }) => {
    const name = [state, variant, theme].filter(Boolean).join('-');
    if (photographed.includes(state) || (phase === 'after' && state === 'S15' && variant === 'dragging')) {
      await browser.shot(path.join(output, phase + '-' + name + '.png'));
    }
    const borders = await browser.evaluate(() => {
      const records = [];
      for (const node of document.querySelectorAll('body *')) {
        if (node.closest('[inert], [hidden], [data-board-surface], iframe') ||
          !node.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
        const { width, height, left, right, top, bottom } = node.getBoundingClientRect();
        if (!width || !height || right <= 0 || bottom <= 0 || left >= innerWidth || top >= innerHeight) continue;
        const selector = node.localName + [...node.classList].map(name => '.' + CSS.escape(name)).join('');
        const style = getComputedStyle(node);
        for (const side of ['top', 'right', 'bottom', 'left']) {
          const width = style.getPropertyValue('border-' + side + '-width');
          if (parseFloat(width) > 0) records.push([selector, side, width, style.getPropertyValue('border-' + side + '-color')]);
        }
      }
      return records;
    });
    for (const border of borders) {
      const key = JSON.stringify(border);
      if (!entries.has(key)) entries.set(key, new Map());
      const occurrences = entries.get(key);
      occurrences.set(name, (occurrences.get(name) || 0) + 1);
    }
  }, phase === 'before' ? states : [...photographed, 'S15'], { theme, sizes: [[1440, 900]] });
}
const table = ['# P20 边框核查', '', '**实测**。Chromium 在 1440×900 的浅深夹具中读取外壳可见 DOM 元素四边计算样式。括号为同状态命中数。', '',
  '| 选择器 | 边 | 宽度 | 颜色 | 状态 |', '| --- | --- | --- | --- | --- |',
  ...[...entries].sort(([a], [b]) => a.localeCompare(b)).map(([key, occurrences]) => {
    const [selector, side, width, color] = JSON.parse(key);
    return `| \`${selector}\` | ${side} | ${width} | ${color} | ${[...occurrences].map(([name, count]) => name + ' (' + count + ')').join('、')} |`;
  })];
const report = path.join(output, '..', 'P20核查.md');
if (phase === 'before') await writeFile(report, table.join('\n') + '\n');
else {
  const before = (await readFile(report, 'utf8')).split('\n## 修订后\n')[0].trimEnd();
  await writeFile(report, before + '\n\n## 修订后\n\n**实测**。同样的量测应用于配对截图状态与 S15。\n\n' + table.slice(3).join('\n') + '\n');
}
console.log(`${phase} ${entries.size} 种边框记录`);
