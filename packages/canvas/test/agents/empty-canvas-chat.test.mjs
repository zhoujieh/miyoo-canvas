import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { measureDomAnchor } from '../../src/agents/companion-anchor-dom.mjs';
import { createCompanionStreamStore } from '../../src/agents/companion-stream-store.mjs';
import { shouldShowEmptyCanvasChat } from '../../src/agents/companion-workspace-model.mjs';

function findElementInTree(node, predicate) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findElementInTree(item, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (predicate(node)) return node;
  return findElementInTree(node.props?.children, predicate);
}

test('[业务] #241 空画布全局 Chat 入口：0 场景/空画板唯一居中展示且不与 EMPTY_SCENE 随行球双显，有画板即退场、只读隐藏', async () => {
  const { EmptyCanvasChatLanding } = await loadBundledModule('src/agents/empty-canvas-chat.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const store = createCompanionStreamStore();

  // 1) 0 场景与空场景均展示居中全局 Chat 入口
  assert.equal(shouldShowEmptyCanvasChat({ entries: [], scene: { boards: [], elements: [] }, canCollaborateAgent: true, isPublicReview: false }), true);
  assert.equal(shouldShowEmptyCanvasChat({ entries: [{ id: 's-1' }], scene: { boards: [], elements: [] }, canCollaborateAgent: true, isPublicReview: false }), true);

  // 2) 有任意画板（含 building 占位板）或元素即退场
  assert.equal(shouldShowEmptyCanvasChat({ entries: [{ id: 's-1' }], scene: { boards: [{ id: 'b-1', status: 'building' }], elements: [] }, canCollaborateAgent: true, isPublicReview: false }), false);
  assert.equal(shouldShowEmptyCanvasChat({ entries: [{ id: 's-1' }], scene: { boards: [], elements: [{ id: 'e-1' }] }, canCollaborateAgent: true, isPublicReview: false }), false);

  // 3) 公网只读 / 无协作权限严禁展示
  assert.equal(shouldShowEmptyCanvasChat({ entries: [], scene: { boards: [], elements: [] }, canCollaborateAgent: false, isPublicReview: false }), false);
  assert.equal(shouldShowEmptyCanvasChat({ entries: [], scene: { boards: [], elements: [] }, canCollaborateAgent: true, isPublicReview: true }), false);

  // 4) 防双入口打架：suppressEmptySceneEntry=true 时 measureDomAnchor 不返回 EMPTY_SCENE 锚点
  assert.equal(measureDomAnchor({
    currentSceneId: 's-1',
    sceneBoards: [],
    canCollaborateAgent: true,
    suppressEmptySceneEntry: true,
  }), null);
  assert.equal(measureDomAnchor({
    currentSceneId: 's-1',
    sceneBoards: [],
    canCollaborateAgent: true,
    suppressEmptySceneEntry: false,
  })?.kind, 'empty-scene');

  // 5) 复用同一 CompanionCapsule（含发送/选 Agent/语音）渲染居中全局入口；只读模式渲染空
  const html = renderToStaticMarkup(React.createElement(EmptyCanvasChatLanding, {
    visible: true,
    sceneId: 's-1',
    sceneTitle: '首页',
    canCollaborateAgent: true,
    isPublicReview: false,
    voice: { availability: { visible: true }, state: { phase: 'idle' } },
    store,
  }));
  assert.match(html, /data-testid="empty-canvas-chat-landing"/);
  assert.match(html, /data-testid="companion-entry-composer"/);
  assert.match(html, /data-testid="companion-agent-trigger"/);
  assert.match(html, /data-testid="companion-capsule-input"/);
  assert.match(html, /data-testid="companion-voice-trigger"/);
  assert.match(html, /data-testid="companion-composer-send"/);
  assert.match(html, /class="[^"]*companion-capsule-icon-btn[^"]*"/);
  assert.match(html, /class="companion-capsule-actions"/);

  const readonlyHtml = renderToStaticMarkup(React.createElement(EmptyCanvasChatLanding, {
    visible: true,
    sceneId: 's-1',
    canCollaborateAgent: false,
    isPublicReview: true,
    store,
  }));
  assert.equal(readonlyHtml, '');
});

test('[业务] #241 胶囊态与会话卡共享原生语义 CompanionContextDrawer 默认收起并渲染样式改动与已选能力 Token', async () => {
  const { CompanionCapsule } = await loadBundledModule('src/agents/companion-capsule.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { CompanionSessionCard } = await loadBundledModule('src/agents/companion-session-card.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { CompanionContextDrawer } = await loadBundledModule('src/ui/companion-composer.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const store = createCompanionStreamStore();
  const styleDiffs = [{ label: '圆角', before: '8px', after: '16px' }];

  const capsuleHtml = renderToStaticMarkup(React.createElement(CompanionCapsule, {
    text: '',
    styleDiffs,
    selectedSkills: ['design-review'],
    selectedMcps: ['figma'],
    onUndoPendingStyles: () => {},
  }));
  const cardHtml = renderToStaticMarkup(React.createElement(CompanionSessionCard, {
    sceneId: 's-1',
    styleDiffs,
    selectedSkills: ['design-review'],
    selectedMcps: ['figma'],
    onSendFollowUp: () => {},
    onUndoPendingStyles: () => {},
    store,
  }));

  // 两者均默认收起且通过统一 CompanionContextDrawer 输出相同结构（无 ChatComposerDrawer 套壳）
  for (const html of [capsuleHtml, cardHtml]) {
    assert.match(html, /class="companion-context-drawer /);
    assert.match(html, /data-collapsed="true"/);
    assert.match(html, /aria-expanded="false"/);
    assert.match(html, /aria-controls="[^"]+"/);
    assert.match(html, /inert=""/);
    assert.doesNotMatch(html, /astryx-chat-composer-drawer/);
    assert.match(html, /data-testid="companion-style-diffs"/);
    assert.match(html, /圆角: 8px → 16px/);
    assert.match(html, /\/design-review/);
    assert.match(html, /MCP: figma/);
    assert.doesNotMatch(html, /companion-style-diff-before/);
    assert.doesNotMatch(html, /companion-active-chip"/);
  }
  assert.match(capsuleHtml, /data-testid="companion-style-summary"/);
  assert.match(capsuleHtml, /data-testid="companion-active-chips"/);
  assert.match(cardHtml, /data-testid="companion-card-context-drawer"/);
  assert.match(cardHtml, /data-testid="companion-card-active-chips"/);

  // 验证展开/收起（点击与 Enter / Space 键盘触发）及移除 Skill / MCP / 撤销样式回调
  const collapseChanges = [];
  const removedSkills = [];
  const removedMcps = [];
  let undoCount = 0;
  let capturedToggle = null;
  let capturedRemoveSkill = null;
  let capturedRemoveMcp = null;
  let capturedUndo = null;
  function DrawerProbe(props) {
    const tree = CompanionContextDrawer(props);
    capturedToggle = findElementInTree(tree, el => el?.props?.className === 'companion-context-drawer-toggle');
    capturedRemoveSkill = findElementInTree(tree, el => el?.props?.label === '/design-review');
    capturedRemoveMcp = findElementInTree(tree, el => el?.props?.label === 'MCP: figma');
    capturedUndo = findElementInTree(tree, el => el?.props?.['data-testid'] === 'companion-style-undo');
    return tree;
  }
  const expandedHtml = renderToStaticMarkup(React.createElement(DrawerProbe, {
    styleDiffs,
    selectedSkills: ['design-review'],
    selectedMcps: ['figma'],
    isCollapsed: false,
    onCollapsedChange: next => collapseChanges.push(next),
    onRemoveSkill: id => removedSkills.push(id),
    onRemoveMcp: id => removedMcps.push(id),
    onUndoPendingStyles: () => { undoCount += 1; },
  }));
  assert.match(expandedHtml, /aria-expanded="true"/);
  assert.doesNotMatch(expandedHtml, /data-collapsed="true"/);
  assert.doesNotMatch(expandedHtml, /inert=""/);
  assert.ok(capturedToggle);
  capturedToggle.props.onClick();
  let prevented = 0;
  capturedToggle.props.onKeyDown({ key: 'Enter', preventDefault: () => { prevented += 1; } });
  capturedToggle.props.onKeyDown({ key: ' ', preventDefault: () => { prevented += 1; } });
  assert.deepEqual(collapseChanges, [true, true, true]);
  assert.equal(prevented, 2);
  capturedRemoveSkill.props.onRemove();
  capturedRemoveMcp.props.onRemove();
  capturedUndo.props.onRemove();
  assert.deepEqual(removedSkills, ['design-review']);
  assert.deepEqual(removedMcps, ['figma']);
  assert.equal(undoCount, 1);
});

test('[业务] 空画布双空态叠加回归：EmptyCanvasChatLanding 与 Canvas 内置 EmptyState 互斥', async () => {
  const { EmptyCanvasChatLanding } = await loadBundledModule('src/agents/empty-canvas-chat.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const emptyOverview = { id: ':overview', boards: [], captions: [], elements: [] };
  const store = createCompanionStreamStore();

  // 可协作场景：showEmptyCanvasChat=true，渲染 EmptyCanvasChatLanding，同时 Workspace 将其作为 suppressEmptyState 传入 Canvas
  const showLanding = shouldShowEmptyCanvasChat({ entries: [], scene: emptyOverview, canCollaborateAgent: true, isPublicReview: false });
  assert.equal(showLanding, true);
  const landingHtml = renderToStaticMarkup(React.createElement(EmptyCanvasChatLanding, {
    visible: showLanding,
    sceneId: emptyOverview.id,
    sceneTitle: '全部',
    canCollaborateAgent: true,
    isPublicReview: false,
    store,
  }));
  assert.match(landingHtml, /data-testid="empty-canvas-chat-landing"/);

  // 公网只读场景：showEmptyCanvasChat=false，不渲染 EmptyCanvasChatLanding，保留 Canvas 内置空态
  const hideLanding = shouldShowEmptyCanvasChat({ entries: [], scene: emptyOverview, canCollaborateAgent: false, isPublicReview: true });
  assert.equal(hideLanding, false);
  const readonlyHtml = renderToStaticMarkup(React.createElement(EmptyCanvasChatLanding, {
    visible: hideLanding,
    sceneId: emptyOverview.id,
    canCollaborateAgent: false,
    isPublicReview: true,
    store,
  }));
  assert.equal(readonlyHtml, '');
});
