import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { canvasRoot, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

function blockFor(text, selector) {
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, '');
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = clean.match(new RegExp(`${escaped}\\s*\\{([^{}]*)\\}`));
  const result = new Map();
  if (!match) return result;
  for (const [, name, value] of match[1].matchAll(/([\w-]+)\s*:\s*([^;{}]+)(?:;|$)/g)) {
    result.set(name, value.trim());
  }
  return result;
}

function loadComponent(entry) {
  return loadBundledModule(entry, { shimReactDom: true, jsx: 'automatic' });
}

test('状态栏连接状态 Pill 与图标按钮使用相同的 --field-height 高度', () => {
  const workspaceCss = readFileSync(path.join(canvasRoot, 'src/workspace.css'), 'utf8');
  const shellCss = readFileSync(path.join(canvasRoot, 'src/ui/shell.css'), 'utf8');
  const connection = blockFor(workspaceCss, '.workspace-connection');
  const iconBtn = blockFor(shellCss, ':is(.ui-button, .ui-icon-button)');
  assert.equal(connection.get('box-sizing'), 'border-box');
  assert.equal(connection.get('block-size'), 'var(--field-height)');
  assert.equal(connection.get('min-block-size'), 'var(--field-height)');
  assert.equal(iconBtn.get('block-size'), 'var(--field-height)');
});

test('右下角提示条位于状态栏之上且 z-index 高于状态栏，避免被右下角按钮遮挡', () => {
  const workspaceCss = readFileSync(path.join(canvasRoot, 'src/workspace.css'), 'utf8');
  const statusbar = blockFor(workspaceCss, '.workspace-statusbar');
  const notice = blockFor(workspaceCss, '.board-move-notice');
  const statusZ = Number(statusbar.get('z-index'));
  const noticeZ = Number(notice.get('z-index'));
  assert.ok(Number.isFinite(statusZ) && Number.isFinite(noticeZ) && noticeZ > statusZ, '提示条层级须高于底部状态栏');
  assert.equal(
    notice.get('inset'),
    'auto var(--workspace-gutter) var(--workspace-bottom-clearance) auto',
    '提示条底部须抬高至 --workspace-bottom-clearance 以上避开右下角状态栏按钮',
  );
});

function withEmbeddedHostWindow(fn) {
  const hadWindow = Object.hasOwn(globalThis, 'window');
  const prevWindow = globalThis.window;
  const mockWin = {
    navigator: {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/134.0.0.0 Electron/45.6.1 Safari/537.36',
    },
  };
  mockWin.self = mockWin;
  mockWin.top = mockWin;
  globalThis.window = mockWin;
  try {
    return fn();
  } finally {
    if (hadWindow) globalThis.window = prevWindow;
    else delete globalThis.window;
  }
}

test('工作区顶栏「在系统浏览器打开」按钮使用居中下方 Tooltip 且不保留重复原生 title', async () => {
  const { WorkspaceHeader } = await loadComponent('src/workspace/workspace-header.jsx');
  const markup = withEmbeddedHostWindow(() => renderToStaticMarkup(React.createElement(WorkspaceHeader, {
    title: '测试场景',
    onToggleScenes: () => {},
    scenesOpen: false,
    narrow: false,
    sceneId: 'main',
    onStatus: () => {},
  })));
  const buttonMatch = markup.match(/<button[^>]*aria-label="在系统浏览器打开"[^>]*>/);
  assert.ok(buttonMatch, '应渲染「在系统浏览器打开」按钮');
  assert.equal(/\btitle=/.test(buttonMatch[0]), false, '使用 Tooltip 时不应再输出原生 title');
  assert.match(markup, /data-glyph="Globe"/);
  const source = readFileSync(path.join(canvasRoot, 'src/workspace/workspace-header.jsx'), 'utf8');
  const tooltipMatch = source.match(/<Tooltip\b[^>]*>/);
  assert.ok(tooltipMatch, '应使用 Tooltip 包裹「在系统浏览器打开」按钮');
  assert.match(tooltipMatch[0], /\bcontent="在系统浏览器打开"/);
  assert.match(tooltipMatch[0], /\bplacement="below"/);
  assert.match(tooltipMatch[0], /\balignment="center"/);
});

test('右侧操作栏恢复抓手/鼠标箭头图标、默认不选中、空格选中抓手、不再具备路径动画且统一全局 Tooltip', async () => {
  const { CanvasToolbar } = await loadComponent('src/canvas/canvas-toolbar.jsx');
  const { WorkspaceHeader, ScenePanelHeader } = await loadComponent('src/workspace/workspace-header.jsx');
  const markup = renderToStaticMarkup(React.createElement(CanvasToolbar, {
    onZoomCommand: () => {},
    onFocus: () => {},
    mode: 'preview',
    spacePanning: false,
    onMode: () => {},
    mobile: false,
    overlays: true,
    onToggleOverlays: () => {},
  }));
  assert.equal(/ui-tool-tip-trigger/.test(markup), false, '不应再使用自定义 FocusTooltip 包装');
  const buttons = [...markup.matchAll(/<button\b[^>]*>/g)].map(match => match[0]);
  assert.equal(buttons.length, 7, '右侧操作栏应渲染 7 个工具按钮');
  for (const button of buttons) {
    assert.equal(/\btitle=/.test(button), false, `工具按钮不应保留原生 title：${button}`);
    assert.equal(/aria-pressed="true"/.test(button), false, `默认常态下工具栏不应预设选中高亮：${button}`);
  }
  assert.match(buttons[0], /aria-label="预览 \/ 抓手"/);
  assert.match(buttons[0], /aria-keyshortcuts="Space"/);
  assert.match(buttons[0], /aria-pressed="false"/);
  assert.match(buttons[1], /aria-label="属性编辑"/);
  assert.match(buttons[1], /aria-keyshortcuts="V"/);
  assert.match(buttons[1], /aria-pressed="false"/);
  assert.match(buttons[2], /aria-label="添加标注"/);
  assert.match(buttons[2], /aria-keyshortcuts="C"/);
  assert.match(buttons[2], /aria-pressed="false"/);
  assert.match(buttons[3], /aria-label="文本"/);
  assert.match(buttons[3], /aria-keyshortcuts="T"/);
  assert.match(buttons[3], /aria-pressed="false"/);
  assert.match(markup, /data-glyph="Hand"/);
  assert.match(markup, /data-glyph="MousePointer2"/);
  assert.equal(/data-glyph="PaintbrushVertical"/.test(markup), false, '右侧工具栏不得出现 PaintbrushVertical');
  assert.equal((markup.match(/ui-path-glyph/g) ?? []).length, 0, '右侧工具栏不应再接入 PathGlyph 路径动画');
  assert.equal((markup.match(/canvas-dock-slot/g) ?? []).length, 7, '右侧工具栏 7 个按钮均应包裹在 Dock 槽位中');

  const spaceMarkup = renderToStaticMarkup(React.createElement(CanvasToolbar, {
    onZoomCommand: () => {},
    onFocus: () => {},
    mode: 'preview',
    spacePanning: true,
    onMode: () => {},
    mobile: false,
    overlays: true,
    onToggleOverlays: () => {},
  }));
  const spaceButtons = [...spaceMarkup.matchAll(/<button\b[^>]*>/g)].map(match => match[0]);
  assert.match(spaceButtons[0], /aria-pressed="true"/, '按住空格时抓手按钮应立即高亮为选中态');
  assert.match(spaceButtons[1], /aria-pressed="false"/);

  const editMarkup = renderToStaticMarkup(React.createElement(CanvasToolbar, {
    onZoomCommand: () => {},
    onFocus: () => {},
    mode: 'edit',
    spacePanning: false,
    onMode: () => {},
    mobile: false,
    overlays: true,
    onToggleOverlays: () => {},
  }));
  const editButtons = [...editMarkup.matchAll(/<button\b[^>]*>/g)].map(match => match[0]);
  assert.match(editButtons[0], /aria-pressed="false"/);
  assert.match(editButtons[1], /aria-pressed="true"/, '属性编辑模式选中第二个 MousePointer2 按钮');

  const headerMarkup = renderToStaticMarkup(React.createElement(WorkspaceHeader, {
    title: '测试场景',
    onToggleScenes: () => {},
    scenesOpen: true,
    narrow: false,
    sceneId: 'main',
    onStatus: () => {},
  }));
  assert.match(headerMarkup, /workspace-scene-trigger[\s\S]*ui-path-glyph/, '左上角菜单入口图标应支持路径动画过渡');

  const desktopSceneHeader = renderToStaticMarkup(React.createElement(ScenePanelHeader, {
    narrow: false,
    onToggle: () => {},
  }));
  assert.equal(/固定到左侧|取消固定|data-glyph="Pin"/.test(desktopSceneHeader), false, '桌面端左侧菜单右上角应移除重复的钉住按钮');
  const narrowSceneHeader = renderToStaticMarkup(React.createElement(ScenePanelHeader, {
    narrow: true,
    onToggle: () => {},
  }));
  assert.match(narrowSceneHeader, /aria-label="关闭场景菜单"/, '窄屏抽屉模式保留关闭按钮');

  const source = readFileSync(path.join(canvasRoot, 'src/canvas/canvas-toolbar.jsx'), 'utf8');
  assert.equal(/keepFocus/.test(source), false, '右侧操作栏不应再使用 keepFocus 绕开全局 Tooltip');
  assert.match(source, /<Tooltip\b[^>]*\bplacement="start"[^>]*\bcontent="聚焦当前页面"/);
  const shortcutSource = readFileSync(path.join(canvasRoot, 'src/workspace/shortcut-tooltip.jsx'), 'utf8');
  assert.equal(/FocusTooltip/.test(shortcutSource), false, 'ShortcutTooltip 应直接复用全局 Tooltip');
});

test('左下角合体胶囊与头像栈去除悬停位移动画，支持 5 种状态且不注入多余 sr-only 或文字', async () => {
  const { ChangeSheetTriggerPill } = await loadComponent('src/inspector/unified-change-sheet.jsx');
  const { AgentAvatarStack } = await loadComponent('src/agents/agent-status-pill.jsx');
  const presenceCss = readFileSync(path.join(canvasRoot, 'src/ui/agent-presence.css'), 'utf8');
  assert.doesNotMatch(presenceCss, /translateY\(-1px\)/);
  assert.doesNotMatch(presenceCss, /\.agent-avatar-divider/);
  assert.doesNotMatch(presenceCss, /\[data-compact-agents\]/);

  const connectedSingleZero = renderToStaticMarkup(React.createElement(ChangeSheetTriggerPill, {
    connected: true,
    agents: [{ agentId: 'a1', agentType: 'claude-code', name: 'Claude Code', working: true }],
    count: 0,
  }));
  assert.match(connectedSingleZero, /data-testid="change-sheet-trigger"/);
  assert.match(connectedSingleZero, /data-connected="true"/);
  assert.match(connectedSingleZero, /data-icon-only="true"/);
  assert.match(connectedSingleZero, /data-single-icon="true"/);
  assert.match(connectedSingleZero, /data-agent-brand="claude"/);
  assert.equal(/ui-sr-only/.test(connectedSingleZero), false);
  assert.equal(/change-sheet-trigger-count/.test(connectedSingleZero), false);

  const connectedWithChanges = renderToStaticMarkup(React.createElement(ChangeSheetTriggerPill, {
    connected: true,
    agents: [
      { agentId: 'a1', agentType: 'claude-code', name: 'Claude Code', working: true },
      { agentId: 'a2', agentType: 'codex', name: 'Codex' },
    ],
    count: 5,
    hasHistory: true,
  }));
  assert.match(connectedWithChanges, /data-mode="changes"/);
  assert.match(connectedWithChanges, /data-has-count="true"/);
  assert.match(connectedWithChanges, /5 项修改/);
  assert.match(connectedWithChanges, /data-agent-brand="claude"/);
  assert.match(connectedWithChanges, /data-agent-brand="codex"/);

  const idleWithChanges = renderToStaticMarkup(React.createElement(ChangeSheetTriggerPill, {
    connected: true,
    agents: [],
    count: 2,
  }));
  assert.match(idleWithChanges, /agent-placeholder-circle/);
  assert.match(idleWithChanges, /data-has-count="true"/);
  assert.match(idleWithChanges, /2 项修改/);

  const idleZero = renderToStaticMarkup(React.createElement(ChangeSheetTriggerPill, {
    connected: true,
    agents: [],
    count: 0,
    hasHistory: true,
  }));
  assert.match(idleZero, /data-icon-only="true"/);
  assert.match(idleZero, /data-single-icon="true"/);
  assert.match(idleZero, /agent-placeholder-circle/);
  assert.equal(/服务已连接|历史修改单|修改单/.test(idleZero), false);

  const disconnectedMarkup = renderToStaticMarkup(React.createElement(ChangeSheetTriggerPill, {
    connected: false,
    agents: [{ agentId: 'a1', agentType: 'claude-code', name: 'Claude Code' }],
    count: 3,
  }));
  assert.match(disconnectedMarkup, /data-connected="false"/);
  assert.match(disconnectedMarkup, /服务连接中断/);
  assert.equal(/3 项修改/.test(disconnectedMarkup), false);

  const interactiveStack = renderToStaticMarkup(React.createElement(AgentAvatarStack, {
    agents: [
      { agentId: 'a1', agentType: 'claude-code', name: 'Claude Code', canWake: true },
      { agentId: 'a2', agentType: 'codex', name: 'Codex', canWake: true },
    ],
    interactive: true,
    selectedAgentId: 'a2',
  }));
  assert.match(interactiveStack, /data-agent-target="a2"[^>]*data-target-selected="true"/);
});

test('官方品牌 SVG 图标完整渲染，且多个 Antigravity 图标实例 ID 互不冲突', async () => {
  const { AgentBrandGlyph } = await loadComponent('src/ui/icons.jsx');
  const markup = renderToStaticMarkup(React.createElement(
    React.Fragment,
    null,
    React.createElement(AgentBrandGlyph, { brand: 'claude' }),
    React.createElement(AgentBrandGlyph, { brand: 'codex' }),
    React.createElement(AgentBrandGlyph, { brand: 'cursor' }),
    React.createElement(AgentBrandGlyph, { brand: 'copilot' }),
    React.createElement(AgentBrandGlyph, { brand: 'antigravity' }),
    React.createElement(AgentBrandGlyph, { brand: 'antigravity' }),
    React.createElement(AgentBrandGlyph, { brand: 'unknown-brand' }),
  ));

  const svgs = [...markup.matchAll(/<svg\b[^>]*class="agent-brand-svg"[^>]*>[\s\S]*?<\/svg>/g)].map(m => m[0]);
  assert.equal(svgs.length, 6);
  const allIds = [...markup.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
  assert.ok(allIds.length >= 20, `Antigravity 双实例应各自带唯一 mask/filter ID，实际 ${allIds.length}`);
  assert.equal(new Set(allIds).size, allIds.length, '多个 Antigravity 实例不得出现重复 SVG ID');

  for (const agySvg of svgs.slice(-2)) {
    const localIds = new Set([...agySvg.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
    const refs = [...agySvg.matchAll(/url\(#([^)]+)\)/g)].map(m => m[1]);
    assert.ok(refs.length > 0);
    for (const ref of refs) {
      assert.ok(localIds.has(ref), `url(#${ref}) 必须指向同一 SVG 实例内部的 id`);
    }
  }
});

test('左下角仅保留合体胶囊与主题按钮，轻 Toast 独立底部居中渲染，仅未连接显示红点', async () => {
  const { StatusBar } = await loadComponent('src/workspace/status-bar.jsx');
  const { ChangeSheetTriggerPill } = await loadComponent('src/inspector/unified-change-sheet.jsx');
  const statusBarMarkup = renderToStaticMarkup(React.createElement(StatusBar, {
    connected: true,
    registry: { entries: () => [] },
    changeSheetTrigger: React.createElement(ChangeSheetTriggerPill, { connected: true, count: 0 }),
    message: { text: '已存到修改单，暂未连接 Agent', action: { label: '去连接', onClick: () => {} } },
  }));
  const [leftSection, toastSection] = statusBarMarkup.split('<div class="workspace-toast-anchor"');
  assert.match(leftSection, /data-testid="change-sheet-trigger"/);
  assert.equal(/workspace-toast/.test(leftSection), false, '轻提示不得混入 status-left 区域');
  assert.match(toastSection, /data-testid="workspace-toast-region"/);
  assert.match(toastSection, /data-testid="workspace-toast"/);
  assert.match(toastSection, /已存到修改单，暂未连接 Agent/);
  assert.match(toastSection, /data-testid="workspace-toast-action"[\s\S]*?>去连接</);

  const workspaceCss = readFileSync(path.join(canvasRoot, 'src/workspace.css'), 'utf8');
  const sheetCss = readFileSync(path.join(canvasRoot, 'src/inspector/unified-change-sheet.css'), 'utf8');
  const shellCss = readFileSync(path.join(canvasRoot, 'src/ui/shell.css'), 'utf8');
  const primitivesCss = readFileSync(path.join(canvasRoot, 'src/ui/primitives.css'), 'utf8');
  const connection = blockFor(workspaceCss, '.workspace-connection');
  const trigger = blockFor(sheetCss, '.workspace .change-sheet-trigger');
  const iconOnly = blockFor(sheetCss, '.workspace .change-sheet-trigger[data-icon-only="true"]');
  const singleIcon = blockFor(sheetCss, '.workspace .change-sheet-trigger[data-single-icon="true"]');
  const hasCount = blockFor(sheetCss, '.workspace .change-sheet-trigger[data-has-count="true"]');
  const triggerHover = blockFor(sheetCss, '.workspace .change-sheet-trigger:not([data-layout="toolbar"]):is(:hover, [data-hovered]):not(:disabled, [aria-disabled="true"])');
  const toast = blockFor(workspaceCss, '.workspace-toast');
  assert.equal(trigger.get('block-size'), connection.get('block-size'));
  assert.equal(trigger.get('min-block-size'), connection.get('min-block-size'));
  assert.equal(trigger.get('font'), connection.get('font'));
  assert.equal(iconOnly.get('padding'), '0 4px');
  assert.equal(singleIcon.get('inline-size'), 'var(--field-height)');
  assert.equal(hasCount.get('padding-inline'), '4px 10px');
  assert.equal(hasCount.get('gap'), '6px');
  assert.equal(triggerHover.get('background-color'), 'var(--glass-surface)');
  assert.equal(triggerHover.get('color'), 'var(--colors-text)');
  const shellTriggerHover = blockFor(shellCss, '.workspace .workspace-connection.change-sheet-trigger:not(:disabled, [aria-disabled="true"]):hover');
  assert.equal(shellTriggerHover.get('background-color'), undefined);
  assert.equal(shellTriggerHover.get('box-shadow'), 'var(--elevation-float)');
  assert.equal(shellTriggerHover.get('transform'), 'none');
  assert.equal(toast.get('padding'), '6px 14px');
  assert.doesNotMatch(shellCss, /\.change-sheet-trigger-count::before/);
  assert.doesNotMatch(shellCss, /\.review-row\[data-selected\]::before/);
  assert.doesNotMatch(primitivesCss, /\.scene-nav-item\[data-selected\]::before/);
  assert.doesNotMatch(workspaceCss, /\.workspace-connection\[data-connected="true"\]::before/);
  assert.equal(blockFor(shellCss, '.workspace-connection[data-connected="false"]::before').get('background'), 'var(--colors-danger)');
});

test('Issue #95: 悬停头像与多 Agent 摘要展示 sessionTitle，无标题时优雅回退', async () => {
  const { agentTooltipText, formatAgentsSummary, AgentAvatarStack } = await loadComponent('src/agents/agent-status-pill.jsx');
  const agents = [
    { agentId: 'a1', agentType: 'antigravity', name: 'Antigravity', sessionTitle: '修复头像裁切', working: true, action: 'editing' },
    { agentId: 'a2', agentType: 'antigravity', name: 'Antigravity', sessionTitle: '重构路由', working: false },
    { agentId: 'a3', agentType: 'antigravity', name: 'Antigravity', working: false },
    { agentId: 'a4', agentType: 'claude-code', name: 'Claude Code', sessionTitle: '补充单测', working: true, action: 'reviewing' },
  ];
  const { formatAgentSessionLabels } = await import('../../src/agents/agent-target.mjs');
  const labeled = formatAgentSessionLabels(agents);
  assert.equal(agentTooltipText(labeled[0]), 'Antigravity #1 · 修复头像裁切 · 修改中');
  assert.equal(agentTooltipText(labeled[1]), 'Antigravity #2 · 重构路由');
  assert.equal(agentTooltipText(labeled[2]), 'Antigravity #3');
  assert.equal(formatAgentsSummary(agents), 'Antigravity #1（修复头像裁切）、Antigravity #2（重构路由）、Antigravity #3、Claude（补充单测）');

  const interactiveHtml = renderToStaticMarkup(React.createElement(AgentAvatarStack, {
    agents,
    maxVisible: 3,
    interactive: true,
    onSelectAgent: () => {},
  }));
  assert.match(interactiveHtml, /aria-label="Antigravity #1 · 修复头像裁切 · 修改中"/);
  assert.match(interactiveHtml, /aria-label="Antigravity #2 · 重构路由"/);
  assert.match(interactiveHtml, /aria-label="Antigravity #3"/);
});

test('右上角全局设置入口放入顶部导航栏 workspace-top-actions 与地球图标同行对齐', async () => {
  const { WorkspaceHeader } = await loadComponent('src/workspace/workspace-header.jsx');
  const { GlobalSettingsMenu } = await loadComponent('src/workspace/global-settings-menu.jsx');
  const markup = withEmbeddedHostWindow(() => renderToStaticMarkup(React.createElement(WorkspaceHeader, {
    title: '测试场景',
    onToggleScenes: () => {},
    scenesOpen: false,
    narrow: false,
    sceneId: 'main',
    onStatus: () => {},
    globalSettings: React.createElement(
      'div',
      { className: 'workspace-top-action-chip', 'data-testid': 'comment-author-chip' },
      React.createElement(GlobalSettingsMenu, {
        profile: { name: '阿杰', avatar: { kind: 'preset', id: 'p1' } },
      }),
    ),
  })));
  assert.match(markup, /class="ui-tool-capsule workspace-top-actions"[\s\S]*data-glyph="Globe"[\s\S]*data-testid="comment-author-chip"[\s\S]*global-settings-trigger/);

  const workspaceCss = readFileSync(path.join(canvasRoot, 'src/workspace.css'), 'utf8');
  const shellCss = readFileSync(path.join(canvasRoot, 'src/ui/shell.css'), 'utf8');
  const trigger = blockFor(workspaceCss, '.workspace-top-actions .global-settings-trigger');
  const avatar = blockFor(shellCss, '.review-avatar');
  assert.equal(trigger.get('inline-size'), 'var(--tool-button-size)');
  assert.equal(trigger.get('block-size'), 'var(--tool-button-size)');
  assert.equal(trigger.get('min-inline-size'), 'var(--tool-button-size)');
  assert.equal(trigger.get('min-block-size'), 'var(--tool-button-size)');
  assert.equal(trigger.get('aspect-ratio'), '1');
  assert.equal(trigger.get('padding'), '0');
  assert.equal(trigger.get('flex-shrink'), '0');
  assert.equal(avatar.get('aspect-ratio'), '1');
  assert.equal(avatar.get('max-inline-size'), 'none');
  assert.equal(avatar.get('max-block-size'), 'none');
  assert.equal(avatar.get('flex'), 'none');
});

test('右侧工具栏首分组包含顶部纯 Agent 入口与正下方按需独立修改单入口', async () => {
  const { CanvasToolbar } = await loadComponent('src/canvas/canvas-toolbar.jsx');
  const { AgentToolbarEntry } = await loadComponent('src/agents/agent-toolbar-entry.jsx');
  const { ChangeSheetToolbarButton, ChangeSheetTriggerPill } = await loadComponent('src/inspector/unified-change-sheet.jsx');
  const agentEntry = React.createElement(AgentToolbarEntry, {
    connected: true,
    agents: [{ agentId: 'claude-1', name: 'Claude Code', brand: 'claude', working: false }],
  });
  const sheetBtn = React.createElement(ChangeSheetToolbarButton, {
    count: 3,
    open: false,
  });
  const markup = renderToStaticMarkup(React.createElement(CanvasToolbar, {
    onZoomCommand: () => {},
    onFocus: () => {},
    mode: 'preview',
    spacePanning: false,
    onMode: () => {},
    mobile: false,
    overlays: true,
    onToggleOverlays: () => {},
    agentTrigger: agentEntry,
    changeSheetTrigger: sheetBtn,
  }));
  const groups = [...markup.matchAll(/<div role="group" aria-label="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(groups, ['Agent 与修改单', '模式', '元素', '视图']);
  assert.match(markup, /data-testid="agent-toolbar-trigger"[\s\S]*data-testid="change-sheet-trigger"/, 'Agent 入口位于修改单入口正上方且归属同一首分组');
  assert.match(markup, /data-testid="change-sheet-trigger"[^>]*data-layout="toolbar"/);
  const sheetButtonMarkup = markup.match(/<button[^>]*data-testid="change-sheet-trigger"[\s\S]*?<\/button>/)?.[0] ?? '';
  assert.match(sheetButtonMarkup, /data-glyph="ListTodo"[^>]*data-glyph-size="20"/, '右侧工具栏修改单图标应为 ListTodo 且统一为 20×20');
  assert.doesNotMatch(sheetButtonMarkup, /change-sheet-trigger-count/, '右侧工具栏修改单入口不应渲染数字角标');
  assert.equal(renderToStaticMarkup(React.createElement(ChangeSheetToolbarButton, { count: 0 })), '', '无待发/回退条目时独立修改单入口完全隐藏');
  const disconnectedToolbar = renderToStaticMarkup(React.createElement(AgentToolbarEntry, {
    connected: false,
    agents: [],
  }));
  assert.match(disconnectedToolbar, /data-connected="false"/);
  assert.doesNotMatch(disconnectedToolbar, /workspace-connection-label/);
  const sheetCss = readFileSync(path.join(canvasRoot, 'src/inspector/unified-change-sheet.css'), 'utf8');
  const popoverLayer = blockFor(sheetCss, '.change-sheet-popover-layer');
  assert.match(popoverLayer.get('right') ?? '', /--workspace-toolbar-width/);
  assert.equal(popoverLayer.get('left'), undefined);
  assert.doesNotMatch(markup, /agent-hover-list|agent-hover-trigger/, '工具栏入口悬停只显示 Tooltip，不出旧悬停菜单');

  const workspaceCss = readFileSync(path.join(canvasRoot, 'src/workspace.css'), 'utf8');
  const canvasControls = blockFor(workspaceCss, '.canvas-controls');
  assert.equal(canvasControls.get('inline-size'), 'max-content', '右侧工具栏容器宽度应随 Dock 放大一并伸缩');
  const primitivesCss = readFileSync(path.join(canvasRoot, 'src/ui/primitives.css'), 'utf8');
  const toolCapsule = blockFor(primitivesCss, '.canvas-controls .ui-tool-capsule');
  assert.equal(toolCapsule.get('inline-size'), 'max-content', '胶囊背景宽度应随槽位放大一并伸缩');
  assert.equal(toolCapsule.get('justify-items'), 'end', '右侧工具栏胶囊内元素向右对齐并向左放大');
  const dockItem = blockFor(primitivesCss, '.canvas-controls .canvas-dock-item');
  assert.equal(dockItem.get('transform-origin'), 'right center', '放大原点应在右侧居中以向左展开');
  assert.match(
    primitivesCss,
    /\.canvas-controls\s+\.ui-tool-capsule:has\(\.canvas-dock-slot:hover\)\s+\.canvas-dock-slot:not\(:hover\)\s+\.ui-tool-button\s*>\s*:is\(svg,\s*\.ui-morph-glyph\)[\s\S]*?\.agent-toolbar-trigger-icon[\s\S]*?\.change-sheet-trigger-content\s*>\s*:not\(\.change-sheet-trigger-count\)\s*\{[^}]*opacity:\s*\.?48/,
    '悬停某一个 Dock 入口时，仅弱化未悬停入口的图标子节点，不连带淡化背景与角标'
  );
  assert.doesNotMatch(
    primitivesCss,
    /\.canvas-controls\s+\.ui-tool-capsule:has\(\.canvas-dock-slot:hover\)\s+\.canvas-dock-slot:not\(:hover\)\s*\{/,
    '不应直接对 .canvas-dock-slot 容器设置 hover 弱化透明度'
  );
  const capsuleHoverRule = primitivesCss.match(/\.workspace\s+\.canvas-controls\s+\.ui-tool-capsule:hover\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.doesNotMatch(capsuleHoverRule, /\bbackground(-color)?\s*:/, '胶囊外框 hover 时不应切换背景色');
  assert.match(
    primitivesCss,
    /\.canvas-controls\s+\.ui-tool-button\[aria-pressed="true"\][\s\S]*canvas-tool-select/,
    '工具栏按钮选中时应触发背景动效'
  );
  assert.match(
    primitivesCss,
    /\.canvas-controls\s+\.ui-tool-button\[aria-pressed="true"\]\s*>\s*:is\(svg,\s*\.ui-morph-glyph\)[\s\S]*canvas-tool-icon-select/,
    '工具栏按钮选中时图标应触发微动效'
  );
  const toolbarSrc = readFileSync(path.join(canvasRoot, 'src/canvas/canvas-toolbar.jsx'), 'utf8');
  const magMatch = toolbarSrc.match(/const dockMagnification = ([\d.]+);/);
  const widthMagMatch = toolbarSrc.match(/const dockWidthMagnification = ([\d.]+);/);
  assert.ok(magMatch && widthMagMatch, 'Dock 应分别定义图标放大倍率与背景宽度倍率');
  assert.ok(Number(widthMagMatch[1]) < Number(magMatch[1]), 'hover 时背景宽度倍率应小于图标放大倍率');

  const multiToolbar = renderToStaticMarkup(React.createElement(ChangeSheetTriggerPill, {
    layout: 'toolbar',
    connected: true,
    count: 9,
    agents: [
      { agentId: 'a1', agentType: 'antigravity', name: 'Antigravity', lastActiveAt: '2026-12-17T06:00:00Z' },
      { agentId: 'a2', agentType: 'codex', name: 'Codex', lastActiveAt: '2026-12-17T07:00:00Z' },
    ],
  }));
  const toolbarAvatars = [...multiToolbar.matchAll(/data-agent-avatar="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(toolbarAvatars, ['a2'], '工具栏入口只显示最近使用的单个 Agent 图标');
  assert.match(multiToolbar, /data-count="9"/);
  const triggerSrc = readFileSync(path.join(canvasRoot, 'src/inspector/change-sheet-trigger.jsx'), 'utf8');
  assert.match(triggerSrc, /content="修改单"/, '独立修改单工具栏按钮 Tooltip 只显示功能名称「修改单」');
});
