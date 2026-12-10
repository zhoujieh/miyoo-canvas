import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runDesignStates } from './design-states.mjs';

const directory = await mkdtemp(path.join(tmpdir(), 'miyoo-design-screens-'));
const panels = process.argv.includes('--p6b');
const output = panels ? new URL('../../../docs/results/p6b-shots/', import.meta.url).pathname : directory;
await mkdir(output, { recursive: true });
console.log('截图目录 ' + output);
async function shot(browser, { state, width, height, variant }) {
  const filename = path.join(output, `${state}${variant ? '-' + variant : ''}-${width}x${height}.png`);
  await browser.shot(filename);
  console.log(filename);
}
await runDesignStates(output, shot, panels ? ['S10', 'S11'] : undefined, panels ? shot : undefined);
