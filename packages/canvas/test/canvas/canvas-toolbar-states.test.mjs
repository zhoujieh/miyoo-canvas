import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { build } from 'esbuild';
import { distCssDeclarations, distCssHasRule, loadDistCss } from '../helpers/dist-css-contract.mjs';
import { canvasRoot } from '../helpers/esbuild-test-helper.mjs';

async function loadToolbarWithSpies() {
  const captured = { menuProps: null, tooltipPlacements: [] };
  globalThis.__TOOLBAR_SPY__ = captured;
  const tmpDir = mkdtempSync(path.join(canvasRoot, '.tmp-toolbar-spy-'));
  const outFile = path.join(tmpDir, 'toolbar.mjs');
  const result = await build({
    entryPoints: [path.join(canvasRoot, 'src/canvas/canvas-toolbar.jsx')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    write: false,
    external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/server', 'motion/react'],
    plugins: [{
      name: 'toolbar-spy',
      setup(b) {
        b.onResolve({ filter: /workspace-controls$/ }, () => ({ path: 'spy:controls', namespace: 'spy' }));
        b.onResolve({ filter: /workspace-ui$/ }, () => ({ path: 'spy:ui', namespace: 'spy' }));
        b.onResolve({ filter: /ui\/icons$/ }, () => ({ path: 'spy:icons', namespace: 'spy' }));
        b.onLoad({ filter: /^spy:controls$/, namespace: 'spy' }, () => ({
          loader: 'jsx',
          contents: `
            import React from 'react';
            export function Tooltip(props) {
              globalThis.__TOOLBAR_SPY__.tooltipPlacements.push(props.placement);
              return React.createElement('span', { 'data-tooltip-placement': props.placement }, props.children);
            }
            export function ContextMenu(props) {
              globalThis.__TOOLBAR_SPY__.menuProps = props;
              return React.createElement('div', { 'data-context-menu-label': props.label }, props.children);
            }
            export function KbdCombo() { return null; }
          `,
        }));
        b.onLoad({ filter: /^spy:ui$/, namespace: 'spy' }, () => ({
          loader: 'jsx',
          contents: `
            import React from 'react';
            export function ToolButton(props) {
              return React.createElement('button', { type: 'button', 'aria-label': props.label, 'aria-pressed': props.selected });
            }
            export function ToolCapsule({ groups }) {
              return React.createElement('div', { className: 'ui-tool-capsule' },
                groups.map(g => React.createElement('div', { key: g.id, role: 'group', 'aria-label': g.label }, g.actions)));
            }
          `,
        }));
        b.onLoad({ filter: /^spy:icons$/, namespace: 'spy' }, () => ({
          loader: 'jsx',
          contents: `
            import React from 'react';
            export function Glyph({ name }) { return React.createElement('i', { 'data-glyph': name }); }
          `,
        }));
      },
    }],
  });
  writeFileSync(outFile, result.outputFiles[0].text, 'utf8');
  const mod = await import(pathToFileURL(outFile).href);
  return {
    CanvasToolbar: mod.CanvasToolbar,
    captured,
    cleanup: () => rmSync(tmpDir, { recursive: true, force: true }),
  };
}

test('[CSS] 画布工具栏 5 态矩阵与底部横排契约（无 !important、选中 hover 不透明、已选不被邻近弱化）', () => {
  const distCss = loadDistCss();
  assert.ok(
    distCssHasRule(
      /\.canvas-controls\s+\.ui-tool-button\[aria-pressed=true\]:hover:not\(:disabled\):not\(\[aria-disabled=true\]\)/,
      /background-color:color-mix\(in srgb,var\(--colors-primary\) 90%,var\(--colors-on-primary\)\)/,
    ),
    '已选中工具按钮悬停时必须保持实心主色背景，严禁退回半透明',
  );
  assert.ok(
    distCssHasRule(
      /\.canvas-controls:not\(\[data-dock-magnify=off\]\)\s+\.ui-tool-capsule:has\(\.canvas-dock-slot:hover\)\s+\.canvas-dock-slot:not\(:hover\)\s+\.ui-tool-button:not\(\[aria-pressed=true\]\):not\(\[aria-expanded=true\]\):not\(:disabled\):not\(\[aria-disabled=true\]\)>:is\(svg,\.ui-morph-glyph\)/,
      /opacity:\.?48/,
    ),
    '邻近 hover 弱化必须排除已选中、已展开、禁用按钮与关闭放大状态',
  );
  assert.ok(
    distCssHasRule(
      /\.workspace\s+\.canvas-controls\s+:is\(\.agent-toolbar-trigger\[data-layout=toolbar\],\.change-sheet-trigger\[data-layout=toolbar\]\)\[aria-expanded=true\]:is\(:hover,\[data-hovered\]\):not\(:disabled\):not\(\[aria-disabled=true\]\)/,
      /background-color:var\(--fill-selected\)/,
    ),
    '已展开面板触发器悬停时保持 --fill-selected 不退回透明',
  );
  assert.ok(
    distCssHasRule(
      /\.workspace\s+\.canvas-controls\s+:is\(\.ui-tool-button,\.agent-toolbar-trigger\[data-layout=toolbar\],\.change-sheet-trigger\[data-layout=toolbar\]\):is\(:disabled,\[aria-disabled=true\]\)/,
      /opacity:\.?4.*cursor:not-allowed|cursor:not-allowed.*opacity:\.?4/,
    ),
    '禁用态须统一覆盖原生 :disabled 与 [aria-disabled="true"]',
  );
  const bottomControls = distCssDeclarations('.canvas-controls[data-toolbar-position=bottom]');
  assert.equal(bottomControls.get('inset'), 'auto auto var(--workspace-gutter) 50%');
  assert.equal(bottomControls.get('translate'), '-50% 0');
  assert.ok(
    distCssHasRule(/\.canvas-controls\[data-toolbar-position=bottom\]\s+\.canvas-dock-item/, /transform-origin:bottom center/),
    '底部停靠工具栏的放大原点应在底部居中向上展开',
  );
  assert.ok(
    distCssHasRule(
      /\.canvas-controls\[data-toolbar-position=bottom\]\s+\.ui-tool-capsule>\[role=group\]\+\[role=group\]:before/,
      /block-size:16px.*background-color:var\(--edge-weak\)|background-color:var\(--edge-weak\).*block-size:16px/,
    ),
    '底部停靠工具栏组间应显示 16px 竖向短分割条',
  );
  assert.doesNotMatch(distCss, /\.canvas-controls\s+\.ui-button\[aria-pressed=true\]/, '应清理无效 .ui-button[aria-pressed="true"] 死规则');
});

test('[业务] CanvasToolbar 右侧/底部 Tooltip 方向自适应且右键菜单项与回调完备', async () => {
  const { CanvasToolbar, captured, cleanup } = await loadToolbarWithSpies();
  try {
    const positionChanges = [];
    const magnifyChanges = [];
    let overlayToggles = 0;
    let openedSettings = 0;

    // 1) 右侧停靠 + 无更多设置回调
    captured.tooltipPlacements = [];
    captured.menuProps = null;
    const rightHtml = renderToStaticMarkup(React.createElement(CanvasToolbar, {
      onZoomCommand: () => {},
      onFocus: () => {},
      mode: 'edit',
      onMode: () => {},
      overlays: true,
      onToggleOverlays: () => { overlayToggles += 1; },
      toolbarPosition: 'right',
      toolbarDockMagnify: true,
      onToolbarPositionChange: next => positionChanges.push(next),
      onToolbarDockMagnifyChange: next => magnifyChanges.push(next),
    }));
    assert.match(rightHtml, /data-viewport-edge="right"/);
    assert.match(rightHtml, /data-toolbar-position="right"/);
    assert.match(rightHtml, /data-dock-magnify="on"/);
    assert.ok(captured.tooltipPlacements.length > 0 && captured.tooltipPlacements.every(p => p === 'start'));
    const rightLabels = captured.menuProps.items.map(i => i.label ?? i.type);
    assert.deepEqual(rightLabels, ['停靠在右侧', '停靠在底部', 'divider', '悬停放大效果', '隐藏连线与浮层']);
    assert.ok(captured.menuProps.items[0].endContent, '右侧停靠时右侧项应显示勾选');
    assert.equal(captured.menuProps.items[1].endContent, undefined);
    assert.ok(captured.menuProps.items[3].endContent, '悬停放大开启时应显示勾选');
    assert.equal(captured.menuProps.items[4].endContent, undefined, 'overlays=true 时隐藏连线与浮层未勾选');

    // 2) 底部停靠 + 关闭放大 + 隐藏连线 + 传入更多画布设置回调
    captured.tooltipPlacements = [];
    captured.menuProps = null;
    const bottomHtml = renderToStaticMarkup(React.createElement(CanvasToolbar, {
      onZoomCommand: () => {},
      onFocus: () => {},
      mode: 'preview',
      onMode: () => {},
      overlays: false,
      onToggleOverlays: () => { overlayToggles += 1; },
      toolbarPosition: 'bottom',
      toolbarDockMagnify: false,
      onToolbarPositionChange: next => positionChanges.push(next),
      onToolbarDockMagnifyChange: next => magnifyChanges.push(next),
      onOpenCanvasSettings: () => { openedSettings += 1; },
    }));
    assert.match(bottomHtml, /data-viewport-edge="bottom"/);
    assert.match(bottomHtml, /data-toolbar-position="bottom"/);
    assert.match(bottomHtml, /data-dock-magnify="off"/);
    assert.ok(captured.tooltipPlacements.length > 0 && captured.tooltipPlacements.every(p => p === 'above'));
    const bottomLabels = captured.menuProps.items.map(i => i.label ?? i.type);
    assert.deepEqual(bottomLabels, ['停靠在右侧', '停靠在底部', 'divider', '悬停放大效果', '隐藏连线与浮层', 'divider', '更多画布设置…']);
    assert.equal(captured.menuProps.items[0].endContent, undefined);
    assert.ok(captured.menuProps.items[1].endContent, '底部停靠时底部项应显示勾选');
    assert.equal(captured.menuProps.items[3].endContent, undefined, '悬停放大关闭时未勾选');
    assert.ok(captured.menuProps.items[4].endContent, 'overlays=false 时隐藏连线与浮层应显示勾选');

    captured.menuProps.items[0].onClick();
    captured.menuProps.items[3].onClick();
    captured.menuProps.items[4].onClick();
    captured.menuProps.items[6].onClick();
    assert.deepEqual(positionChanges, ['right']);
    assert.deepEqual(magnifyChanges, [true]);
    assert.equal(overlayToggles, 1);
    assert.equal(openedSettings, 1);

    // 3) 无 AI 改动时不显示「撤销 AI 改动」，传入 onUndoAgent 时显示极简撤销按钮
    assert.doesNotMatch(rightHtml, /aria-label="撤销 AI 改动"/);
    const withAgentUndoHtml = renderToStaticMarkup(React.createElement(CanvasToolbar, {
      onZoomCommand: () => {},
      onFocus: () => {},
      mode: 'preview',
      onMode: () => {},
      overlays: true,
      onToggleOverlays: () => {},
      onUndoAgent: () => {},
    }));
    assert.match(withAgentUndoHtml, /aria-label="撤销 AI 改动"/);
  } finally {
    delete globalThis.__TOOLBAR_SPY__;
    cleanup();
  }
});
