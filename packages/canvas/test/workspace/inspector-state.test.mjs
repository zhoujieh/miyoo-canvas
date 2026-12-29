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

test('默认固定右侧但初始收起：单点画板不自动弹出，主动打开后切画板保持打开并刷新，点空白或关闭后不再自动弹出', () => {
  let state = initialInspectorState({ pinned: true, hasBoard: true });
  assert.deepEqual(state, { pinned: true, open: false, showingBoard: false });

  // 初始收起时单击画板（无论用户点击还是程序选中）绝不自动弹出
  state = selectBoardInspectorState(state, { id: 'b1', mode: 'preview', user: true });
  assert.deepEqual(state, { pinned: true, open: false, showingBoard: false });
  state = selectBoardInspectorState(state, { id: 'b2', mode: 'preview', user: false });
  assert.deepEqual(state, { pinned: true, open: false, showingBoard: false });

  // 主动点击画板信息入口打开
  state = inspectBoardInspectorState(state, { id: 'b2', prevSelected: 'b2' });
  assert.deepEqual(state, { pinned: true, open: true, showingBoard: true });

  // 已打开时切换画板保持打开并刷新内容
  state = selectBoardInspectorState(state, { id: 'b3', mode: 'preview', user: true });
  assert.deepEqual(state, { pinned: true, open: true, showingBoard: true });

  // 已打开时点空白取消选中则收起，保留右侧固定偏好
  state = selectBoardInspectorState(state, { id: null, mode: 'preview', user: true });
  assert.deepEqual(state, { pinned: true, open: false, showingBoard: false });

  // 收起后再次单点画板不再自动弹出
  state = selectBoardInspectorState(state, { id: 'b4', mode: 'preview', user: true });
  assert.deepEqual(state, { pinned: true, open: false, showingBoard: false });

  // 再次主动打开后点击关闭（×）：保留 pinned=true，收起面板
  state = inspectBoardInspectorState(state, { id: 'b4', prevSelected: 'b4' });
  assert.deepEqual(state, { pinned: true, open: true, showingBoard: true });
  state = closeInspectorState(state);
  assert.deepEqual(state, { pinned: true, open: false, showingBoard: false });

  // 关闭后单点画板不再自动弹出
  state = selectBoardInspectorState(state, { id: 'b5', mode: 'preview', user: true });
  assert.deepEqual(state, { pinned: true, open: false, showingBoard: false });

  // 切换位置偏好为跟随画板，关闭时同样保留 pinned=false
  state = togglePinInspectorState({ pinned: true, open: true, showingBoard: true });
  assert.deepEqual(state, { pinned: false, open: true, showingBoard: true });
  state = closeInspectorState(state);
  assert.deepEqual(state, { pinned: false, open: false, showingBoard: false });
  state = togglePinInspectorState(state);
  assert.equal(state.pinned, true);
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
  assert.match(selectionSource, /if \(next === 'edit'\) \{\s*setInspectorVisibility\(\{\s*showingBoard:\s*false,\s*open:\s*false\s*\}\);/);
  assert.match(selectionSource, /if \(!nextOrId && commandBus\?\.dispatch\(WORKSPACE_COMMANDS\.DISMISS_STYLE_SELECTION\) && mode === 'edit'\) \{\s*setInspectorVisibility\(\{\s*showingBoard:\s*false,\s*open:\s*false\s*\}\);\s*return;/);
});

test('[业务] #244 属性面板默认跟随画板就近悬浮（pinned=false），点击钉住吸进右侧分栏，且样式检查器标题固定为「直接修改样式」', async () => {
  // 1) 未手动钉住时默认跟随画板悬浮（pinned=false），仅显式存储 v3='true' 时钉入右侧分栏
  assert.deepEqual(initialInspectorState({ hasBoard: true }), { pinned: false, open: false, showingBoard: false });
  const floatingSource = readFileSync(path.join(canvasRoot, 'src/workspace/floating-panel.jsx'), 'utf8');
  assert.ok(floatingSource.includes("export const inspectorPinKey = 'miyoo-inspector-pinned-v3';"));
  const store = new Map([['miyoo-inspector-pinned-v2', 'true']]);
  const storage = { getItem: k => (store.has(k) ? store.get(k) : null) };
  assert.equal(readInspectorPinned(undefined, 'miyoo-inspector-pinned-v3'), false);
  assert.equal(readInspectorPinned(storage, 'miyoo-inspector-pinned-v3'), false);
  store.set('miyoo-inspector-pinned-v3', 'true');
  assert.equal(readInspectorPinned(storage, 'miyoo-inspector-pinned-v3'), true);
  store.set('miyoo-inspector-pinned-v3', 'false');
  assert.equal(readInspectorPinned(storage, 'miyoo-inspector-pinned-v3'), false);
  assert.equal(readInspectorPinned({ getItem() { throw new Error('denied'); } }, 'miyoo-inspector-pinned-v3'), false);

  const togglesSource = readFileSync(path.join(canvasRoot, 'src/workspace/use-panel-toggles.jsx'), 'utf8');
  assert.ok(togglesSource.includes('readInspectorPinned(storage, inspectorPinKey)'));
  const closeBody = togglesSource.match(/function closeInspector\(\) \{([\s\S]*?)\n  \}/)?.[1] ?? '';
  assert.equal(closeBody.includes('inspectorPinKey'), false, '关闭面板不应覆盖已固定的偏好');
  assert.ok(closeBody.includes('closeInspectorState({ pinned: inspectorPinned'), '关闭面板应保留当前位置偏好');
  const workspaceSource = readFileSync(path.join(canvasRoot, 'src/workspace.jsx'), 'utf8');
  const wiringSource = readFileSync(path.join(canvasRoot, 'src/workspace/use-workspace-bus-wiring.jsx'), 'utf8');
  assert.ok(workspaceSource.includes("inspectorPinned ? '改为跟随画板' : '固定到右侧'"), '位置切换按钮文案应清晰表达固定右侧与跟随画板切换');
  assert.ok(workspaceSource.includes('useWorkspaceRightTabSync') && wiringSource.includes("openTab('inspector'"), '钉住态应吸进右侧分栏标签页');

  // 2) 取消独立右侧停靠 .desktop-panel--right，杜绝四栏挤死画布
  const workspaceCss = readFileSync(path.join(canvasRoot, 'src/workspace.css'), 'utf8');
  assert.equal(workspaceCss.includes('.desktop-panel--right'), false);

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
