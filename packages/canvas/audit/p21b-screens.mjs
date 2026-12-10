import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDesignStates } from './design-states.mjs';

const phase = process.argv[2];
if (!['before', 'after'].includes(phase)) throw new Error('参数为 before 或 after');
const output = fileURLToPath(new URL('../../../.artifacts/shots/p21b-shots/', import.meta.url));
const targets = ['S4a', 'S8', 'S13', 'S14', 'S16', 'S17'];
await mkdir(output, { recursive: true });
for (const theme of ['light', 'dark']) {
  await runDesignStates(output, async (browser, { state, variant }) => {
    const name = [state, variant, theme].filter(Boolean).join('-');
    await browser.shot(path.join(output, phase + '-' + name + '.png'));
  }, targets, { theme, sizes: [[1440, 900]] });
}
console.log(`${phase} 截图完成`);
