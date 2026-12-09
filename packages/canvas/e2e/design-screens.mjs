import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runDesignStates } from './design-states.mjs';

const directory = await mkdtemp(path.join(tmpdir(), 'miyoo-design-screens-'));
console.log('截图目录 ' + directory);
await runDesignStates(directory, async (browser, { state, width, height }) => {
  const filename = path.join(directory, `${state}-${width}x${height}.png`);
  await browser.shot(filename);
  console.log(filename);
});
