import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { measureDomAnchor } from '../../src/agents/companion-anchor-dom.mjs';
import { createCompanionStreamStore } from '../../src/agents/companion-stream-store.mjs';

test('[业务] #241 空画布全局 Chat 入口：0 场景/空画板唯一居中展示且不与 EMPTY_SCENE 随行球双显，有画板即退场、只读隐藏', async () => {
  const { EmptyCanvasChatLanding, shouldShowEmptyCanvasChat } = await loadBundledModule('src/agents/empty-canvas-chat.jsx', {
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

test('[业务] #241 胶囊态与会话卡共享原生 ChatComposerDrawer 渲染样式改动与已选能力 Token', async () => {
  const { CompanionCapsule } = await loadBundledModule('src/agents/companion-capsule.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { CompanionSessionCard } = await loadBundledModule('src/agents/companion-session-card.jsx', {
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

  // 两者均通过原生 ChatComposerDrawer 输出相同结构（companion-style-diffs + Token 文案）
  for (const html of [capsuleHtml, cardHtml]) {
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
});
