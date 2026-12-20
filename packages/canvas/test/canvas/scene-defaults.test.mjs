import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createSceneModel, resolveBoardDefaults, resolveBoardSceneGroup, resolveBoardSize } from '@miyoo/schema/layout';
import { executePropertyCommit, executePropertyRestore, planPropertyRestore } from '../../src/canvas/property-history.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

test('[业务] #156-1 优先级遵循 单板配置 > 当前场景默认 > 画布全局默认，跨场景互不影响', () => {
  const canvas = {
    schema: 'miyoo/0',
    defaults: { device: 'iphone-14', orientation: 'portrait', theme: 'light' },
    groups: [
      { id: 'scene-a', title: '场景 A', kind: 'flow', defaults: { device: 'tablet', orientation: 'landscape', theme: 'dark' } },
      { id: 'sec-a', title: '分区 A', kind: 'section', nav: false, parent: 'scene-a' },
      { id: 'scene-b', title: '场景 B', kind: 'flow' },
    ],
    scenes: [
      { id: 'b-follow-scene', title: '跟随场景默认', parent: 'scene-a', source: { kind: 'url', service: 'web', path: '/a1' } },
      { id: 'b-in-section', title: '分区内跟随场景默认', parent: 'sec-a', source: { kind: 'url', service: 'web', path: '/a2' } },
      { id: 'b-override', title: '单板覆盖', parent: 'scene-a', device: { w: 420, h: 800 }, theme: 'light', source: { kind: 'url', service: 'web', path: '/a3' } },
      { id: 'b-other-scene', title: '其他场景跟随全局', parent: 'scene-b', source: { kind: 'url', service: 'web', path: '/b1' } },
    ],
  };

  const model = createSceneModel(canvas, { schema: 'miyoo/0', nodes: {} }, {});
  const followScene = model.boards.get('b-follow-scene');
  const inSection = model.boards.get('b-in-section');
  const overrideBoard = model.boards.get('b-override');
  const otherScene = model.boards.get('b-other-scene');

  // 场景 A 内未设单板设备的画板（含 Section 内子板）继承场景默认（tablet 横屏 + dark）
  assert.equal(followScene.device.presetId, 'tablet');
  assert.equal(followScene.device.orientation, 'landscape');
  assert.equal(followScene.theme, 'dark');
  assert.equal(inSection.device.presetId, 'tablet');
  assert.equal(inSection.device.orientation, 'landscape');
  assert.equal(inSection.theme, 'dark');

  // 单板显式配置优先于场景默认
  assert.equal(overrideBoard.w, 420);
  assert.equal(overrideBoard.h, 800);
  assert.equal(overrideBoard.theme, 'light');

  // 场景 B 无场景默认，回退画布全局默认
  assert.equal(otherScene.device.presetId, 'iphone-14');
  assert.equal(otherScene.device.orientation, 'portrait');
  assert.equal(otherScene.theme, 'light');

  // resolveBoardSceneGroup / resolveBoardDefaults / resolveBoardSize 口径一致
  assert.equal(resolveBoardSceneGroup(canvas.scenes[1], canvas)?.id, 'scene-a');
  assert.equal(resolveBoardDefaults(canvas.scenes[0], canvas)?.device, 'tablet');
  assert.deepEqual(resolveBoardSize(canvas.scenes[0], canvas, {}), { w: followScene.w, h: followScene.h });
  assert.deepEqual(resolveBoardSize(canvas.scenes[3], canvas, {}), { w: otherScene.w, h: otherScene.h });
});

test('[撤销] #156-1 仅当前场景默认支持原子提交与一步撤销/重做，不改动全局 canvas.defaults', async () => {
  const state = {
    canvas: {
      schema: 'miyoo/0',
      defaults: { device: 'iphone-14' },
      groups: [
        { id: 'scene-a', title: '场景 A', kind: 'flow' },
        { id: 'scene-b', title: '场景 B', kind: 'flow' },
      ],
      scenes: [
        { id: 'a1', title: 'A1', parent: 'scene-a', device: 'ipad-air', source: { kind: 'url', service: 'web', path: '/a1' } },
        { id: 'a2', title: 'A2', parent: 'scene-a', source: { kind: 'url', service: 'web', path: '/a2' } },
        { id: 'b1', title: 'B1', parent: 'scene-b', source: { kind: 'url', service: 'web', path: '/b1' } },
      ],
    },
    layout: { schema: 'miyoo/0', nodes: {} },
    devices: {},
    etags: { canvas: 'e1', layout: 'l1' },
  };

  const patchDocument = async (doc, body) => {
    if (doc === 'canvas') {
      const next = structuredClone(state.canvas);
      if (body.defaults) {
        const holder = body.defaultsGroup
          ? next.groups.find(g => g.id === body.defaultsGroup)
          : next;
        holder.defaults = { ...(holder.defaults ?? {}) };
        for (const [k, v] of Object.entries(body.defaults)) {
          if (v === null) delete holder.defaults[k];
          else holder.defaults[k] = v;
        }
        if (!Object.keys(holder.defaults).length) delete holder.defaults;
      }
      if (body.scene && body.changes) {
        const target = next.scenes.find(s => s.id === body.scene);
        for (const [k, v] of Object.entries(body.changes)) {
          if (v === null) delete target[k];
          else target[k] = v;
        }
      }
      state.canvas = next;
      state.etags.canvas = 'e' + Math.random().toString(36).slice(2, 6);
      return { ok: true, data: next };
    }
    if (doc === 'layout') {
      const next = structuredClone(state.layout);
      for (const [k, v] of Object.entries(body.nodes ?? {})) {
        if (v === null) delete next.nodes[k];
        else next.nodes[k] = { ...(next.nodes[k] ?? {}), ...v };
      }
      state.layout = next;
      return { ok: true, data: next };
    }
    return { ok: false };
  };

  const commit = await executePropertyCommit({
    data: state,
    patchDocument,
    target: { scene: 'a1' },
    changes: { device: null },
    defaultsPatch: { device: 'ipad-air', orientation: null },
    defaultsGroup: 'scene-a',
    order: 1,
  });

  assert.equal(commit.ok, true);
  assert.equal(commit.entry?.defaultsGroup, 'scene-a');
  assert.deepEqual(state.canvas.defaults, { device: 'iphone-14' });
  assert.deepEqual(state.canvas.groups[0].defaults, { device: 'ipad-air' });
  assert.equal(state.canvas.groups[1].defaults, undefined);
  assert.equal(state.canvas.scenes[0].device, undefined);

  // 撤销
  assert.equal(planPropertyRestore(commit.entry, state, false).ok, true);
  const undo = await executePropertyRestore({ entry: commit.entry, data: state, patchDocument, redo: false });
  assert.equal(undo.ok, true);
  assert.equal(state.canvas.groups[0].defaults, undefined);
  assert.equal(state.canvas.scenes[0].device, 'ipad-air');
  assert.deepEqual(state.canvas.defaults, { device: 'iphone-14' });

  // 重做
  const redo = await executePropertyRestore({ entry: commit.entry, data: state, patchDocument, redo: true });
  assert.equal(redo.ok, true);
  assert.deepEqual(state.canvas.groups[0].defaults, { device: 'ipad-air' });
  assert.equal(state.canvas.scenes[0].device, undefined);
});

test('[业务] #156 仅保留当前场景默认单开关：跟随场景默认时已开启并禁用，偏离后可点击设为当前场景默认，无场景分组隐藏', async () => {
  const { BoardProperties } = await loadBundledModule('src/board/board-properties.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const history = { pending: false, save: async () => ({ ok: true }), saveDefaults: async () => ({ ok: true }), report: () => {} };
  const makeBoards = entries => new Map(entries.map(([id, w, h, orientation = 'portrait']) => [
    id,
    { id, w, h, device: { orientation, defaultOrientation: 'portrait', isPc: false, orientationLocked: false } },
  ]));
  const baseCanvas = {
    schema: 'miyoo/0',
    defaults: { device: 'phone' },
    groups: [{ id: 'scene-a', title: '场景 A', kind: 'flow', defaults: { device: 'tablet' } }],
    scenes: [
      { id: 'follow', title: '跟随场景默认', parent: 'scene-a', source: { kind: 'placeholder' } },
      { id: 'same-as-scene', title: '同场景默认', parent: 'scene-a', device: 'tablet', source: { kind: 'placeholder' } },
      { id: 'override', title: '偏离场景默认', parent: 'scene-a', device: 'iphone-se', source: { kind: 'placeholder' } },
      { id: 'ungrouped', title: '无分组偏离', device: 'tablet', source: { kind: 'placeholder' } },
    ],
  };
  const boards = makeBoards([
    ['follow', 768, 1024],
    ['same-as-scene', 768, 1024],
    ['override', 375, 667],
    ['ungrouped', 768, 1024],
  ]);
  const render = id => renderToStaticMarkup(React.createElement(BoardProperties, {
    id,
    data: { canvas: baseCanvas, devices: {}, etags: { canvas: 'e1' } },
    boards,
    history,
  }));

  const sceneSwitchInput = html => {
    const start = html.indexOf('data-testid="board-global-scene-scope"');
    if (start < 0) return '';
    const inputStart = html.indexOf('<input', start);
    return inputStart < 0 ? '' : html.slice(inputStart, html.indexOf('>', inputStart) + 1);
  };

  const followHtml = render('follow');
  assert.doesNotMatch(followHtml, /data-testid="board-global-set-default"/);
  assert.match(followHtml, /data-testid="board-global-scene-scope"/);
  assert.match(sceneSwitchInput(followHtml), /\bchecked=/);
  assert.match(sceneSwitchInput(followHtml), /aria-disabled="true"/);
  assert.match(followHtml, /设为当前场景默认/);
  assert.match(followHtml, /data-testid="board-global-hide-device-notch"/);

  const sameAsSceneHtml = render('same-as-scene');
  assert.doesNotMatch(sameAsSceneHtml, /data-testid="board-global-set-default"/);
  assert.match(sceneSwitchInput(sameAsSceneHtml), /\bchecked=/);
  assert.match(sceneSwitchInput(sameAsSceneHtml), /aria-disabled="true"/);

  const overrideHtml = render('override');
  assert.doesNotMatch(overrideHtml, /data-testid="board-global-set-default"/);
  assert.match(overrideHtml, /data-testid="board-global-scene-scope"/);
  assert.doesNotMatch(sceneSwitchInput(overrideHtml), /\bchecked=/);
  assert.doesNotMatch(sceneSwitchInput(overrideHtml), /aria-disabled="true"/);
  assert.doesNotMatch(overrideHtml, /全局画布生效/);

  const ungroupedHtml = render('ungrouped');
  assert.doesNotMatch(ungroupedHtml, /data-testid="board-global-set-default"/);
  assert.doesNotMatch(ungroupedHtml, /data-testid="board-global-scene-scope"/);
});

