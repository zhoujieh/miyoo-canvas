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

test('右侧操作栏工具按钮包裹 FocusTooltip 且不保留重复原生 title', async () => {
  const prevDocument = globalThis.document;
  globalThis.document = { body: {} };
  try {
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
    assert.match(markup, /class="ui-tool-tip-trigger"/);
    const editButton = markup.match(/<button[^>]*aria-label="编辑元素"[^>]*>/);
    assert.ok(editButton, '应渲染「编辑元素」按钮');
    assert.equal(/\btitle=/.test(editButton[0]), false, 'FocusTooltip 按钮不应保留原生 title');
  } finally {
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }
});
