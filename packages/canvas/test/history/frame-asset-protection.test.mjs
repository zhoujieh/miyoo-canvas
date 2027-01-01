// @ts-check
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectSceneAssetRefs, createPropertyHistoryCommand } from '../../src/history/canvas-commands.mjs';

test('[P1-1] 撤销栈命令收集被删 Frame 画板的 frames/*.html 与 assets/figma/* 保护引用', () => {
  const refs = [...collectSceneAssetRefs([
    { id: 'b1', source: { kind: 'frame', frameId: 'frame-abc', path: 'frames/frame-abc.html' } },
    { id: 'b2', source: { kind: 'frame', frameId: 'frame-onlyid' } },
    { id: 'b3', source: { kind: 'image', src: 'assets/figma/hero-icon.png' } },
    { id: 'b4', source: { kind: 'frame', htmlPath: 'frames/frame-custom.html', url: 'assets/figma/bg.webp' } },
  ])].sort();
  assert.deepEqual(refs, [
    'assets/figma/bg.webp',
    'assets/figma/hero-icon.png',
    'frames/frame-abc.html',
    'frames/frame-custom.html',
    'frames/frame-onlyid.html',
  ]);

  const cmd = createPropertyHistoryCommand({
    entry: {
      kind: 'deleteScenes',
      scenes: [{ item: { id: 'b1', source: { kind: 'frame', frameId: 'frame-undo1', path: 'frames/frame-undo1.html' } } }],
      elements: [{ item: { id: 'el1', kind: 'image', src: 'assets/pasted-1.png' } }],
    },
    sceneScopeId: 'flow-1',
    patchDocument: async () => ({ ok: true }),
  });
  assert.ok(cmd.assetSrcs.includes('frames/frame-undo1.html'));
  assert.ok(cmd.assetSrcs.includes('assets/pasted-1.png'));
});
