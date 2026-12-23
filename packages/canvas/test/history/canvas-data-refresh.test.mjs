import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildAndStop, canvasRoot, createNodeBundlePlugin } from '../helpers/esbuild-test-helper.mjs';
import { createHistoryEngine } from '../../src/history/history-engine.mjs';

let canvasDataMod;
let boardPropsMod;

test.before(async () => {
  const buildModule = async relPath => {
    const out = await buildAndStop({
      entryPoints: [path.join(canvasRoot, relPath)],
      bundle: true,
      format: 'esm',
      write: false,
      jsx: 'automatic',
      plugins: [createNodeBundlePlugin({ shimReactDom: true })],
    });
    const code = out.outputFiles[0].text;
    return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
  };
  canvasDataMod = await buildModule('src/canvas/canvas-data.jsx');
  boardPropsMod = await buildModule('src/board/board-properties.jsx');
});

test('[持久化] canvas-data：sendPatch 后 etags 一致但 staleView 为 true → flushRefresh 必须替换更新 data.view', () => {
  const { shouldAcceptCanvasRefresh } = canvasDataMod;
  const sharedEtags = { canvas: 'e-c2', layout: 'e-l2', annotations: 'e-a1', profile: 'e-p1', mocks: 'e-m1' };
  const currentAfterPatch = {
    scope: 'proj-1',
    etags: sharedEtags,
    canvas: { groups: [{ id: 'sec-new', kind: 'section' }] },
    view: { groups: [] }, // PATCH 响应未更新 view
    runtime: { viewerScope: 'local' },
  };
  const incomingFull = {
    scope: 'proj-1',
    etags: { ...sharedEtags },
    canvas: { groups: [{ id: 'sec-new', kind: 'section' }] },
    view: { groups: [{ id: 'sec-new', kind: 'section' }] },
    runtime: { viewerScope: 'local' },
  };

  assert.equal(shouldAcceptCanvasRefresh(currentAfterPatch, incomingFull, { staleView: false }), false);
  assert.equal(shouldAcceptCanvasRefresh(currentAfterPatch, incomingFull, { staleView: true }), true);
});

test('[撤销] usePropertyHistory：接入 historyEngine 后 canUndo/canRedo 实时反映统一撤销栈状态', () => {
  const { usePropertyHistory } = boardPropsMod;
  const engine = createHistoryEngine();
  const data = { canvas: { groups: [], scenes: [], elements: [] }, layout: { nodes: {} }, etags: { canvas: 'c1', layout: 'l1' } };
  const patchDocument = async () => ({ ok: true });

  const readState = () => {
    let captured;
    function Probe() {
      captured = usePropertyHistory(data, patchDocument, { historyEngine: engine });
      return null;
    }
    renderToStaticMarkup(React.createElement(Probe));
    return { canUndo: captured.canUndo, canRedo: captured.canRedo, pending: captured.pending };
  };

  assert.deepEqual(readState(), { canUndo: false, canRedo: false, pending: false });

  engine.push({ id: 'add-sec', undo: async () => ({ ok: true }), redo: async () => ({ ok: true }) });
  assert.deepEqual(readState(), { canUndo: true, canRedo: false, pending: false });
});
