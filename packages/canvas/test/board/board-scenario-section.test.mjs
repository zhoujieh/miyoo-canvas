import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

function makeData({ identities = [], mocks = [], sceneData = {}, kind = 'url' } = {}) {
  return {
    scope: 'demo',
    etags: { canvas: 'etag-1' },
    runtime: {
      identities,
      mocks,
      services: [{ id: 'app', proxy: true }],
    },
    canvas: {
      scenes: [{
        id: 'home',
        title: '首页',
        source: { kind, service: 'app', path: '/' },
        data: sceneData,
      }],
    },
  };
}

test('[业务] BoardScenarioFields：对齐基本分组双列网格与 ui-board-select，单项占满整行且无配置返回空', async () => {
  const { BoardScenarioFields, BoardScenarioSection, buildScenarioDataPatch } = await loadBundledModule(
    'src/board/board-scenario-section.jsx',
    { shimReactDom: true, jsx: 'automatic' },
  );

  // patch 构造回归：写入 mock 时顺手收口旧 data.mode
  assert.deepEqual(
    buildScenarioDataPatch({ mode: 'mock' }, { mock: 'empty' }),
    { mock: 'empty', mode: null },
  );

  // 未配置且未绑定 → 不渲染任何内容（含独立兜底容器）
  const emptyHtml = renderToStaticMarkup(React.createElement(BoardScenarioFields, {
    data: makeData(),
    id: 'home',
    history: { pending: false },
  }));
  assert.equal(emptyHtml, '');
  const emptySectionHtml = renderToStaticMarkup(React.createElement(BoardScenarioSection, {
    data: makeData(),
    id: 'home',
    history: { pending: false },
  }));
  assert.equal(emptySectionHtml, '');

  // 同时配置身份与模拟 → 双列网格、带 ui-board-select 与 caption 标签，不产生独立分组
  const bothHtml = renderToStaticMarkup(React.createElement(BoardScenarioFields, {
    data: makeData({
      identities: [{ id: 'vip', name: 'VIP', configured: true }],
      mocks: [{ id: 'empty', name: '空态' }],
    }),
    id: 'home',
    history: { pending: false },
  }));
  assert.match(bothHtml, /data-testid="board-scenario-fields"/);
  assert.match(bothHtml, /class="ui-board-dimensions ui-panel-grid-row"/);
  assert.equal((bothHtml.match(/class="ui-field ui-board-select"/g) ?? []).length, 2);
  assert.doesNotMatch(bothHtml, /ui-panel-grid-span-2/);
  assert.doesNotMatch(bothHtml, /data-testid="board-scenario-section"/);
  assert.match(bothHtml, />身份</);
  assert.match(bothHtml, />模拟</);

  // 仅配置单项 → 自动跨双列占满整行
  const singleHtml = renderToStaticMarkup(React.createElement(BoardScenarioFields, {
    data: makeData({ identities: [{ id: 'vip', name: 'VIP', configured: true }] }),
    id: 'home',
    history: { pending: false },
  }));
  assert.match(singleHtml, /ui-panel-grid-span-2/);
  assert.equal((singleHtml.match(/class="ui-field ui-board-select"/g) ?? []).length, 1);

  // 兜底容器复用 BoardScenarioFields 并使用同一份 ui-board-select 样式
  const fallbackSectionHtml = renderToStaticMarkup(React.createElement(BoardScenarioSection, {
    data: makeData({ mocks: [{ id: 'empty', name: '空态' }] }),
    id: 'home',
    history: { pending: false },
  }));
  assert.match(fallbackSectionHtml, /data-testid="board-scenario-section"/);
  assert.match(fallbackSectionHtml, /data-testid="board-scenario-fields"/);
  assert.match(fallbackSectionHtml, /class="ui-field ui-board-select"/);
});
