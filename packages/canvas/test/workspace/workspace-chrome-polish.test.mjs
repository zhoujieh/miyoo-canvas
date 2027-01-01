import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { distCssDeclarations, distCssHasRule, loadDistCss } from '../helpers/dist-css-contract.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

test('[业务] 右栏全屏隐藏态下 .canvas-scene-slot[inert] 不得将画布设为 visibility: hidden', () => {
  assert.equal(distCssDeclarations('.canvas-scene-slot[inert]').get('visibility'), undefined);
  assert.equal(
    distCssDeclarations('.canvas-scene-slot[inert]:not([data-hidden-by-right-fullscreen="true"])').get('visibility'),
    'hidden',
  );
  const stage = distCssDeclarations('.workspace-canvas-stage[data-hidden-by-right-fullscreen="true"]');
  assert.equal(stage.get('visibility'), 'visible');
  assert.equal(stage.get('opacity'), '1');
});

test('[业务] 左栏遵循 Astryx SideNav 原生 railMotion（无左栏宽度过渡）且整列图标锁死中轴线', () => {
  const distCss = loadDistCss();
  assert.doesNotMatch(distCss, /\.workspace-left-shell\{[^}]*transition:/);
  assert.equal(distCssDeclarations('.workspace-left-shell').get('padding-block-start'), '8px');
  assert.doesNotMatch(distCss, /\.workspace-left-header-title\{[^}]*transition:/);
  assert.ok(distCssHasRule(/\.workspace-right-pane\b/, /transition:/));

  const projectSlot = distCssDeclarations('.workspace-left-project-slot');
  assert.equal(
    projectSlot.get('inline-size'),
    'calc(48px * var(--ui-font-scale, 1) - 2 * var(--spacing-2, 8px))',
  );
  assert.equal(projectSlot.get('justify-content'), 'center');
  const anchor = distCssDeclarations('.workspace-left-project-anchor');
  assert.equal(anchor.get('inline-size'), '24px');
  assert.equal(anchor.get('block-size'), '24px');
  assert.equal(anchor.get('margin-inline-start'), undefined);
  assert.equal(distCssDeclarations('.workspace-left-top-slot').get('inline-size'), '100%');
  assert.equal(distCssDeclarations('.workspace-rail-scene-region').get('inline-size'), '100%');
  assert.equal(
    distCssDeclarations('.workspace-left-footer-collapse').get('inline-size'),
    'calc(48px * var(--ui-font-scale, 1) - 2 * var(--spacing-2, 8px))',
  );

  const reqRail = distCssDeclarations('.req-board-entry-wrap--rail');
  assert.equal(reqRail.get('inline-size'), '100%');
  assert.equal(reqRail.get('justify-content'), 'center');

  for (const size of ['14', '15']) {
    const glyph = distCssDeclarations(`[data-glyph-size="${size}"]`);
    assert.equal(glyph.get('width'), `${size}px`);
    assert.equal(glyph.get('height'), `${size}px`);
    assert.equal(glyph.get('min-width'), `${size}px`);
    assert.equal(glyph.get('min-height'), `${size}px`);
  }
});

test('[业务] 工作台左右侧边栏渲染 ChevronsLeft/ChevronsRight 极简图标，恢复按钮挂载 .ui-glass 且左栏展开收起复用同一头像节点', async () => {
  const { icons } = await loadBundledModule('src/ui/icons.jsx', { shimReactDom: true, jsx: 'automatic' });
  const { WorkspaceLeftNav } = await loadBundledModule('src/workspace/workspace-left-nav.jsx', { shimReactDom: true, jsx: 'automatic' });
  const { WorkspaceRightPane } = await loadBundledModule('src/workspace/workspace-right-pane.jsx', { shimReactDom: true, jsx: 'automatic' });
  const { WorkspaceShell } = await loadBundledModule('src/workspace/workspace-shell.jsx', { shimReactDom: true, jsx: 'automatic' });

  // 1) icons 注册表包含 ChevronsLeft / ChevronsRight / Minimize2 / Maximize2 静态组件
  assert.ok(icons.ChevronsLeft, 'icons 应注册 ChevronsLeft');
  assert.ok(icons.ChevronsRight, 'icons 应注册 ChevronsRight');
  assert.ok(icons.Maximize2, 'icons 应注册 Maximize2');
  assert.ok(icons.Minimize2, 'icons 应注册 Minimize2');

  // 2) 左侧栏展开态 / 收起态：统一 header 结构与同一头像节点，且图标在 ChevronsLeft / ChevronsRight 间切换
  const leftExpanded = renderToStaticMarkup(React.createElement(WorkspaceLeftNav, {
    title: '微购相册',
    projectIcon: { kind: 'url', url: 'https://example.com/logo.png', source: 'orca' },
    collapsed: false,
  }));
  const leftCollapsed = renderToStaticMarkup(React.createElement(WorkspaceLeftNav, {
    title: '微购相册',
    projectIcon: { kind: 'url', url: 'https://example.com/logo.png', source: 'orca' },
    collapsed: true,
  }));
  assert.match(leftExpanded, /class="ui-morph-glyph"[^>]*data-morph="sidebar-collapse"[\s\S]*?lucide-chevrons-left[\s\S]*?data-glyph="ChevronsLeft"/);
  assert.match(leftCollapsed, /class="ui-morph-glyph"[^>]*data-morph="sidebar-collapse"[\s\S]*?lucide-chevrons-right[\s\S]*?data-glyph="ChevronsRight"/);
  assert.doesNotMatch(leftExpanded, /lucide-panel-left/);
  assert.doesNotMatch(leftCollapsed, /lucide-panel-left/);
  assert.match(leftExpanded, /data-testid="left-nav-project-icon"/);
  assert.match(leftCollapsed, /data-testid="left-nav-project-icon"/);
  assert.doesNotMatch(leftCollapsed, /workspace-left-header--rail/);

  // 3) 右侧栏展开态：顶栏收起按钮使用 ChevronsRight，铺满按钮接入 MorphGlyph
  const rightHtml = renderToStaticMarkup(React.createElement(WorkspaceRightPane, {
    tabs: [{ id: 'tab-1', kind: 'inspector', title: '属性' }],
    activeTabId: 'tab-1',
    collapsed: false,
    onToggleCollapsed: () => {},
  }));
  assert.match(rightHtml, /data-testid="right-pane-collapse-btn"[\s\S]*?lucide-chevrons-right/);
  assert.doesNotMatch(rightHtml, /lucide-panel-right-close/);
  assert.match(rightHtml, /data-testid="right-pane-fullscreen-btn"[\s\S]*?class="ui-morph-glyph"[^>]*data-morph="pane-fullscreen"[\s\S]*?lucide-maximize-2[\s\S]*?data-glyph="Maximize2"/);

  const rightFullscreenHtml = renderToStaticMarkup(React.createElement(WorkspaceRightPane, {
    tabs: [{ id: 'tab-1', kind: 'inspector', title: '属性' }],
    activeTabId: 'tab-1',
    fullscreen: true,
    onToggleFullscreen: () => {},
  }));
  assert.match(rightFullscreenHtml, /data-testid="right-pane-fullscreen-btn"[\s\S]*?class="ui-morph-glyph"[^>]*data-morph="pane-fullscreen"[\s\S]*?lucide-minimize-2[\s\S]*?data-glyph="Minimize2"/);
  assert.doesNotMatch(rightFullscreenHtml, /lucide-panel-right/);

  // 4) 右侧收起后右上角恢复入口挂载 .ui-glass 并使用 ChevronsLeft
  const baseLayout = {
    leftEffectiveCollapsed: false,
    leftEffectiveWidth: 240,
    leftWidthPref: 240,
    fontScale: 1,
    rightOpen: false,
    rightCollapsed: true,
    rightHasTabs: true,
    rightPane: { tabs: [{ id: 'tab-1', kind: 'inspector', title: '属性' }], activeTabId: 'tab-1', fullscreen: false },
    activeRightTab: { id: 'tab-1', kind: 'inspector', title: '属性' },
    canvasFullscreen: false,
    setLeftCollapsed: () => {},
    setLeftWidth: () => {},
    resetLeftWidth: () => {},
    openTab: () => {},
    setRightCollapsed: () => {},
    toggleRightCollapsed: () => {},
    toggleRightFullscreen: () => {},
    setActiveRightWidth: () => {},
    activateTab: () => {},
    exitCanvasFullscreen: () => {},
  };
  const shellCollapsedRight = renderToStaticMarkup(React.createElement(WorkspaceShell, {
    title: '微购相册',
    layout: baseLayout,
    drawerLayout: false,
    isPublicReview: false,
    navigation: false,
    setNavigation: () => {},
    connected: true,
    hasAgents: false,
    agents: [],
    slots: { entries: () => [] },
    children: React.createElement('div', null, 'canvas'),
  }));
  assert.match(shellCollapsedRight, /workspace-right-restore-btn ui-glass/);
  assert.match(shellCollapsedRight, /data-testid="workspace-right-restore-btn"[\s\S]*?lucide-chevrons-left/);

  // 5) 全屏画布恢复入口同样挂载 .ui-glass 并使用 ChevronsRight
  const shellFullscreen = renderToStaticMarkup(React.createElement(WorkspaceShell, {
    title: '微购相册',
    layout: { ...baseLayout, canvasFullscreen: true, rightCollapsed: false },
    drawerLayout: false,
    isPublicReview: false,
    navigation: false,
    setNavigation: () => {},
    connected: true,
    hasAgents: false,
    agents: [],
    slots: { entries: () => [] },
    children: React.createElement('div', null, 'canvas'),
  }));
  assert.match(shellFullscreen, /workspace-fullscreen-restore-btn ui-glass/);
  assert.match(shellFullscreen, /workspace-fullscreen-restore-btn ui-glass[\s\S]*?lucide-chevrons-right/);

  // 6) 左栏上半部分分割线类名
  const leftWithQuick = renderToStaticMarkup(React.createElement(WorkspaceLeftNav, {
    title: '微购相册',
    onCreateScene: () => {},
    collapsed: false,
  }));
  assert.match(leftWithQuick, /class="ui-divider astryx-divider workspace-left-quick-divider"/);

  // 7) 需求看板入口仅作快捷动作，不展示选中态
  const { RequirementBoardNavEntry } = await loadBundledModule('src/requirement-board/requirement-board-entry.jsx', { shimReactDom: true, jsx: 'automatic' });
  const reqEntryHtml = renderToStaticMarkup(React.createElement(RequirementBoardNavEntry, {
    collapsed: false,
    active: true,
    onOpen: () => {},
  }));
  assert.doesNotMatch(reqEntryHtml, /aria-current="page"|data-selected="true"/);
});

test('[业务] 全屏与右侧收起恢复入口具备柔和克制背景、主色图标与轻盈轮廓环', () => {
  const restore = distCssDeclarations('.workspace-fullscreen-restore');
  assert.equal(restore.get('opacity'), '1');

  const btnBase = distCssDeclarations('.workspace-fullscreen-restore-btn.ui-glass');
  assert.match(btnBase.get('color') ?? '', /color-mix\(in srgb,\s*var\(--colors-text\) 85%,\s*transparent\)/);
  assert.equal(btnBase.get('background-color'), 'var(--restore-btn-surface)');
  assert.equal(btnBase.get('inline-size'), 'var(--tool-button-size)');
  assert.equal(btnBase.get('block-size'), 'var(--tool-button-size)');
  assert.match(btnBase.get('box-shadow') ?? '', /0 0 0 var\(--hairline-width\) var\(--edge-float\)/);
  assert.doesNotMatch(btnBase.get('box-shadow') ?? '', /inset\s+0\s+var\(--hairline-width\)\s+0/);

  const distCss = loadDistCss();
  assert.match(distCss, /:root(?:,[^{]*)?\{[^}]*--restore-btn-surface:\s*color-mix\(in srgb,\s*var\(--colors-surface\) 78%,\s*transparent\)/);
  assert.match(distCss, /:root\[data-theme="?dark"?\](?:,[^{]*)?\{[^}]*--restore-btn-surface:\s*color-mix\(in srgb,\s*var\(--colors-surface\) 91%,\s*var\(--colors-text\) 9%\)/);
  assert.match(distCss, /\.workspace-right-restore-btn\.ui-glass/);
  assert.match(distCss, /\.workspace-fullscreen-restore-btn\.ui-glass:not\(:disabled,\[aria-disabled="?true"?\]\):hover\{[^}]*box-shadow:[^}]*20%/);
});

test('[业务] 收起态「场景」触发器复用统一 SideNavItem 并联动画布激活态，底部设置项挂载减敏感知位置过渡', async () => {
  const { WorkspaceLeftNav } = await loadBundledModule('src/workspace/workspace-left-nav.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const expandedHtml = renderToStaticMarkup(React.createElement(WorkspaceLeftNav, {
    title: '微购相册',
    collapsed: false,
    sceneActive: true,
    onCreateScene: () => {},
    serviceLogin: React.createElement('button', { type: 'button', 'data-testid': 'mock-service-login' }, '登录'),
    globalSettings: React.createElement('button', { type: 'button', 'data-testid': 'mock-avatar' }, '设'),
  }));
  const activeRailHtml = renderToStaticMarkup(React.createElement(WorkspaceLeftNav, {
    title: '微购相册',
    collapsed: true,
    sceneActive: true,
    onCreateScene: () => {},
    serviceLogin: React.createElement('button', { type: 'button', 'data-testid': 'mock-service-login' }, '登录'),
    globalSettings: React.createElement('button', { type: 'button', 'data-testid': 'mock-avatar' }, '设'),
  }));
  const inactiveRailHtml = renderToStaticMarkup(React.createElement(WorkspaceLeftNav, {
    title: '微购相册',
    collapsed: true,
    sceneActive: false,
    onCreateScene: () => {},
  }));

  // 1) 收起态「场景」按钮与「新建」共用 Astryx SideNavItem（相同 astryx-side-nav-item 结构）
  const newBtnMatch = activeRailHtml.match(/<button[^>]*data-testid="left-nav-new-btn"[^>]*>/);
  const sceneBtnMatch = activeRailHtml.match(/<button[^>]*data-testid="rail-scenes-trigger"[^>]*>/);
  assert.ok(newBtnMatch, '应渲染收起态「新建」SideNavItem');
  assert.ok(sceneBtnMatch, '应渲染收起态「场景」SideNavItem');
  assert.match(newBtnMatch[0], /workspace-left-new-btn--rail/);
  assert.match(sceneBtnMatch[0], /workspace-rail-scene-trigger--rail/);
  assert.doesNotMatch(sceneBtnMatch[0], /ui-icon-btn|astryx-icon-button/);
  assert.match(sceneBtnMatch[0], /data-active="true"/);
  assert.match(sceneBtnMatch[0], /aria-current="page"/);

  const inactiveSceneBtnMatch = inactiveRailHtml.match(/<button[^>]*data-testid="rail-scenes-trigger"[^>]*>/);
  assert.ok(inactiveSceneBtnMatch);
  assert.doesNotMatch(inactiveSceneBtnMatch[0], /data-active="true"/);
  assert.doesNotMatch(inactiveSceneBtnMatch[0], /aria-current="page"/);

  // 2) 展开态与收起态底部设置项统一挂载 data-motion-footer 位置过渡容器
  for (const key of ['collapse', 'theme', 'service-login', 'avatar']) {
    assert.match(expandedHtml, new RegExp(`data-motion-footer="${key}"`));
    assert.match(activeRailHtml, new RegExp(`data-motion-footer="${key}"`));
  }
  // 3) 展开态展示弱化「场景」分区小标题，收起态隐藏文字标题
  assert.match(expandedHtml, /data-testid="left-nav-scenes-heading"[^>]*>场景<\/div>/);
  assert.doesNotMatch(activeRailHtml, /data-testid="left-nav-scenes-heading"/);

  const footerItem = distCssDeclarations('.workspace-left-footer-item');
  assert.equal(footerItem.get('display'), 'inline-flex');
  assert.equal(footerItem.get('align-items'), 'center');
  assert.equal(footerItem.get('justify-content'), 'center');
  assert.equal(distCssDeclarations('.workspace-rail-scene-region').get('padding-block'), '0');
  assert.equal(distCssDeclarations('.workspace-left-scenes-heading').get('color'), 'var(--colors-text-tertiary)');
});

