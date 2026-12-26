import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  closeInspectorState,
  initialInspectorState,
  inspectBoardInspectorState,
  readInspectorPinned,
  selectBoardInspectorState,
  togglePinInspectorState,
} from '../../src/workspace/inspector-state.mjs';
import { buildAndStop, canvasRoot, createNodeBundlePlugin, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

test('默认未固定时：选中画板不自动打开，点击入口打开，再点/切选/点空白/点关闭均收起', () => {
  let state = initialInspectorState({ pinned: false, hasBoard: true });
  assert.deepEqual(state, { pinned: false, open: false, showingBoard: false });

  // 选中画板不自动打开
  state = selectBoardInspectorState(state, { id: 'b1', mode: 'preview', user: true });
  assert.equal(state.open, false);

  // 点击入口图标打开
  state = inspectBoardInspectorState(state, { id: 'b1', prevSelected: 'b1' });
  assert.deepEqual(state, { pinned: false, open: true, showingBoard: true });

  // 再点同一画板入口收起
  state = inspectBoardInspectorState(state, { id: 'b1', prevSelected: 'b1' });
  assert.equal(state.open, false);

  // 重新打开后，切选其他画板或点空白处均收起
  state = inspectBoardInspectorState(state, { id: 'b1', prevSelected: 'b1' });
  assert.equal(state.open, true);
  state = selectBoardInspectorState(state, { id: 'b2', mode: 'preview', user: true });
  assert.equal(state.open, false);

  state = inspectBoardInspectorState(state, { id: 'b2', prevSelected: 'b2' });
  assert.equal(state.open, true);
  state = selectBoardInspectorState(state, { id: null, mode: 'preview', user: true });
  assert.equal(state.open, false);
});

test('已固定时：切换画板保持打开，点空白暂时隐藏，下次选中任意画板自动展开，点×或取消固定重置', () => {
  let state = initialInspectorState({ pinned: true, hasBoard: true });
  assert.deepEqual(state, { pinned: true, open: true, showingBoard: true });

  // 切换画板保持打开
  state = selectBoardInspectorState(state, { id: 'b2', mode: 'preview', user: true });
  assert.deepEqual(state, { pinned: true, open: true, showingBoard: true });

  // 点空白取消选中时暂时隐藏，保留 pinned 状态
  state = selectBoardInspectorState(state, { id: null, mode: 'preview', user: true });
  assert.deepEqual(state, { pinned: true, open: false, showingBoard: false });

  // 下次选中任意画板自动展开
  state = selectBoardInspectorState(state, { id: 'b3', mode: 'preview', user: true });
  assert.deepEqual(state, { pinned: true, open: true, showingBoard: true });

  // 点右上角 × 取消固定并关闭
  state = closeInspectorState();
  assert.deepEqual(state, { pinned: false, open: false, showingBoard: false });

  // 再次固定后点击钉住按钮可取消固定
  state = togglePinInspectorState({ pinned: false, open: true, showingBoard: true });
  assert.equal(state.pinned, true);
  state = togglePinInspectorState(state);
  assert.equal(state.pinned, false);
});

test('双击标题传入 keepOpen 时：面板已打开保持打开，不因 toggle 误关', () => {
  let state = inspectBoardInspectorState(
    { pinned: false, open: false, showingBoard: false },
    { id: 'b1', prevSelected: 'b1', keepOpen: true },
  );
  assert.deepEqual(state, { pinned: false, open: true, showingBoard: true });

  state = inspectBoardInspectorState(state, { id: 'b1', prevSelected: 'b1', keepOpen: true });
  assert.deepEqual(state, { pinned: false, open: true, showingBoard: true });
});

async function loadWorkspaceInspector() {
  const stubPlugin = {
    name: 'stub-inspector-children',
    setup(plugin) {
      const stubs = new Map([
        ['../inspector/inspector-panel', `import React from 'react'; export const InspectorPanel = ({ title, children }) => React.createElement('div', { 'data-stub': 'inspector-panel', 'data-title': title }, children);`],
        ['../inspector/style-inspector', `import React from 'react'; export const StyleInspector = () => React.createElement('div', { 'data-stub': 'style-inspector' }); export const DraftRefresh = () => null;`],
        ['../board/board-properties', `import React from 'react'; export const BoardProperties = ({ canManageScenarios }) => React.createElement('div', { 'data-stub': 'board-properties', 'data-can-manage-scenarios': String(Boolean(canManageScenarios)) });`],
        ['../board/board-scenario-section', `import React from 'react'; export const BoardScenarioSection = () => React.createElement('div', { 'data-stub': 'board-scenario-section' });`],
        ['../board/batch-board-properties', `import React from 'react'; export const BatchBoardProperties = () => React.createElement('div', { 'data-stub': 'batch-board-properties' });`],
        ['../board/group-properties', `import React from 'react'; export const GroupProperties = () => React.createElement('div', { 'data-stub': 'group-properties' });`],
      ]);
      plugin.onResolve({ filter: /^\.\.\// }, args => {
        if (stubs.has(args.path)) return { path: args.path, namespace: 'stub-child' };
        return null;
      });
      plugin.onLoad({ filter: /.*/, namespace: 'stub-child' }, args => ({
        contents: stubs.get(args.path),
        loader: 'js',
      }));
    },
  };
  const result = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: ['src/workspace/workspace-inspector.jsx'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    plugins: [stubPlugin, createNodeBundlePlugin()],
    loader: { '.jsx': 'jsx', '.css': 'empty' },
  });
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text, 'utf8').toString('base64')}`);
}

test('#156 v 模式未选中元素或元素失焦时绝不自动弹出画板属性面板，仅主动触发 showingBoard 时才打开', async () => {
  const { WorkspaceInspector } = await loadWorkspaceInspector();
  const baseProps = {
    fileError: null,
    history: {},
    boardMoves: {},
    data: { canvas: {} },
    model: { boards: new Map([['b1', { id: 'b1', title: '首页' }]]) },
    bridges: new Map(),
    selected: 'b1',
    selectedBoardIds: ['b1'],
    selectedSection: null,
    board: { id: 'b1', title: '首页' },
    sectionItem: null,
    titleFocusRequest: null,
    changeItems: [],
    mergedAgents: [],
    expandBoard: { expandSelectedElement: () => {}, expanding: false },
  };

  // edit 模式无选中元素且未主动触发画板信息 → 空输出，绝不渲染 BoardProperties
  const blurredEditHtml = renderToStaticMarkup(React.createElement(WorkspaceInspector, {
    ...baseProps,
    mode: 'edit',
    showingBoard: false,
    styles: { element: null },
  }));
  assert.equal(blurredEditHtml, '');

  // edit 模式选中元素 → 渲染 StyleInspector
  const selectedElementHtml = renderToStaticMarkup(React.createElement(WorkspaceInspector, {
    ...baseProps,
    mode: 'edit',
    showingBoard: false,
    styles: { element: { selector: '.btn' } },
  }));
  assert.ok(selectedElementHtml.includes('data-stub="style-inspector"'));
  assert.ok(!selectedElementHtml.includes('data-stub="board-properties"'));

  // edit 模式用户主动触发画板信息（showingBoard=true）→ 允许渲染 BoardProperties
  const explicitEditBoardHtml = renderToStaticMarkup(React.createElement(WorkspaceInspector, {
    ...baseProps,
    mode: 'edit',
    showingBoard: true,
    styles: { element: null },
  }));
  assert.ok(explicitEditBoardHtml.includes('data-stub="board-properties"'));

  // preview 模式主动触发画板信息（showingBoard=true）→ 正常渲染 BoardProperties 且不重复渲染独立 BoardScenarioSection
  const previewBoardHtml = renderToStaticMarkup(React.createElement(WorkspaceInspector, {
    ...baseProps,
    mode: 'preview',
    showingBoard: true,
    styles: { element: null },
  }));
  assert.ok(previewBoardHtml.includes('data-stub="board-properties"'));
  assert.ok(previewBoardHtml.includes('data-can-manage-scenarios="true"'));
  assert.ok(!previewBoardHtml.includes('data-stub="board-scenario-section"'));

  // 仅 !canEditCanvas && canManageScenarios 时回退渲染独立 BoardScenarioSection 兜底
  const scenarioOnlyHtml = renderToStaticMarkup(React.createElement(WorkspaceInspector, {
    ...baseProps,
    mode: 'preview',
    showingBoard: true,
    canEditCanvas: false,
    canManageScenarios: true,
    styles: { element: null },
  }));
  assert.ok(!scenarioOnlyHtml.includes('data-stub="board-properties"'));
  assert.ok(scenarioOnlyHtml.includes('data-stub="board-scenario-section"'));

  // 工作区容器层：edit 模式未选元素且未主动查看画板信息时，不打开 inspector，且失焦/点空白收起
  const workspaceSource = readFileSync(path.join(canvasRoot, 'src/workspace.jsx'), 'utf8');
  assert.ok(workspaceSource.includes('Boolean(styles.element) || (showingBoard && (Boolean(board) || Boolean(sectionItem)))'));
  assert.ok(workspaceSource.includes('showingBoard={showingBoard}'));
  assert.ok(workspaceSource.includes('inspectedBoardId={inspectorOpen && showingBoard ?'));

  const selectionSource = readFileSync(path.join(canvasRoot, 'src/workspace/use-selection-mode.jsx'), 'utf8');
  assert.match(selectionSource, /if \(next === 'edit'\) \{\s*setShowingBoard\?\.\(false\);\s*setInspectorOpen\?\.\(false\);/);
  assert.match(selectionSource, /if \(!nextOrId && styles\?\.dismissSelection\(\) && mode === 'edit'\) \{\s*setShowingBoard\?\.\(false\);\s*setInspectorOpen\?\.\(false\);\s*return;/);
});

test('[业务] #130L 属性面板默认固定右侧、加大与右上角工具栏间距，且样式检查器标题固定为「直接修改样式」', async () => {
  // 1) 未手动取消固定时默认固定右侧，升级存储键避免老缓存 'miyoo-inspector-pinned=false' 污染，仅显式存储 v2='false' 时取消固定
  assert.deepEqual(initialInspectorState({ hasBoard: true }), { pinned: true, open: true, showingBoard: true });
  const floatingSource = readFileSync(path.join(canvasRoot, 'src/workspace/floating-panel.jsx'), 'utf8');
  assert.ok(floatingSource.includes("export const inspectorPinKey = 'miyoo-inspector-pinned-v2';"));
  const store = new Map([['miyoo-inspector-pinned', 'false']]);
  const storage = { getItem: k => (store.has(k) ? store.get(k) : null) };
  assert.equal(readInspectorPinned(undefined, 'miyoo-inspector-pinned-v2'), true);
  assert.equal(readInspectorPinned(storage, 'miyoo-inspector-pinned-v2'), true);
  store.set('miyoo-inspector-pinned-v2', 'true');
  assert.equal(readInspectorPinned(storage, 'miyoo-inspector-pinned-v2'), true);
  store.set('miyoo-inspector-pinned-v2', 'false');
  assert.equal(readInspectorPinned(storage, 'miyoo-inspector-pinned-v2'), false);
  assert.equal(readInspectorPinned({ getItem() { throw new Error('denied'); } }, 'miyoo-inspector-pinned-v2'), true);

  const togglesSource = readFileSync(path.join(canvasRoot, 'src/workspace/use-panel-toggles.jsx'), 'utf8');
  assert.ok(togglesSource.includes('readInspectorPinned(storage, inspectorPinKey)'));
  const closeBody = togglesSource.match(/function closeInspector\(\) \{([\s\S]*?)\n  \}/)?.[1] ?? '';
  assert.equal(closeBody.includes('inspectorPinKey'), false, '关闭面板不应覆盖已固定的偏好');

  // 2) 右侧固定属性面板顶边与右侧均相对工具栏加大留白（--spacing-lg）
  const workspaceCss = readFileSync(path.join(canvasRoot, 'src/workspace.css'), 'utf8');
  assert.match(workspaceCss, /\.desktop-panel--right\s*\{[^}]*--right-panel-top:\s*calc\(var\(--workspace-panel-start\)\s*\+\s*var\(--spacing-lg\)\)/);
  assert.match(workspaceCss, /\.desktop-panel--right\s*\{[^}]*right:\s*calc\(var\(--workspace-gutter\)\s*\+\s*var\(--spacing-lg\)\s*\+\s*var\(--workspace-toolbar-width\)/);

  // 3) StyleInspector 标题固定显示「直接修改样式」，不再拼接选中元素长文本或 tag/selector 副标题
  const { StyleInspector, STYLE_INSPECTOR_TITLE } = await loadBundledModule('src/inspector/style-inspector.jsx');
  assert.equal(STYLE_INSPECTOR_TITLE, '直接修改样式');
  const longText = '微信一键登录 手机号登录 邮箱登录 忘记密码 注册新账号';
  const html = renderToStaticMarkup(React.createElement(StyleInspector, {
    styles: {
      frame: { documentKey: 'login::/' },
      element: { selector: '.auth-box', tag: 'div', text: longText, label: longText, styles: {}, expandable: false },
      selectedPage: { sceneId: 'login', route: '/' },
      refreshed: false,
      sharedCount: 1,
      drafts: new Map(),
      edit: () => {},
      restore: () => {},
      reapply: () => {},
    },
  }));
  assert.ok(html.includes('直接修改样式'));
  assert.equal(html.includes(longText), false);
  assert.equal(html.includes('div · .auth-box'), false);
});
