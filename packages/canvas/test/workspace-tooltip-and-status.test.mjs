import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const here = path.dirname(fileURLToPath(import.meta.url));
const canvasRoot = path.resolve(here, '..');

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

async function loadComponent(entry) {
  const result = await build({
    absWorkingDir: canvasRoot,
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    loader: { '.jsx': 'jsx', '.css': 'empty' },
    plugins: [{
      name: 'node-test-resolver',
      setup(plugin) {
        plugin.onResolve({ filter: /\.css$/ }, args => ({ path: args.path, namespace: 'ignore-css' }));
        plugin.onLoad({ filter: /.*/, namespace: 'ignore-css' }, () => ({ contents: '', loader: 'js' }));
        plugin.onResolve({ filter: /^react-dom$/ }, () => ({ path: 'react-dom-shim', namespace: 'react-dom-shim' }));
        plugin.onLoad({ filter: /.*/, namespace: 'react-dom-shim' }, () => ({
          contents: 'export const createPortal = node => node; export const flushSync = fn => fn();',
          loader: 'js',
        }));
        plugin.onResolve({ filter: /^(react|react-dom\/.*|lucide|lucide-react|morphicons)(\/|$)/ }, args => ({
          path: import.meta.resolve(args.path),
          external: true,
        }));
      },
    }],
  });
  const code = result.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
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

test('工作区顶栏「在系统浏览器打开」按钮使用居中下方 Tooltip 且不保留重复原生 title', async () => {
  const { WorkspaceHeader } = await loadComponent('src/workspace/workspace-header.jsx');
  const markup = renderToStaticMarkup(React.createElement(WorkspaceHeader, {
    title: '测试场景',
    onToggleScenes: () => {},
    scenesOpen: false,
    narrow: false,
    sceneId: 'main',
    onStatus: () => {},
  }));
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

test('右侧操作栏所有工具按钮统一使用全局 Tooltip 且不保留重复原生 title', async () => {
  const { CanvasToolbar } = await loadComponent('src/canvas/canvas-toolbar.jsx');
  const markup = renderToStaticMarkup(React.createElement(CanvasToolbar, {
    onZoomCommand: () => {},
    onFocus: () => {},
    mode: 'preview',
    onMode: () => {},
    mobile: false,
    overlays: true,
    onToggleOverlays: () => {},
  }));
  assert.equal(/ui-tool-tip-trigger/.test(markup), false, '不应再使用自定义 FocusTooltip 包装');
  const buttons = [...markup.matchAll(/<button\b[^>]*>/g)].map(match => match[0]);
  assert.equal(buttons.length, 6, '右侧操作栏应渲染 6 个工具按钮');
  for (const button of buttons) {
    assert.equal(/\btitle=/.test(button), false, `工具按钮不应保留原生 title：${button}`);
  }
  const source = readFileSync(path.join(canvasRoot, 'src/canvas/canvas-toolbar.jsx'), 'utf8');
  assert.equal(/keepFocus/.test(source), false, '右侧操作栏不应再使用 keepFocus 绕开全局 Tooltip');
  assert.match(source, /<Tooltip\b[^>]*\bplacement="start"[^>]*\bcontent="聚焦当前页面"/);
  const shortcutSource = readFileSync(path.join(canvasRoot, 'src/workspace/shortcut-tooltip.jsx'), 'utf8');
  assert.equal(/FocusTooltip/.test(shortcutSource), false, 'ShortcutTooltip 应直接复用全局 Tooltip');
});

test('左下角状态胶囊在已连接 Agent 时精简为仅展示头像且隐藏多余文字与分隔线', async () => {
  const { ConnectionStatus } = await loadComponent('src/workspace/status-bar.jsx');
  const { AgentStatusPill } = await loadComponent('src/agents/agent-status-pill.jsx');
  const presenceCss = readFileSync(path.join(canvasRoot, 'src/ui/agent-presence.css'), 'utf8');
  const compactDivider = blockFor(presenceCss, '.workspace-connection[data-compact-agents] .agent-avatar-divider');
  assert.equal(compactDivider.get('display'), 'none');

  const compactMarkup = renderToStaticMarkup(React.createElement(ConnectionStatus, {
    connected: true,
    hasAgents: true,
    agents: React.createElement(AgentStatusPill, {
      agents: [{ agentId: 'a1', agentType: 'claude-code', name: 'Claude Code', working: true }],
    }),
  }));
  assert.match(compactMarkup, /data-compact-agents="true"/);
  assert.match(compactMarkup, /aria-label="服务已连接，已连接 Agent"/);
  assert.match(compactMarkup, /class="ui-sr-only"[^>]*role="status"[^>]*aria-label="服务已连接">服务已连接<\/span>/);
  assert.equal(/class="workspace-connection-label"/.test(compactMarkup), false);
  assert.match(compactMarkup, /data-agent-brand="claude"/);

  const idleConnectedMarkup = renderToStaticMarkup(React.createElement(ConnectionStatus, {
    connected: true,
    hasAgents: false,
  }));
  assert.equal(/data-compact-agents/.test(idleConnectedMarkup), false);
  assert.match(idleConnectedMarkup, /class="workspace-connection-label"[^>]*role="status"[^>]*aria-label="服务已连接">服务已连接<\/span>/);

  const disconnectedMarkup = renderToStaticMarkup(React.createElement(ConnectionStatus, {
    connected: false,
    hasAgents: true,
    agents: React.createElement(AgentStatusPill, {
      agents: [{ agentId: 'a1', agentType: 'claude-code', name: 'Claude Code' }],
    }),
  }));
  assert.equal(/data-compact-agents/.test(disconnectedMarkup), false);
  assert.match(disconnectedMarkup, /class="workspace-connection-label"[^>]*role="status"[^>]*aria-label="服务连接中断">服务连接中断<\/span>/);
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

test('左下角状态栏根据状态切换显示修改单与历史修改单入口，且胶囊纯文字无多余圆点/箭头，仅未连接显示红点', async () => {
  const { ConnectionStatus } = await loadComponent('src/workspace/status-bar.jsx');
  const { AgentStatusPill } = await loadComponent('src/agents/agent-status-pill.jsx');
  const { ChangeSheetTriggerPill } = await loadComponent('src/inspector/unified-change-sheet.jsx');
  const statusBarSource = readFileSync(path.join(canvasRoot, 'src/workspace/status-bar.jsx'), 'utf8');
  assert.match(statusBarSource, /<WorkspaceSlot name="status-left"[\s\S]*<ConnectionStatus[\s\S]*\{changeSheetTrigger\}/);

  const historyMarkup = renderToStaticMarkup(React.createElement(
    React.Fragment,
    null,
    React.createElement(ConnectionStatus, { connected: true }),
    React.createElement(ChangeSheetTriggerPill, { count: 0, hasHistory: true }),
  ));
  assert.match(historyMarkup, /data-testid="change-sheet-trigger"/);
  assert.match(historyMarkup, /data-mode="history"/);
  assert.match(historyMarkup, /历史修改单/);
  assert.match(historyMarkup, /data-connected="true"/);
  assert.equal(/data-mode="history"[\s\S]*<svg/.test(historyMarkup), false, '历史修改单入口不应包含左右多余图标');

  const workspaceCss = readFileSync(path.join(canvasRoot, 'src/workspace.css'), 'utf8');
  const sheetCss = readFileSync(path.join(canvasRoot, 'src/inspector/unified-change-sheet.css'), 'utf8');
  const shellCss = readFileSync(path.join(canvasRoot, 'src/ui/shell.css'), 'utf8');
  const primitivesCss = readFileSync(path.join(canvasRoot, 'src/ui/primitives.css'), 'utf8');
  const connection = blockFor(workspaceCss, '.workspace-connection');
  const trigger = blockFor(sheetCss, '.workspace .change-sheet-trigger');
  assert.equal(trigger.get('block-size'), connection.get('block-size'));
  assert.equal(trigger.get('min-block-size'), connection.get('min-block-size'));
  assert.equal(trigger.get('font'), connection.get('font'));
  assert.doesNotMatch(shellCss, /\.change-sheet-trigger-count::before/);
  assert.doesNotMatch(shellCss, /\.review-row\[data-selected\]::before/);
  assert.doesNotMatch(primitivesCss, /\.scene-nav-item\[data-selected\]::before/);
  assert.doesNotMatch(workspaceCss, /\.workspace-connection\[data-connected="true"\]::before/);
  assert.equal(blockFor(shellCss, '.workspace-connection[data-connected="false"]::before').get('background'), 'var(--colors-danger)');

  const activeMarkup = renderToStaticMarkup(React.createElement(
    React.Fragment,
    null,
    React.createElement(ConnectionStatus, {
      connected: true,
      hasAgents: true,
      agents: React.createElement(AgentStatusPill, {
        agents: [{ agentId: 'a1', agentType: 'claude-code', name: 'Claude Code', working: true }],
      }),
    }),
    React.createElement(ChangeSheetTriggerPill, { count: 3, hasHistory: true }),
  ));
  assert.match(activeMarkup, /data-mode="changes"/);
  assert.match(activeMarkup, /3 项修改/);
  assert.equal(/data-mode="changes"[\s\S]*<svg/.test(activeMarkup), false, '修改单入口胶囊不得包含展开/收起箭头图标');
  assert.match(activeMarkup, /data-connected="true"/);
  assert.match(activeMarkup, /data-agent-brand="claude"/);

  const disconnectedMarkup = renderToStaticMarkup(React.createElement(ConnectionStatus, { connected: false }));
  assert.match(disconnectedMarkup, /data-connected="false"/);
  assert.match(disconnectedMarkup, /服务连接中断/);
});

test('右上角全局设置入口放入顶部导航栏 workspace-top-actions 与地球图标同行对齐', async () => {
  const { WorkspaceHeader } = await loadComponent('src/workspace/workspace-header.jsx');
  const { GlobalSettingsMenu } = await loadComponent('src/workspace/global-settings-menu.jsx');
  const markup = renderToStaticMarkup(React.createElement(WorkspaceHeader, {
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
  }));
  assert.match(markup, /class="ui-tool-capsule workspace-top-actions"[\s\S]*data-glyph="Globe"[\s\S]*data-testid="comment-author-chip"[\s\S]*global-settings-trigger/);
});
