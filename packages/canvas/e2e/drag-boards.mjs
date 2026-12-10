import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runDesignStates } from '../audit/design-states.mjs';

const args = process.argv.slice(2);
assert.ok(args.length === 0 || args.length === 1 && args[0] === '--shots');
const output = fileURLToPath(new URL('../../../.artifacts/shots/p16-shots/', import.meta.url));
const captureDrag = args.length ? (browser, name) => browser.shot(output + name + '.png') : undefined;
if (captureDrag) await mkdir(output, { recursive: true });
await runDesignStates(output, () => {}, ['S15'], {
  sizes: [[1440, 900]], cameraZoom: 0.5, dragChecks: true, captureDrag,
});
console.log('画板拖动、刷新、撤销重做、回弹、触摸和写入冲突通过');
