// @ts-check
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectSceneAssetRefs, createAgentOpCommand, createPropertyHistoryCommand } from '../../src/history/canvas-commands.mjs';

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

test('[P0] createAgentOpCommand 收集被删 Frame 与贴图 assetSrcs 并支持纯 Frame HTML 撤销/重做', async () => {
  const deletedCmd = createAgentOpCommand({
    op: {
      opId: 11,
      rev: 5,
      opType: 'remove',
      label: 'AI 删除画板与贴图',
      command: {
        undoDelta: {
          version: 1,
          collections: {
            scenes: [{
              id: 'b-del',
              before: { index: 0, item: { id: 'b-del', source: { kind: 'frame', frameId: 'frame-ai-del', path: 'frames/frame-ai-del.html' } } },
              after: null,
            }],
            elements: [{
              id: 'el-del',
              before: { index: 0, item: { id: 'el-del', kind: 'image', src: 'assets/ai-img-1.png' } },
              after: null,
            }],
          },
        },
      },
    },
    patchDocument: async () => ({ ok: true }),
  });
  assert.ok(deletedCmd);
  assert.ok(deletedCmd.assetSrcs.includes('frames/frame-ai-del.html'));
  assert.ok(deletedCmd.assetSrcs.includes('assets/ai-img-1.png'));

  // 纯 Frame HTML 变更命令撤销与重做
  const restored = [];
  const frameOnlyCmd = createAgentOpCommand({
    op: {
      opId: 12,
      rev: 6,
      opType: 'upsert_board',
      label: 'AI 更新 Frame HTML',
      command: {
        undoDelta: {
          version: 1,
          frames: [{ frameId: 'frame-ai-edit', path: 'frames/frame-ai-edit.html', beforeHtml: '<p>before</p>', afterHtml: '<p>after</p>' }],
        },
      },
    },
    patchDocument: async () => ({ ok: true }),
    restoreFrame: async (frameId, html) => {
      restored.push({ frameId, html });
      return { ok: true };
    },
  });
  assert.ok(frameOnlyCmd);
  assert.ok(frameOnlyCmd.assetSrcs.includes('frames/frame-ai-edit.html'));
  const undoRes = await frameOnlyCmd.undo({ snapshot: { data: { canvas: {} } } });
  const redoRes = await frameOnlyCmd.redo({ snapshot: { data: { canvas: {} } } });
  assert.equal(undoRes.ok, true);
  assert.equal(redoRes.ok, true);
  assert.deepEqual(restored, [
    { frameId: 'frame-ai-edit', html: '<p>before</p>' },
    { frameId: 'frame-ai-edit', html: '<p>after</p>' },
  ]);
});
