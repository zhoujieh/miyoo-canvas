import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import path from 'node:path';
import { buildAndStop, createNodeBundlePlugin, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { createCompanionStreamStore } from '../../src/agents/companion-stream-store.mjs';

const CANVAS_ROOT = path.resolve(import.meta.dirname, '../..');

function makeStoreWithTurns(threadKey, turns) {
  const store = createCompanionStreamStore({
    fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, turns: [] }) }),
    urlBuilder: p => p,
    headerBuilder: h => h,
  });
  if (turns.length) {
    store.upsertSceneTurns(threadKey, turns, { merge: false });
  }
  return store;
}

async function loadDockWithCapsuleSpy() {
  const captured = { props: null };
  globalThis.__MIYOO_TEST_CAPSULE_SPY__ = captured;
  const result = await buildAndStop({
    absWorkingDir: CANVAS_ROOT,
    entryPoints: ['src/agents/pane-companion-dock.jsx'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    loader: { '.jsx': 'jsx', '.css': 'empty', '.svg': 'dataurl' },
    plugins: [
      {
        name: 'spy-companion-capsule',
        setup(b) {
          b.onResolve({ filter: /^\.\/companion-capsule$/ }, () => ({ path: 'spy-capsule', namespace: 'spy-capsule' }));
          b.onLoad({ filter: /.*/, namespace: 'spy-capsule' }, () => ({
            contents: `
              export function CompanionCapsule(props) {
                globalThis.__MIYOO_TEST_CAPSULE_SPY__.props = props;
                return null;
              }
            `,
            loader: 'js',
          }));
        },
      },
      createNodeBundlePlugin({ shimReactDom: true }),
    ],
  });
  const code = result.outputFiles[0].text;
  const mod = await import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`);
  return { ...mod, captured };
}

test('PaneCompanionDock (#327): 无历史对话时不渲染卡片，底部胶囊不新增多余图标', async () => {
  const { PaneCompanionDock } = await loadBundledModule('src/agents/pane-companion-dock.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const threadKey = '@pane:component-library';
  const store = makeStoreWithTurns(threadKey, []);
  const html = renderToStaticMarkup(React.createElement(PaneCompanionDock, {
    threadKey,
    title: '组件库助手',
    canCollaborateAgent: true,
    isPublicReview: false,
    store,
  }));
  assert.doesNotMatch(html, /pane-companion-card-@pane:component-library/, '无历史对话时不应渲染卡片');
  assert.doesNotMatch(html, /pane-companion-toggle-@pane:component-library/, '无历史对话时不应渲染标题行');
  assert.equal((html.match(/<textarea\b/g) ?? []).length, 1, '底部胶囊保持唯一 textarea');
  assert.doesNotMatch(html, /session-expand|expand-session|展开会话/, '底部胶囊不得新增展开会话图标');
});

test('PaneCompanionDock (#327): 有历史对话时默认折叠仅留标题行，展开/折叠态 aria-expanded 与箭头状态正确', async () => {
  const { PaneCompanionDock, PaneDockExpandedCard, preloadCompanionSessionCard } = await loadBundledModule('src/agents/pane-companion-dock.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  await preloadCompanionSessionCard();
  const threadKey = '@pane:component-library';
  const store = makeStoreWithTurns(threadKey, [{
    turnId: 'turn_pane_hist_1',
    anchorIds: [threadKey],
    messages: [{ index: 0, id: null, role: 'user', kind: 'message', text: '帮我查一下 Button', ts: '2026-12-29T00:00:00.000Z' }],
    replyExcerpt: 'Button 用于触发主操作',
    status: 'replied',
    source: 'pane-direct',
    createdAt: '2026-12-29T00:00:00.000Z',
  }]);

  // 默认折叠态：渲染标题行，但不渲染消息体
  const collapsedDockHtml = renderToStaticMarkup(React.createElement(PaneCompanionDock, {
    threadKey,
    title: '组件库助手',
    canCollaborateAgent: true,
    isPublicReview: false,
    store,
  }));
  assert.match(collapsedDockHtml, /class="pane-dock-shell"/);
  assert.match(collapsedDockHtml, /data-testid="pane-companion-shell-@pane:component-library"/);
  assert.doesNotMatch(collapsedDockHtml, /pane-dock-capsule-wrap ui-glass/, '内层输入框容器不应再挂载独立 ui-glass 重阴影');
  assert.match(collapsedDockHtml, /pane-companion-card-@pane:component-library/);
  assert.match(collapsedDockHtml, /pane-companion-toggle-@pane:component-library/);
  assert.match(collapsedDockHtml, /aria-expanded="false"/);
  assert.match(collapsedDockHtml, /组件库助手/);
  assert.doesNotMatch(collapsedDockHtml, /pane-dock-card-body-motion/, '折叠态不应挂载消息体');

  // 展开态：挂载消息体并更新 aria-expanded 与箭头方向
  const expandedHtml = renderToStaticMarkup(React.createElement(PaneDockExpandedCard, {
    threadKey,
    title: '组件库助手',
    expanded: true,
    agents: [],
    activeSession: null,
    launchState: null,
    storage: null,
    canCollaborateAgent: true,
    store,
    onCollapse: () => {},
  }));
  assert.match(expandedHtml, /aria-expanded="true"/);
  assert.match(expandedHtml, /data-testid="pane-companion-collapse-@pane:component-library" data-expanded="true"/);
  assert.match(expandedHtml, /pane-dock-card-body-motion/);
  assert.match(expandedHtml, /Button 用于触发主操作/);

  // 再次折叠：回到标题行
  const reCollapsedHtml = renderToStaticMarkup(React.createElement(PaneDockExpandedCard, {
    threadKey,
    title: '组件库助手',
    expanded: false,
    agents: [],
    activeSession: null,
    launchState: null,
    storage: null,
    canCollaborateAgent: true,
    store,
    onCollapse: () => {},
  }));
  assert.match(reCollapsedHtml, /aria-expanded="false"/);
  assert.match(reCollapsedHtml, /data-testid="pane-companion-collapse-@pane:component-library" data-expanded="false"/);
  assert.doesNotMatch(reCollapsedHtml, /pane-dock-card-body-motion/);
});

test('PaneCompanionDock (#327): 聚焦输入框仅关闭浮层，不再强制弹开历史对话卡片', async () => {
  const { PaneCompanionDock, captured } = await loadDockWithCapsuleSpy();
  try {
    const threadKey = '@pane:component-library';
    const store = makeStoreWithTurns(threadKey, [{
      turnId: 'turn_pane_focus_1',
      anchorIds: [threadKey],
      messages: [{ index: 0, id: null, role: 'user', kind: 'message', text: '历史问题', ts: '2026-12-29T00:00:00.000Z' }],
      replyExcerpt: '历史回复',
      status: 'replied',
      source: 'pane-direct',
      createdAt: '2026-12-29T00:00:00.000Z',
    }]);
    const dispatched = [];
    const commandBus = { dispatch: cmd => dispatched.push(cmd) };
    renderToStaticMarkup(React.createElement(PaneCompanionDock, {
      threadKey,
      title: '组件库助手',
      canCollaborateAgent: true,
      isPublicReview: false,
      commandBus,
      store,
    }));
    assert.equal(typeof captured.props?.onInputFocusChange, 'function');
    const origError = console.error;
    const warnings = [];
    console.error = (...args) => warnings.push(args.join(' '));
    try {
      captured.props.onInputFocusChange(true);
    } finally {
      console.error = origError;
    }
    assert.ok(dispatched.length >= 1, '聚焦输入框仍应关闭画布浮层');
    assert.equal(
      warnings.some(msg => msg.includes('unmounted component') || msg.includes('state update')),
      false,
      '聚焦输入框不得触发展开态 dispatch 状态更新',
    );
  } finally {
    delete globalThis.__MIYOO_TEST_CAPSULE_SPY__;
  }
});

test('PaneCompanionDock (融合样式): 有/无历史态均由 pane-dock-shell 包裹，且输入区保持纯 pane-dock-capsule-wrap 承载全四角圆角', async () => {
  const { PaneCompanionDock } = await loadBundledModule('src/agents/pane-companion-dock.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const emptyKey = '@pane:requirement-board';
  const emptyStore = makeStoreWithTurns(emptyKey, []);
  const emptyHtml = renderToStaticMarkup(React.createElement(PaneCompanionDock, {
    threadKey: emptyKey,
    title: '需求助手',
    canCollaborateAgent: true,
    isPublicReview: false,
    store: emptyStore,
  }));
  assert.match(emptyHtml, /class="pane-dock-shell"/);
  assert.match(emptyHtml, /data-testid="pane-companion-shell-@pane:requirement-board"/);
  assert.match(emptyHtml, /class="pane-dock-capsule-wrap"/);
  assert.doesNotMatch(emptyHtml, /pane-dock-capsule-wrap ui-glass/);
  assert.doesNotMatch(emptyHtml, /border-(?:top|start)-(?:left|right|start|end)-radius\s*:\s*0/i);

  const histKey = '@pane:component-library';
  const histStore = makeStoreWithTurns(histKey, [{
    turnId: 'turn_round_corners_1',
    anchorIds: [histKey],
    messages: [{ index: 0, id: null, role: 'user', kind: 'message', text: '圆角检查', ts: '2026-12-29T00:00:00.000Z' }],
    replyExcerpt: '已保持四角全圆角',
    status: 'replied',
    source: 'pane-direct',
    createdAt: '2026-12-29T00:00:00.000Z',
  }]);
  const histHtml = renderToStaticMarkup(React.createElement(PaneCompanionDock, {
    threadKey: histKey,
    title: '组件库助手',
    canCollaborateAgent: true,
    isPublicReview: false,
    store: histStore,
  }));
  assert.match(histHtml, /class="pane-dock-shell"/);
  assert.match(histHtml, /class="pane-dock-card"/);
  assert.match(histHtml, /class="pane-dock-capsule-wrap"/);
  assert.doesNotMatch(histHtml, /pane-dock-capsule-wrap ui-glass/);
  assert.doesNotMatch(histHtml, /border-(?:top|start)-(?:left|right|start|end)-radius\s*:\s*0/i);
});

test('shouldAutoCollapsePaneDock: 仅在目标位于 Dock 与关联浮层之外时自动收起', async () => {
  const { shouldAutoCollapsePaneDock } = await loadBundledModule('src/agents/pane-companion-dock.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const dockEl = {
    contains: node => Boolean(node?.__insideDock),
  };

  assert.equal(shouldAutoCollapsePaneDock(null, dockEl), false);
  assert.equal(shouldAutoCollapsePaneDock(undefined, dockEl), false);

  // 在右侧面板正文内滚动/点击 → 自动收起
  assert.equal(
    shouldAutoCollapsePaneDock({ __insideDock: false, closest: () => null }, dockEl),
    true,
    '面板正文区域事件应触发自动收起',
  );

  // 在会话列表内部滚动、点击消息、或点击底部输入框 → 不收起
  assert.equal(
    shouldAutoCollapsePaneDock({ __insideDock: true, closest: () => null }, dockEl),
    false,
    'Dock 内部事件不应触发收起',
  );

  // 在斜杠菜单 / Agent 选择器 / 自定义浮层内操作 → 不收起
  for (const selector of ['.slash-command-menu', '.agent-picker-popover', '[data-agent-picker-popover]', '[data-pane-dock-overlay]']) {
    assert.equal(
      shouldAutoCollapsePaneDock(
        { __insideDock: false, closest: s => (s.includes(selector) ? {} : null) },
        dockEl,
      ),
      false,
      `${selector} 内事件不应触发收起`,
    );
  }

  // 文本节点无 closest 时回退 parentElement
  assert.equal(
    shouldAutoCollapsePaneDock(
      { __insideDock: false, parentElement: { closest: s => (s.includes('.slash-command-menu') ? {} : null) } },
      dockEl,
    ),
    false,
    '浮层内文本节点不应触发收起',
  );
  assert.equal(
    shouldAutoCollapsePaneDock(
      { __insideDock: false, parentElement: { closest: () => null } },
      dockEl,
    ),
    true,
    '正文内文本节点应触发收起',
  );
});

test('PaneCompanionDock: 卡片容器在折叠/展开态切换 data-expanded 且标题行作为直属子元素', async () => {
  const { PaneCompanionDock, PaneDockExpandedCard } = await loadBundledModule('src/agents/pane-companion-dock.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const threadKey = '@pane:component-library';
  const store = makeStoreWithTurns(threadKey, [{
    turnId: 'turn_divider_1',
    anchorIds: [threadKey],
    messages: [{ index: 0, id: null, role: 'user', kind: 'message', text: '分割线测试', ts: '2026-12-29T00:00:00.000Z' }],
    replyExcerpt: '已切换展开态',
    status: 'replied',
    source: 'pane-direct',
    createdAt: '2026-12-29T00:00:00.000Z',
  }]);

  const collapsedHtml = renderToStaticMarkup(React.createElement(PaneCompanionDock, {
    threadKey,
    title: '组件库助手',
    canCollaborateAgent: true,
    isPublicReview: false,
    store,
  }));
  assert.match(collapsedHtml, /<div class="pane-dock-card"[^>]*data-expanded="false"><button type="button" class="pane-dock-card-head"/, '折叠态卡片应为 data-expanded="false" 且标题行直属');
  assert.match(collapsedHtml, /class="pane-dock-capsule-wrap"/, '底部输入区保持纯 pane-dock-capsule-wrap');
  assert.match(collapsedHtml, /<\/div><div class="pane-dock-capsule-wrap">/, '有历史卡片后应紧邻输入区容器且无内联 margin/radius 覆盖');

  const expandedHtml = renderToStaticMarkup(React.createElement(PaneDockExpandedCard, {
    threadKey,
    title: '组件库助手',
    expanded: true,
    agents: [],
    activeSession: null,
    launchState: null,
    storage: null,
    canCollaborateAgent: true,
    store,
    onCollapse: () => {},
  }));
  assert.match(expandedHtml, /<div class="pane-dock-card"[^>]*data-expanded="true"><button type="button" class="pane-dock-card-head"/, '展开态卡片应为 data-expanded="true" 且标题行直属');
});
