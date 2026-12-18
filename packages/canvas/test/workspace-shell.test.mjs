import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from './esbuild-test-helper.mjs';
import { canvasTabId, closeWorkspaceTab, createSlotRegistry, createTabRegistry, slotNames, webpageUrl } from '../src/workspace/workspace-registry.mjs';
import { createSceneModel, overviewId } from '../src/workspace/scene-model.mjs';
import { visibleViewport } from '../src/workspace/viewport-insets.mjs';

test('标签页注册、不可关闭的画布和关闭后的相邻标签', () => {
  const registry = createTabRegistry();
  registry.register({ kind: canvasTabId, label: '画布' });
  registry.register({ kind: 'markdown', label: '需求文档' });
  registry.register({ kind: 'webpage', label: '网页' });
  assert.deepEqual(registry.addable().map(type => type.kind), ['markdown', 'webpage']);
  assert.throws(() => registry.register({ kind: 'markdown', label: '重复' }), /重复/);
  assert.equal(registry.create('unknown', 'x'), null);
  assert.equal(registry.create(canvasTabId, 'x'), null);
  const canvas = { id: canvasTabId };
  const markdown = registry.create('markdown', 'document');
  const webpage = registry.create('webpage', 'website');
  const state = { tabs: [canvas, markdown, webpage], active: webpage.id };
  assert.deepEqual(markdown, { id: 'document', kind: 'markdown', title: '需求文档' });
  assert.equal(closeWorkspaceTab(state, canvasTabId), state);
  assert.deepEqual(closeWorkspaceTab(state, webpage.id), { tabs: [canvas, markdown], active: markdown.id });
  assert.deepEqual(closeWorkspaceTab(state, markdown.id), { tabs: [canvas, webpage], active: webpage.id });
});

test('插槽默认空白，同名扩展只在同一插槽内冲突', () => {
  const empty = createSlotRegistry();
  for (const slot of slotNames) assert.deepEqual(empty.entries(slot), []);
  const extension = { slot: 'status-agents', id: 'agents', render: () => '代理' };
  const registry = createSlotRegistry([extension, { ...extension, slot: 'right-dock' }]);
  assert.deepEqual(registry.entries('status-agents'), [['agents', extension.render]]);
  assert.equal(registry.has('right-dock'), true);
  assert.equal(registry.has('left-entry'), false);
  assert.throws(() => createSlotRegistry([extension, extension]), /重复/);
  assert.throws(() => createSlotRegistry([{ ...extension, slot: 'unknown' }]), /无效/);
});

test('网页入口仅接受显式的 HTTP(S) 地址，并拒绝 URL 中的凭据', () => {
  assert.equal(webpageUrl(' https://example.com '), 'https://example.com/');
  assert.equal(webpageUrl('http://localhost:8080/'), 'http://localhost:8080/');
  for (const input of ['example.com', 'https://', 'https://u:p@example.com/', '//example.com', 'javascript:alert(1)']) {
    assert.equal(webpageUrl(input), null, input);
  }
});

test('视口结合四边多个浮层，忽略零面积和视口外元素，且顺序无关', () => {
  const rect = (left, top, right, bottom) => ({ left, top, right, bottom });
  const plane = rect(0, 0, 1200, 800);
  const screen = rect(0, 5, 1150, 780);
  const obstacles = [
    { edge: 'left', rect: rect(12, 60, 270, 730) },
    { edge: 'top', rect: rect(490, 10, 690, 56) },
    { edge: 'right', rect: rect(1070, 200, 1120, 500) },
    { edge: 'right', rect: rect(810, 66, 1058, 720) },
    { edge: 'right', rect: rect(700, 80, 700, 700) },
    { edge: 'bottom', rect: rect(900, 750, 1130, 785) },
    { edge: 'bottom', rect: rect(0, 805, 1150, 825) },
  ];
  const expected = rect(270, 56, 810, 750);
  assert.deepEqual(visibleViewport(plane, obstacles, screen), expected);
  assert.deepEqual(visibleViewport(plane, obstacles.reverse(), screen), expected);
  assert.deepEqual(visibleViewport(plane, [], screen), screen);
});

test('场景导航模型移除全部场景与硬编码三分类，纯画布 Section 不污染左侧场景菜单', () => {
  const empty = createSceneModel({ groups: [], pages: [], scenes: [] }, {}, {});
  assert.equal(empty.navigation.some(group => group.id === overviewId), false);
  assert.deepEqual(empty.navigation, []);

  // 单类或未显式分类时直接一级平铺，不强行包裹「场景分组」折叠头
  const single = createSceneModel({
    groups: [
      { id: 'checkout', kind: 'flow', title: '结账流程' },
      { id: 'canvas-sec', kind: 'section', title: '画布分组 1' },
    ],
    pages: [],
    scenes: [{ id: 'cart', parent: 'checkout', title: '购物车', device: 'iphone' }],
  }, {}, { iphone: { w: 390, h: 844 } });
  assert.equal(single.navigation.some(group => group.id === overviewId), false);
  assert.equal(single.navigation.length, 1);
  assert.equal(single.navigation[0].flat, true);
  assert.equal(single.navigation[0].title, null);
  assert.deepEqual(single.navigation.flatMap(group => group.items), [
    { id: 'checkout', title: '结账流程', group: 'flow', navIcon: undefined },
  ]);
  // 纯画布 Section 仍作为画布容器存在，但不进入左侧导航
  assert.equal(single.sections.has('canvas-sec'), true);

  // 存在多个显式分类时才按分类折叠展示（兼容旧项目 flow/state 与自定义 category）
  const multi = createSceneModel({
    groups: [
      { id: 'checkout', kind: 'flow', title: '结账流程' },
      { id: 'errors', kind: 'state', title: '异常状态' },
      { id: 'misc', kind: 'free', title: '自由分组' },
      { id: 'canvas-sec', kind: 'section', title: '画布容器' },
    ],
    pages: [],
    scenes: [],
  }, {}, {});
  assert.deepEqual(multi.navigation.map(g => ({ id: g.id, title: g.title, flat: g.flat, ids: g.items.map(i => i.id) })), [
    { id: 'flow', title: '用户使用场景', flat: false, ids: ['checkout'] },
    { id: 'state', title: '交互状态展示', flat: false, ids: ['errors'] },
    { id: 'uncategorized', title: null, flat: true, ids: ['misc'] },
  ]);

  // 自定义分类同样按需折叠展示
  const customCats = createSceneModel({
    groups: [
      { id: 'g1', title: '首页', category: '前台页面' },
      { id: 'g2', title: '权限', category: '后台管理' },
    ],
    pages: [],
    scenes: [],
  }, {}, {});
  assert.deepEqual(customCats.navigation.map(g => ({ title: g.title, flat: g.flat, ids: g.items.map(i => i.id) })), [
    { title: '前台页面', flat: false, ids: ['g1'] },
    { title: '后台管理', flat: false, ids: ['g2'] },
  ]);

  const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
  const sceneNav = readFileSync(path.join(repoRoot, 'packages/canvas/src/workspace/scene-nav.jsx'), 'utf8');
  assert.equal(sceneNav.includes('全部场景'), false, '左侧场景菜单必须彻底移除全部场景入口');
  assert.equal(sceneNav.includes('scene-nav-overview-item'), false);

  const groupProps = readFileSync(path.join(repoRoot, 'packages/canvas/src/board/group-properties.jsx'), 'utf8');
  assert.equal(groupProps.includes('交互状态展示'), false, 'Section 属性面板必须移除 kind 类型下拉框');
  assert.equal(groupProps.includes('kindOptions'), false);
});

test('插件图标、画布 Favicon 与右上角浏览器入口按钮配置完整', () => {
  const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
  const plugin = JSON.parse(readFileSync(path.join(repoRoot, 'orca-plugin.json'), 'utf8'));
  assert.equal(plugin.icon, 'assets/icon-512.png');
  assert.ok(existsSync(path.join(repoRoot, plugin.icon)));

  const html = readFileSync(path.join(repoRoot, 'packages/canvas/index.html'), 'utf8');
  for (const href of ['/ui/favicon.svg', '/ui/icon-192.png', '/ui/apple-touch-icon.png']) {
    assert.ok(html.includes(href), href);
    assert.ok(existsSync(path.join(repoRoot, 'packages/canvas/assets', path.basename(href))));
  }

  const header = readFileSync(path.join(repoRoot, 'packages/canvas/src/workspace/workspace-header.jsx'), 'utf8');
  assert.ok(header.includes('icon="Globe"'));
  assert.ok(header.includes('placement="below" alignment="center" content="在系统浏览器打开"'));
});

test('左侧场景菜单移除右上角钉住按钮、保留窄屏关闭，右面板选中态对比度不受覆盖且画板标题去底色右对齐', () => {
  const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
  const workspace = readFileSync(path.join(repoRoot, 'packages/canvas/src/workspace.jsx'), 'utf8');
  const header = readFileSync(path.join(repoRoot, 'packages/canvas/src/workspace/workspace-header.jsx'), 'utf8');
  const shellCss = readFileSync(path.join(repoRoot, 'packages/canvas/src/ui/shell.css'), 'utf8');
  const workspaceCss = readFileSync(path.join(repoRoot, 'packages/canvas/src/workspace.css'), 'utf8');

  assert.ok(header.includes('className="scene-edge-mark" aria-hidden="true"><Glyph name="ChevronRight" size={16} />'));
  assert.equal(header.includes("PinOff"), false, '左侧场景面板应移除 Pin/PinOff 按钮');
  assert.equal(header.includes("'Pin'"), false, '左侧场景面板应移除 Pin 按钮');
  assert.ok(header.includes('pathAnimate'), '左上角场景菜单按钮应接入路径动画过渡');
  assert.ok(workspace.includes("inspectorPinned ? 'PinOff' : 'Pin'"), '右侧检查器仍保留钉住按钮');
  assert.equal(header.includes('PanelLeftClose'), false);
  assert.equal(header.includes('PanelLeftOpen'), false);
  assert.ok(shellCss.includes('.ui-panel-actions :is(.ui-tool-button, .ui-icon-button):not([aria-pressed="true"])'));
  assert.ok(shellCss.includes('.ui-panel-actions :is(.ui-tool-button, .ui-icon-button)[aria-pressed="true"]'));

  const flowAdapter = readFileSync(path.join(repoRoot, 'packages/canvas/src/flow/flow-adapter.jsx'), 'utf8');
  assert.ok(flowAdapter.includes('data-testid="board-title-info"'));
  assert.ok(flowAdapter.includes('selectedSet.size < 2'));
  assert.ok(flowAdapter.includes('className="board-title-actions"'));
  assert.equal(flowAdapter.includes('board-title-back-placeholder'), false);
  assert.equal(flowAdapter.includes('board-subtitle'), false);
  assert.equal(flowAdapter.includes('board-detail'), false);
  assert.match(workspaceCss, /\.board-heading\s*\{[^}]*padding-block-end:\s*var\(--spacing-sm\)/);
  assert.match(workspaceCss, /\.board-heading\s*\{[^}]*background:\s*transparent/);
  assert.match(workspaceCss, /\.board-title-row\s*\{[^}]*justify-content:\s*space-between/);
  assert.match(workspaceCss, /\.section-title-capsule\s*\{[^}]*block-size:\s*var\(--field-height\)/);
  assert.match(workspaceCss, /\.section-title-capsule\s*\{[^}]*border:\s*0/);
  assert.match(workspaceCss, /\.section-title-capsule\s*\{[^}]*background:\s*transparent/);
  assert.equal(shellCss.includes('.section-title-capsule'), false, 'Section 标题不应残留胶囊圆角与阴影');

  const boardProps = readFileSync(path.join(repoRoot, 'packages/canvas/src/board/board-properties.jsx'), 'utf8');
  assert.equal(boardProps.includes("section('连线'"), false);
  assert.equal(boardProps.includes('SizeDialog'), false);
});

test('外部布局提示条「一键还原」使用 primary 纯图标按钮并保留无障碍标签与 Tooltip', async () => {
  const bannerSource = readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/canvas/layout-external-banner.jsx'),
    'utf8',
  );
  assert.ok(bannerSource.includes('tooltip="一键还原"'));
  assert.ok(bannerSource.includes('isLoading={restoring}'));
  assert.ok(bannerSource.includes('isDisabled={restoring}'));

  const { LayoutExternalBanner } = await loadBundledModule('src/canvas/layout-external-banner.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const html = renderToStaticMarkup(React.createElement(LayoutExternalBanner, {
    externalChange: { active: true, changedCount: 2 },
    onRestore: async () => ({ ok: true }),
    onDismiss: async () => {},
  }));
  assert.match(html, /外部改动了 2 个画板位置/);
  assert.match(html, /data-testid="layout-external-restore"/);
  assert.match(html, /data-variant="primary"/);
  assert.match(html, /aria-label="一键还原"/);
  assert.match(html, /data-glyph="RotateCcw"/);
  assert.doesNotMatch(html, />一键还原</);
  assert.match(html, /data-testid="layout-external-dismiss"/);

  const headerSource = readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/workspace/workspace-header.jsx'),
    'utf8',
  );
  assert.ok(headerSource.includes('content="新建场景"'));
  assert.ok(headerSource.includes('label="新建场景"'));

  const sceneNavSource = readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/workspace/scene-nav.jsx'),
    'utf8',
  );
  assert.equal(sceneNavSource.includes('解散分组'), false, '左侧场景条目右键菜单不应再含解散分组');
  assert.ok(sceneNavSource.includes("label: '删除场景'"));
});
