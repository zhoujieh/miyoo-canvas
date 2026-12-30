import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  buildCategoryCounts,
  clearComponentRecommendation,
  computeCategoryScrollFade,
  computeCategoryScrollTarget,
  readComponentLibraryHidden,
  readComponentRecommendation,
  resolveComponentPreviewImageSrc,
  resolveSafeComponentPreviewUrl,
  sanitizeComponentDocMarkdown,
  shouldShowComponentLibraryEntry,
  tokenizeInlineComponentChips,
  writeComponentLibraryHidden,
  writeComponentRecommendation,
} from '../../src/component-library/component-library-model.mjs';
import { createCompanionStreamStore } from '../../src/agents/companion-stream-store.mjs';
import { ESCAPE_PRIORITIES, createWorkspaceStore } from '../../src/workspace/workspace-store.mjs';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: key => map.delete(key),
  };
}

const SAMPLE_LIBRARY = {
  schemaVersion: 1,
  revision: 2,
  source: { name: 'MiYoo 基准组件库', version: '2.1.0', standard: 'Design V2', updatedAt: '2026-12-28T10:00:00.000Z' },
  categories: [
    { id: 'base', label: '基础', order: 1 },
    { id: 'form', label: '表单', order: 2 },
  ],
  components: [
    {
      id: 'button',
      name: 'Button',
      zhName: '按钮',
      category: 'base',
      summary: '触发页面主次操作',
      sourceFile: 'src/Button.tsx',
      previewUrl: 'https://demo.example.com/button',
      previewImages: [
        { label: '默认态', url: './assets/button-default.png' },
        { label: '禁用态', url: 'https://cdn.example.com/button-disabled.png' },
      ],
      whenToUse: ['提交表单', '触发明确动作'],
      whenNotToUse: ['纯页面跳转链接'],
      props: [{ name: 'variant', type: 'primary | secondary', defaultValue: 'primary', description: '视觉层级' }],
      usageExample: '<Button variant="primary" label="保存" />',
      usageNotes: '同一操作区最多一个主按钮',
      rules: [{ id: 'r1', severity: 'error', summary: '严禁无文字无 aria-label 的纯图标按钮' }],
    },
    {
      id: 'text-input',
      name: 'TextInput',
      zhName: '文本框',
      category: 'form',
      summary: '单行文本录入',
      whenToUse: ['姓名或标题录入'],
      whenNotToUse: ['多行长文本'],
    },
  ],
};

test('component-library model: 隐藏态、sessionStorage 推荐缓存、分类计数与内联芯片匹配', () => {
  const storage = createMemoryStorage();
  const sess = createMemoryStorage();

  assert.equal(readComponentLibraryHidden(storage, 'proj-a'), false);
  assert.equal(shouldShowComponentLibraryEntry({ isPublicReview: false, hidden: false, hasContent: false }), true);
  writeComponentLibraryHidden(storage, 'proj-a', true);
  assert.equal(shouldShowComponentLibraryEntry({ isPublicReview: false, hidden: true, hasContent: true }), false);
  assert.equal(shouldShowComponentLibraryEntry({ isPublicReview: true, hidden: false, hasContent: false }), false);
  assert.equal(shouldShowComponentLibraryEntry({ isPublicReview: true, hidden: false, hasContent: true }), true);

  writeComponentRecommendation(sess, 'proj-a', {
    query: '需要一个主操作按钮',
    items: [{ componentId: 'button', reason: '最契合主操作场景' }],
  });
  const loadedRec = readComponentRecommendation(sess, 'proj-a');
  assert.equal(loadedRec.query, '需要一个主操作按钮');
  assert.equal(loadedRec.items[0].componentId, 'button');
  clearComponentRecommendation(sess, 'proj-a');
  assert.equal(readComponentRecommendation(sess, 'proj-a'), null);

  const counts = buildCategoryCounts(SAMPLE_LIBRARY.components, SAMPLE_LIBRARY.categories);
  assert.deepEqual(counts, [
    { id: 'all', label: '全部', count: 2 },
    { id: 'base', label: '基础', count: 1 },
    { id: 'form', label: '表单', count: 1 },
  ]);

  const tokens = tokenizeInlineComponentChips('推荐复用 `Button` 或 `文本框`，不要用 `UnknownBox`', SAMPLE_LIBRARY.components);
  assert.deepEqual(
    tokens.filter(t => t.type === 'chip').map(t => ({ label: t.label, id: t.component.id })),
    [
      { label: 'Button', id: 'button' },
      { label: '文本框', id: 'text-input' },
    ],
  );
});

test('component-library model: P0-2 同源拒绝、CSP 待刷新降级与安全资产路径解析', () => {
  const sameOrigin = resolveSafeComponentPreviewUrl('http://127.0.0.1:4310/demo/button', {
    windowOrigin: 'http://127.0.0.1:4310',
    allowedFrameOrigins: ['http://127.0.0.1:4310'],
  });
  assert.equal(sameOrigin.status, 'same_origin_rejected');
  assert.equal(sameOrigin.url, null);

  const badProto = resolveSafeComponentPreviewUrl('javascript:alert(1)', {
    windowOrigin: 'http://127.0.0.1:4310',
    allowedFrameOrigins: [],
  });
  assert.equal(badProto.status, 'invalid');

  const cspPending = resolveSafeComponentPreviewUrl('https://new-demo.example.com/button', {
    windowOrigin: 'http://127.0.0.1:4310',
    allowedFrameOrigins: ['https://old-demo.example.com:443'],
  });
  assert.equal(cspPending.status, 'csp_pending');
  assert.equal(cspPending.url, 'https://new-demo.example.com/button');

  const ok = resolveSafeComponentPreviewUrl('https://demo.example.com/button', {
    windowOrigin: 'http://127.0.0.1:4310',
    allowedFrameOrigins: ['https://demo.example.com:443'],
  });
  assert.equal(ok.status, 'embeddable');

  assert.equal(
    resolveComponentPreviewImageSrc('./assets/btn.png', { urlBuilder: p => `/p${p}` }),
    '/p/api/component-library/asset?path=assets%2Fbtn.png',
  );
  assert.equal(resolveComponentPreviewImageSrc('assets/../secret.png'), null);
  assert.equal(resolveComponentPreviewImageSrc('data:image/png;base64,abc'), null);
});

test('ComponentDemoFrame: 同源拦截、CSP 降级与安全沙箱 iframe', async () => {
  const { ComponentDemoFrame } = await loadBundledModule('src/component-library/component-demo-frame.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const sameOriginHtml = renderToStaticMarkup(React.createElement(ComponentDemoFrame, {
    component: { name: 'Button', previewUrl: 'http://127.0.0.1:4310/internal', previewImages: [] },
    windowOrigin: 'http://127.0.0.1:4310',
    allowedFrameOrigins: ['http://127.0.0.1:4310'],
  }));
  assert.match(sameOriginHtml, /comp-lib-preview-same-origin-warning/);
  assert.doesNotMatch(sameOriginHtml, /<iframe/);

  const cspPendingHtml = renderToStaticMarkup(React.createElement(ComponentDemoFrame, {
    component: SAMPLE_LIBRARY.components[0],
    windowOrigin: 'http://127.0.0.1:4310',
    allowedFrameOrigins: [],
  }));
  assert.match(cspPendingHtml, /comp-lib-preview-csp-notice/);
  assert.match(cspPendingHtml, /comp-lib-preview-gallery/);
  assert.doesNotMatch(cspPendingHtml, /<iframe/);

  const embedHtml = renderToStaticMarkup(React.createElement(ComponentDemoFrame, {
    component: SAMPLE_LIBRARY.components[0],
    windowOrigin: 'http://127.0.0.1:4310',
    allowedFrameOrigins: ['https://demo.example.com:443'],
  }));
  assert.match(embedHtml, /comp-lib-preview-iframe/);
  assert.match(embedHtml, /referrerPolicy="no-referrer"|referrerpolicy="no-referrer"/i);
  assert.match(embedHtml, /sandbox="allow-scripts allow-same-origin"/);
  assert.doesNotMatch(embedHtml, /allow-top-navigation|allow-popups-to-escape-sandbox/);

  // 无预览地址、无样图、无提示时直接返回 null，不渲染空占位卡
  const emptyPreviewHtml = renderToStaticMarkup(React.createElement(ComponentDemoFrame, {
    component: { name: 'Divider', previewImages: [] },
    windowOrigin: 'http://127.0.0.1:4310',
    allowedFrameOrigins: [],
  }));
  assert.equal(emptyPreviewHtml, '');
});

test('ComponentLibraryPane: 空态、目录态（含推荐条）与详情态渲染', async () => {
  const { ComponentLibraryPane } = await loadBundledModule('src/component-library/component-library-pane.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { ComponentLibraryDetail } = await loadBundledModule('src/component-library/component-library-detail.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  // 空态（本地协作态含 2 个快捷按钮 + 底部悬浮 dock）
  const emptyHtml = renderToStaticMarkup(React.createElement(ComponentLibraryPane, {
    library: null,
    canCollaborateAgent: true,
    isPublicReview: false,
  }));
  assert.match(emptyHtml, /data-view="empty"/);
  assert.match(emptyHtml, /comp-lib-empty-sync-btn/);
  assert.match(emptyHtml, /comp-lib-empty-bind-btn/);
  assert.match(emptyHtml, /pane-companion-dock-@pane:component-library/);

  // 目录态（含 AI 选型推荐高亮条 + 2 张卡 + 无搜索框 + 公网隐藏底部 dock）
  const catalogHtml = renderToStaticMarkup(React.createElement(ComponentLibraryPane, {
    library: SAMPLE_LIBRARY,
    recommendation: { query: '主按钮', items: [{ componentId: 'button', reason: '主操作推荐' }] },
    canCollaborateAgent: true,
    isPublicReview: true,
  }));
  assert.match(catalogHtml, /data-view="catalog"/);
  assert.match(catalogHtml, /comp-lib-rec-banner/);
  assert.match(catalogHtml, /comp-lib-card-button/);
  assert.match(catalogHtml, /comp-lib-card-text-input/);
  assert.doesNotMatch(catalogHtml, /<input[^>]*type="search"/);
  assert.doesNotMatch(catalogHtml, /pane-companion-dock-@pane:component-library/);

  // 详情态（有预览内容）：预览优先全高铺满，不渲染 comp-lib-doc-section 与重复标题/外框
  const previewDetailHtml = renderToStaticMarkup(React.createElement(ComponentLibraryDetail, {
    component: SAMPLE_LIBRARY.components[0],
    categories: SAMPLE_LIBRARY.categories,
    allowedFrameOrigins: ['https://demo.example.com:443'],
    onCopyComponent: () => {},
  }));
  assert.match(previewDetailHtml, /data-detail-mode="preview"/);
  assert.match(previewDetailHtml, /comp-lib-detail--preview/);
  assert.match(previewDetailHtml, /comp-lib-back-btn/);
  assert.match(previewDetailHtml, /comp-lib-detail-more-btn/);
  assert.match(previewDetailHtml, /comp-lib-copy-summary-btn/);
  assert.doesNotMatch(previewDetailHtml, /data-variant="primary"[^>]*data-testid="comp-lib-copy-summary-btn"|data-testid="comp-lib-copy-summary-btn"[^>]*data-variant="primary"/);
  assert.doesNotMatch(previewDetailHtml, /comp-lib-open-demo-btn/);
  assert.match(previewDetailHtml, /data-testid="comp-lib-guidelines"/);
  assert.match(previewDetailHtml, /data-testid="component-demo-frame" data-full-height="true"/);
  assert.match(previewDetailHtml, /comp-lib-iframe-wrap--full/);
  assert.match(previewDetailHtml, /comp-lib-preview-iframe/);
  assert.doesNotMatch(previewDetailHtml, /side-pane-section-title">预览/);
  assert.doesNotMatch(previewDetailHtml, /side-pane-card comp-lib-preview/);
  assert.doesNotMatch(previewDetailHtml, /comp-lib-doc-section/);

  // 详情态（无预览内容且无仓内文档）：自动退化纯 Markdown 兜底直出
  const docOnlyComponent = {
    ...SAMPLE_LIBRARY.components[0],
    previewUrl: undefined,
    previewDemos: undefined,
    previewImages: undefined,
  };
  const detailHtml = renderToStaticMarkup(React.createElement(ComponentLibraryDetail, {
    component: docOnlyComponent,
    categories: SAMPLE_LIBRARY.categories,
    allowedFrameOrigins: [],
    onCopyComponent: () => {},
  }));
  assert.match(detailHtml, /data-detail-mode="doc"/);
  assert.match(detailHtml, /comp-lib-back-btn/);
  assert.doesNotMatch(detailHtml, /component-demo-frame/);
  assert.doesNotMatch(detailHtml, /comp-lib-copy-split/);
  assert.doesNotMatch(detailHtml, /comp-lib-copy-menu-btn/);
  assert.match(detailHtml, /comp-lib-copy-summary-btn/);
  assert.match(detailHtml, /复制给 Agent/);
  assert.doesNotMatch(detailHtml, /comp-lib-detail-titles/);
  assert.doesNotMatch(detailHtml, /comp-lib-decision-grid/);
  assert.doesNotMatch(detailHtml, /用法与规范/);
  assert.doesNotMatch(detailHtml, /class="[^"]*side-pane-card[^"]*comp-lib-doc/);
  assert.doesNotMatch(detailHtml, /comp-lib-doc-box/);
  assert.doesNotMatch(detailHtml, /comp-lib-props-section/);
  assert.doesNotMatch(detailHtml, /comp-lib-example-section/);
  assert.match(detailHtml, /class="side-pane-markdown comp-lib-doc-plain" data-testid="comp-lib-doc-section" data-doc-source="fallback"/);
  assert.match(detailHtml, /按钮 · Button/);
  assert.match(detailHtml, /适用场景/);
  assert.match(detailHtml, /不适用/);
  assert.match(detailHtml, /关键约束/);
  assert.match(detailHtml, /Props/);
  assert.match(detailHtml, /代码示例/);

  // 详情态（无预览 + 有仓内 Markdown 文档）：直接渲染仓内文档，不重复叠渲染外层 rules/props/usageExample/usageNotes
  const repoDocHtml = renderToStaticMarkup(React.createElement(ComponentLibraryDetail, {
    component: docOnlyComponent,
    categories: SAMPLE_LIBRARY.categories,
    allowedFrameOrigins: [],
    docState: { componentId: 'button', loading: false, error: null, content: '# Button 仓内原文档\n\n仅此一份正文' },
    onCopyComponent: () => {},
  }));
  assert.match(repoDocHtml, /data-detail-mode="doc"/);
  assert.doesNotMatch(repoDocHtml, /comp-lib-detail-titles/);
  assert.doesNotMatch(repoDocHtml, /comp-lib-decision-grid/);
  assert.doesNotMatch(repoDocHtml, /用法与规范/);
  assert.doesNotMatch(repoDocHtml, /class="[^"]*side-pane-card[^"]*comp-lib-doc/);
  assert.doesNotMatch(repoDocHtml, /comp-lib-doc-box/);
  assert.match(repoDocHtml, /class="side-pane-markdown comp-lib-doc-plain" data-testid="comp-lib-doc-section" data-doc-source="repo"/);
  assert.match(repoDocHtml, /Button 仓内原文档/);
  assert.match(repoDocHtml, /仅此一份正文/);
  assert.doesNotMatch(repoDocHtml, /同一操作区最多一个主按钮/);
  assert.doesNotMatch(repoDocHtml, /严禁无文字无 aria-label 的纯图标按钮/);

  // 无预览内容时不渲染废占位卡，外链入口退回顶栏
  const sparseDetailHtml = renderToStaticMarkup(React.createElement(ComponentLibraryDetail, {
    component: {
      id: 'divider',
      name: 'Divider',
      zhName: '分隔线',
      category: 'base',
      summary: '内容区块分隔',
      docUrl: 'https://docs.example.com/divider',
      whenToUse: ['同级模块分隔'],
      whenNotToUse: [],
    },
    categories: SAMPLE_LIBRARY.categories,
    allowedFrameOrigins: [],
    onCopyComponent: () => {},
    onOpenReference: () => {},
  }));
  assert.match(sparseDetailHtml, /data-detail-mode="doc"/);
  assert.doesNotMatch(sparseDetailHtml, /component-demo-frame/);
  assert.doesNotMatch(sparseDetailHtml, /comp-lib-preview-placeholder/);
  assert.doesNotMatch(sparseDetailHtml, /暂未补充/);
  assert.doesNotMatch(sparseDetailHtml, /暂未配置/);
  assert.doesNotMatch(sparseDetailHtml, /comp-lib-decision-grid/);
  assert.match(sparseDetailHtml, /comp-lib-detail-more-btn/);
  assert.doesNotMatch(sparseDetailHtml, /comp-lib-open-doc-btn/);
  assert.match(sparseDetailHtml, /同级模块分隔/);
});

test('Phase 4: 语音作用域隔离、ESCAPE_PRIORITIES.PANE_COMPANION、虚拟桶流隔离与 RequirementBoardPane 底部 dock', async () => {
  const { isVoiceResultForPane, paneVoiceCapturePrefix } = await loadBundledModule('src/agents/pane-companion-dock.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { RequirementBoardPane } = await loadBundledModule('src/requirement-board/requirement-board-pane.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  // Escape 优先级：PANE_COMPANION (15) 介于 COMPANION (10) 与 REVIEW (20) 之间
  assert.equal(ESCAPE_PRIORITIES.PANE_COMPANION, 15);
  assert.ok(ESCAPE_PRIORITIES.PANE_COMPANION > ESCAPE_PRIORITIES.COMPANION);
  assert.ok(ESCAPE_PRIORITIES.PANE_COMPANION < ESCAPE_PRIORITIES.REVIEW);

  // paneContexts 与 reqBoardContext 兼容别名
  const wsStore = createWorkspaceStore('test-scope');
  wsStore.setReqBoardContext({ agents: [{ agentId: 'a1' }], targetAgent: null, selectedBot: null, launchState: null, current: null, voice: null, promptVoiceResult: null, onSelectBot: undefined, onSelectSession: undefined, onConfirmLaunch: null, onSubmitPrompt: undefined });
  assert.equal(wsStore.getPaneContext('requirement-board')?.agents[0]?.agentId, 'a1');
  assert.equal(wsStore.getReqBoardContext()?.agents[0]?.agentId, 'a1');

  // 语音 captureId 严格隔离
  const compPrefix = paneVoiceCapturePrefix('@pane:component-library');
  assert.equal(isVoiceResultForPane({ nonce: 1, captureId: `${compPrefix}123`, text: 'hi' }, '@pane:component-library'), true);
  assert.equal(isVoiceResultForPane({ nonce: 1, captureId: `${compPrefix}123`, text: 'hi' }, '@pane:requirement-board'), false);
  assert.equal(isVoiceResultForPane({ nonce: 1, captureId: 'companion:composer:123', text: 'hi' }, '@pane:component-library'), false);

  // CompanionStreamStore 虚拟桶 @pane:* 接收事件不串画板
  /** @type {string[]} */
  const requestedUrls = [];
  const streamStore = createCompanionStreamStore({
    fetchImpl: async url => {
      requestedUrls.push(String(url));
      return { ok: true, json: async () => ({ ok: true, turns: [] }) };
    },
    urlBuilder: p => p,
    headerBuilder: h => h,
  });
  await streamStore.loadSceneThreads({
    sceneId: '@pane:component-library',
    sceneGroupId: '@pane:component-library',
    anchorId: '@pane:component-library',
  });
  assert.match(requestedUrls[0], /sceneGroupId=%40pane%3Acomponent-library/);

  streamStore.applyThreadStreamEvent({
    sceneGroupId: '@pane:component-library',
    anchorId: '@pane:component-library',
    turnId: 'turn_pane_1',
    text: '试试 `Button`',
    status: 'replied',
  });
  streamStore.applyThreadStreamEvent({
    sceneGroupId: ':overview',
    turnId: 'turn_canvas_1',
    text: '画布回复',
    status: 'replied',
  });
  assert.equal(streamStore.getSnapshot().turnsByScene['@pane:component-library'][0].turnId, 'turn_pane_1');
  assert.equal(streamStore.getSnapshot().turnsByScene[':overview'][0].turnId, 'turn_canvas_1');

  // RequirementBoardPane 有内容态挂载底部悬浮 dock，公网态不挂载
  const boardContentHtml = renderToStaticMarkup(React.createElement(RequirementBoardPane, {
    board: { title: '迭代看板', overview: { summary: '概览' } },
    metrics: { snapshots: [], updatedAt: null },
    canCollaborateAgent: true,
    isPublicReview: false,
  }));
  assert.match(boardContentHtml, /pane-companion-dock-@pane:requirement-board/);
  assert.match(boardContentHtml, /req-board-shell--with-dock/);

  const boardPublicHtml = renderToStaticMarkup(React.createElement(RequirementBoardPane, {
    board: { title: '迭代看板', overview: { summary: '概览' } },
    metrics: { snapshots: [], updatedAt: null },
    canCollaborateAgent: true,
    isPublicReview: true,
  }));
  assert.doesNotMatch(boardPublicHtml, /pane-companion-dock-@pane:requirement-board/);
});

test('CompanionCapsule alwaysMultiline 与 PaneCompanionDock 透传（#283）', async () => {
  const { CompanionCapsule } = await loadBundledModule('src/agents/companion-capsule.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const alwaysMultiEmptyHtml = renderToStaticMarkup(React.createElement(CompanionCapsule, {
    text: '',
    alwaysMultiline: true,
    canSubmit: false,
    voice: { availability: { visible: true }, state: { phase: 'idle' } },
  }));
  assert.match(alwaysMultiEmptyHtml, /data-testid="companion-entry-composer"[^>]*data-multiline="true"/);
  assert.match(alwaysMultiEmptyHtml, /data-testid="companion-capsule-body"[^>]*data-layout="multiline"/);

  const defaultEmptyHtml = renderToStaticMarkup(React.createElement(CompanionCapsule, {
    text: '',
    canSubmit: false,
    voice: { availability: { visible: true }, state: { phase: 'idle' } },
  }));
  assert.match(defaultEmptyHtml, /data-testid="companion-capsule-body"[^>]*data-layout="single"/);
  assert.doesNotMatch(defaultEmptyHtml, /data-multiline="true"/);

  const { PaneCompanionDock } = await loadBundledModule('src/agents/pane-companion-dock.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const dockHtml = renderToStaticMarkup(React.createElement(PaneCompanionDock, {
    threadKey: '@pane:component-library',
    title: '组件库',
    placeholder: '描述需求',
    canCollaborateAgent: true,
    isPublicReview: false,
  }));
  assert.match(dockHtml, /data-testid="companion-entry-composer"[^>]*data-multiline="true"/);
  assert.match(dockHtml, /data-testid="companion-capsule-body"[^>]*data-layout="multiline"/);
});

test('PaneCompanionDock (#292): 选中 Bot 时直接提交与 onSelectBot 消费 pending 均传 targetBotId 而非 targetAgentId', async () => {
  const { resolvePaneDockSubmitTarget } = await loadBundledModule('src/agents/pane-companion-dock.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const BOT_ID = '36ca9738-6d26-4889-b010-55084598b9a2';
  const botDisplay = { kind: 'bot', agentId: BOT_ID, botId: BOT_ID, name: 'WEGO' };

  // 1) 直接提交已选中 Bot → targetBotId 为 Bot UUID，targetAgentId 为 null
  assert.deepEqual(
    resolvePaneDockSubmitTarget({ activeSelectedBot: botDisplay, effectiveTargetAgent: botDisplay }),
    { targetAgentId: null, targetBotId: BOT_ID },
  );

  // 2) onSelectBot 消费 pending 提交 → targetBotId 为 Bot UUID，targetAgentId 为 null
  assert.deepEqual(
    resolvePaneDockSubmitTarget({ options: { targetBotId: BOT_ID }, effectiveTargetAgent: { kind: 'session', agentId: 'sess-1' } }),
    { targetAgentId: null, targetBotId: BOT_ID },
  );

  // 3) 选中普通会话或新启动会话 → targetAgentId 为会话 ID，targetBotId 为 null
  assert.deepEqual(
    resolvePaneDockSubmitTarget({ launchedAgentId: 'agent-launched-1', activeSelectedBot: botDisplay }),
    { targetAgentId: 'agent-launched-1', targetBotId: null },
  );
  assert.deepEqual(
    resolvePaneDockSubmitTarget({ options: { targetAgentId: 'agent-sess-1' }, activeSelectedBot: botDisplay }),
    { targetAgentId: 'agent-sess-1', targetBotId: null },
  );
  assert.deepEqual(
    resolvePaneDockSubmitTarget({ activeSelectedBot: null, effectiveTargetAgent: { kind: 'session', agentId: 'agent-sess-2' } }),
    { targetAgentId: 'agent-sess-2', targetBotId: null },
  );

  // 4) effectiveTargetAgent 为 kind: 'bot'（即使未显式传 activeSelectedBot）也走 targetBotId
  assert.deepEqual(
    resolvePaneDockSubmitTarget({ activeSelectedBot: null, effectiveTargetAgent: botDisplay }),
    { targetAgentId: null, targetBotId: BOT_ID },
  );
});

test('PaneCompanionDock (#320): 展开卡无重复输入框、running 无首包提示正在等待回复', async () => {
  const { extractToolCalls, resolveTurnPresentation } = await import('../../src/agents/companion-session-card-model.mjs');
  assert.equal(resolveTurnPresentation({ turnId: 'turn_pane_wait', status: 'running', replyExcerpt: '' }, { status: 'running', text: '' }).status, 'sending');
  assert.equal(resolveTurnPresentation({ turnId: 'turn_pane_wait', status: 'replied', replyExcerpt: '已完成' }, { status: 'replied', text: '已完成' }).status, 'delivered');
  const pendingCalls = extractToolCalls(
    { turnId: 'turn_pane_wait', status: 'running', messages: [{ role: 'user', kind: 'message', text: '绑定组件库' }], replyExcerpt: '' },
    { status: 'running', text: '' },
  );
  assert.equal(pendingCalls.length, 1);
  assert.equal(pendingCalls[0].key, 'pending-reply-turn_pane_wait');
  assert.equal(pendingCalls[0].name, '正在等待回复…');
  assert.equal(pendingCalls[0].status, 'running');

  // 有真实工具调用、流式文本或终态时自动清除
  assert.deepEqual(
    extractToolCalls(
      { turnId: 'turn_pane_wait', status: 'replied', replyExcerpt: '已完成' },
      { status: 'replied', text: '已完成' },
    ),
    [],
  );
  assert.deepEqual(
    extractToolCalls(
      { turnId: 'turn_pane_wait', status: 'running', replyExcerpt: '' },
      { status: 'streaming', text: '收到' },
    ),
    [],
  );
  const withRealTool = extractToolCalls(
    { turnId: 'turn_pane_wait', status: 'running', messages: [{ kind: 'tool', id: 't1', name: 'read', status: 'running' }] },
    { status: 'running', text: '' },
  );
  assert.equal(withRealTool.length, 1);
  assert.equal(withRealTool[0].key, 't1');

  // 展开态仅底部胶囊渲染 1 个 <textarea>，展开卡内部 0 个 <textarea>
  const { PaneCompanionDock, PaneDockExpandedCard, preloadCompanionSessionCard } = await loadBundledModule('src/agents/pane-companion-dock.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  await preloadCompanionSessionCard();
  const dockHtml = renderToStaticMarkup(React.createElement(PaneCompanionDock, {
    threadKey: '@pane:component-library',
    title: '组件库助手',
    canCollaborateAgent: true,
    isPublicReview: false,
  }));
  assert.equal((dockHtml.match(/<textarea\b/g) ?? []).length, 1, '底部胶囊必须有且仅有 1 个 textarea');

  assert.equal(typeof PaneDockExpandedCard, 'function', '应导出 PaneDockExpandedCard 以校验展开卡零重复输入框');
  const cardStore = createCompanionStreamStore({
    fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, turns: [] }) }),
    urlBuilder: p => p,
    headerBuilder: h => h,
  });
  cardStore.applyThreadStreamEvent({
    sceneGroupId: '@pane:component-library',
    anchorId: '@pane:component-library',
    turnId: 'turn_pane_card_1',
    text: '',
    status: 'running',
  });
  const cardHtml = renderToStaticMarkup(React.createElement(PaneDockExpandedCard, {
    threadKey: '@pane:component-library',
    title: '组件库助手',
    agents: [],
    activeSession: null,
    launchState: null,
    storage: null,
    canCollaborateAgent: true,
    store: cardStore,
    onCollapse: () => {},
  }));
  assert.equal((cardHtml.match(/<textarea\b/g) ?? []).length, 0, '展开卡内不得存在第二个 textarea');
  assert.match(cardHtml, /正在等待回复…/);
});

test('component-library polish (#326): 标本匹配、文档防破图、CSP meta 校验与极简顶栏/预览图标按钮', async () => {
  const { resolveComponentSpecimenKind, ComponentSpecimenThumb } = await loadBundledModule('src/component-library/component-library-specimen.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  assert.equal(resolveComponentSpecimenKind({ id: 'btn', zhName: '按钮' }), 'button');
  assert.equal(resolveComponentSpecimenKind({ id: 'sw', name: 'Switch' }), 'switch');
  assert.equal(resolveComponentSpecimenKind({ id: 'inp', name: 'TextInput' }), 'input');
  assert.equal(resolveComponentSpecimenKind({ id: 'srch', name: 'SearchInput' }), 'input');
  assert.equal(resolveComponentSpecimenKind({ id: 'tg', name: 'Tag' }), 'tag');
  assert.equal(resolveComponentSpecimenKind({ id: 'dlg', name: 'Dialog' }), 'overlay');
  assert.equal(resolveComponentSpecimenKind({ id: 'nav', name: 'NavBar' }), 'navigation');
  assert.equal(resolveComponentSpecimenKind({ id: 'row', name: 'Cell' }), 'list');
  assert.equal(resolveComponentSpecimenKind({ id: 'custom-fb', name: 'WeirdWidget', category: 'feedback' }), 'default');
  assert.equal(resolveComponentSpecimenKind({ id: 'custom-route', name: 'RouteThing', category: 'navigation' }), 'default');

  const specimenHtml = renderToStaticMarkup(React.createElement(ComponentSpecimenThumb, {
    comp: { id: 'btn', name: 'Button', zhName: '按钮' },
  }));
  assert.match(specimenHtml, /aria-hidden="true"/);
  assert.match(specimenHtml, /data-specimen-kind="button"/);
  assert.doesNotMatch(specimenHtml, /<svg\b/i);

  // 文档防破图：剥离飞书临时图、保留正文、重写相对 ./assets 图
  const dirtyMd = [
    '# 按钮规范',
    '',
    '![过期图](https://open.feishu.cn/space/api/box/stream/download/asynccode/?code=abc)',
    '',
    '<img src="https://sample.larkoffice.com/space/api/box/stream/download/asynccode/?code=xyz" alt="bad" />',
    '',
    '![本地图](./assets/btn-state.png)',
    '',
    '正文保持不变',
  ].join('\n');
  const cleanedMd = sanitizeComponentDocMarkdown(dirtyMd, { urlBuilder: p => `/p${p}` });
  assert.doesNotMatch(cleanedMd, /asynccode/);
  assert.doesNotMatch(cleanedMd, /<img\b/i);
  assert.match(cleanedMd, /!\[本地图\]\(\/p\/api\/component-library\/asset\?path=assets%2Fbtn-state\.png\)/);
  assert.match(cleanedMd, /# 按钮规范/);
  assert.match(cleanedMd, /正文保持不变/);

  // CSP meta 校验：documentFrameSources 含 https: 免刷新 embeddable；新本地 http 端口返回 csp_pending；同源仍拦截
  assert.equal(
    resolveSafeComponentPreviewUrl('https://hot-demo.example.com/btn', {
      windowOrigin: 'http://127.0.0.1:4310',
      allowedFrameOrigins: ['https://hot-demo.example.com:443'],
      documentFrameSources: ['https:'],
    }).status,
    'embeddable',
  );
  assert.equal(
    resolveSafeComponentPreviewUrl('http://127.0.0.1:9999/btn', {
      windowOrigin: 'http://127.0.0.1:4310',
      allowedFrameOrigins: ['http://127.0.0.1:9999'],
      documentFrameSources: ['https:'],
    }).status,
    'csp_pending',
  );
  assert.equal(
    resolveSafeComponentPreviewUrl('http://127.0.0.1:4310/internal', {
      windowOrigin: 'http://127.0.0.1:4310',
      allowedFrameOrigins: ['http://127.0.0.1:4310'],
      documentFrameSources: ['http:', 'https:'],
    }).status,
    'same_origin_rejected',
  );

  // 已移除冗余顶栏与右上角同步下拉菜单；有内容时预览区渲染 2 个图标按钮 + csp_pending 一键刷新按钮
  const { ComponentLibraryPane } = await loadBundledModule('src/component-library/component-library-pane.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const headerHtml = renderToStaticMarkup(React.createElement(ComponentLibraryPane, {
    library: SAMPLE_LIBRARY,
    canCollaborateAgent: true,
    isPublicReview: false,
  }));
  assert.doesNotMatch(headerHtml, /comp-lib-header/);
  assert.doesNotMatch(headerHtml, /comp-lib-title/);
  assert.doesNotMatch(headerHtml, /comp-lib-sync-btn/);
  assert.doesNotMatch(headerHtml, /唯一基准/);
  assert.doesNotMatch(headerHtml, /comp-lib-source-status/);
  assert.doesNotMatch(headerHtml, /comp-lib-meta-row/);

  const { ComponentDemoFrame } = await loadBundledModule('src/component-library/component-demo-frame.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const demoHeadHtml = renderToStaticMarkup(React.createElement(ComponentDemoFrame, {
    component: { ...SAMPLE_LIBRARY.components[0], docUrl: 'https://docs.example.com/button' },
    windowOrigin: 'http://127.0.0.1:4310',
    allowedFrameOrigins: ['https://demo.example.com:443'],
    documentFrameSources: ['http://127.0.0.1:5555'],
    onOpenReference: () => {},
  }));
  assert.match(demoHeadHtml, /comp-lib-open-doc-btn/);
  assert.match(demoHeadHtml, /comp-lib-open-demo-btn/);
  assert.match(demoHeadHtml, /comp-lib-reload-preview-btn/);
  assert.equal((demoHeadHtml.match(/class="[^"]*ui-icon-button/g) ?? []).length, 2);
});

test('component-library: 12 种极简低对比几何封面零 svg 零边框零彩色零文字 + 分类条滚动计算', async () => {
  const { resolveComponentSpecimenKind, ComponentSpecimenThumb } = await loadBundledModule('src/component-library/component-library-specimen.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const allCases = [
    [{ id: 'b', name: 'Button', zhName: '按钮' }, 'button'],
    [{ id: 'sw', name: 'Switch', zhName: '开关' }, 'switch'],
    [{ id: 'in', name: 'SearchInput', zhName: '搜索' }, 'input'],
    [{ id: 'sl', name: 'DatePicker', zhName: '选择' }, 'select'],
    [{ id: 'tg', name: 'Tag', zhName: '徽标' }, 'tag'],
    [{ id: 'md', name: 'Image', zhName: '图片' }, 'media'],
    [{ id: 'ty', name: 'Typography', zhName: '字体' }, 'typography'],
    [{ id: 'nv', name: 'Tabs', zhName: '导航' }, 'navigation'],
    [{ id: 'ov', name: 'Dialog', zhName: '弹窗' }, 'overlay'],
    [{ id: 'fb', name: 'Toast', zhName: '加载' }, 'feedback'],
    [{ id: 'ls', name: 'Cell', zhName: '列表' }, 'list'],
    [{ id: 'biz', name: 'ShopOrderSummary', zhName: '订单概览', category: 'feedback' }, 'default'],
  ];
  assert.equal(allCases.length, 12);
  // 边界防误伤：ActionBar / ActionSheet / 标签页 分别落入 navigation / overlay / navigation
  assert.equal(resolveComponentSpecimenKind({ id: 'ab', name: 'ActionBar' }), 'navigation');
  assert.equal(resolveComponentSpecimenKind({ id: 'as', name: 'ActionSheet' }), 'overlay');
  assert.equal(resolveComponentSpecimenKind({ id: 'tp', name: 'TabPane', zhName: '标签页' }), 'navigation');
  assert.equal(resolveComponentSpecimenKind(null), 'default');
  assert.equal(resolveComponentSpecimenKind({ id: 'unknown', name: 'CustomBizWidget', category: 'layout' }), 'default');

  for (const [comp, expected] of allCases) {
    assert.equal(resolveComponentSpecimenKind(comp), expected);
    const html = renderToStaticMarkup(React.createElement(ComponentSpecimenThumb, { comp }));
    assert.match(html, new RegExp(`data-specimen-kind="${expected}"`));
    assert.doesNotMatch(html, /<svg\b/i);
    assert.doesNotMatch(html, /[\u4e00-\u9fa5]/);
    assert.doesNotMatch(html, /--colors-(?!text\b)|border-color|box-shadow/i);
    assert.doesNotMatch(html, /ui-badge|ui-status-dot|ui-button|ui-input|ui-switch|ui-avatar/i);
  }

  // 分类条溢出蒙层 4 态
  assert.deepEqual(computeCategoryScrollFade({ scrollLeft: 0, clientWidth: 400, scrollWidth: 400 }), { fadeLeft: false, fadeRight: false });
  assert.deepEqual(computeCategoryScrollFade({ scrollLeft: 0, clientWidth: 400, scrollWidth: 680 }), { fadeLeft: false, fadeRight: true });
  assert.deepEqual(computeCategoryScrollFade({ scrollLeft: 120, clientWidth: 400, scrollWidth: 680 }), { fadeLeft: true, fadeRight: true });
  assert.deepEqual(computeCategoryScrollFade({ scrollLeft: 280, clientWidth: 400, scrollWidth: 680 }), { fadeLeft: true, fadeRight: false });

  // 选中胶囊滚动目标（居中 / 留白 / 不溢出）
  assert.equal(computeCategoryScrollTarget({ scrollLeft: 0, clientWidth: 400, scrollWidth: 400, itemLeft: 120, itemWidth: 60 }), 0);
  assert.equal(computeCategoryScrollTarget({ scrollLeft: 0, clientWidth: 400, scrollWidth: 800, itemLeft: 100, itemWidth: 60 }), 0);
  assert.equal(computeCategoryScrollTarget({ scrollLeft: 0, clientWidth: 400, scrollWidth: 800, itemLeft: 500, itemWidth: 80 }), 340);
  assert.equal(computeCategoryScrollTarget({ scrollLeft: 0, clientWidth: 400, scrollWidth: 800, itemLeft: 730, itemWidth: 60 }), 400);
});

test('component-library (#344): 组件库图标统一为 Component，不与场景列表 Layers 冲突', async () => {
  const { COMPONENT_LIBRARY_MENU_ITEM, createComponentLibraryPaneDefinition } = await loadBundledModule('src/component-library/register-component-library.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { ComponentLibraryNavEntry } = await loadBundledModule('src/component-library/component-library-entry.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { icons } = await loadBundledModule('src/ui/icons.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  assert.ok(icons.Component, 'icons 注册表应包含 Component');
  assert.equal(COMPONENT_LIBRARY_MENU_ITEM.icon, 'Component');
  assert.equal(createComponentLibraryPaneDefinition({ renderPane: () => null }).icon, 'Component');

  const navHtml = renderToStaticMarkup(React.createElement(ComponentLibraryNavEntry, {
    collapsed: true,
    onOpen: () => {},
  }));
  assert.match(navHtml, /lucide-component/);
  assert.doesNotMatch(navHtml, /lucide-layers/);
});

test('component-library: 单组件多 Demo 合并去重、切换胶囊与 fullHeight 渲染', async () => {
  const { resolveComponentPreviewDemos, resolveComponentPreviewState, ComponentDemoFrame } = await loadBundledModule('src/component-library/component-demo-frame.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const onlySingle = resolveComponentPreviewDemos({ previewUrl: 'https://demo.example.com/btn' });
  assert.deepEqual(onlySingle.map(d => ({ label: d.label, url: d.url })), [{ label: '默认', url: 'https://demo.example.com/btn' }]);

  const mergedDemos = resolveComponentPreviewDemos({
    previewUrl: 'https://demo.example.com/btn',
    previewDemos: [
      { label: '基础', url: 'https://demo.example.com/btn' },
      { label: '禁用', url: 'https://demo.example.com/btn-disabled' },
    ],
  });
  assert.deepEqual(mergedDemos.map(d => ({ label: d.label, url: d.url })), [
    { label: '基础', url: 'https://demo.example.com/btn' },
    { label: '禁用', url: 'https://demo.example.com/btn-disabled' },
  ]);

  const multiComp = {
    name: 'ActionSheet',
    zhName: '操作面板',
    previewDemos: [
      { label: '基础态', url: 'https://demo.example.com/sheet-basic' },
      { label: '带取消', url: 'https://demo.example.com/sheet-cancel' },
    ],
  };
  const state1 = resolveComponentPreviewState(multiComp, {
    windowOrigin: 'http://127.0.0.1:4310',
    allowedFrameOrigins: ['https://demo.example.com:443'],
    activeDemoIndex: 1,
  });
  assert.equal(state1.activeIndex, 1);
  assert.equal(state1.previewCheck?.url, 'https://demo.example.com/sheet-cancel');

  const tabHtml = renderToStaticMarkup(React.createElement(ComponentDemoFrame, {
    component: multiComp,
    windowOrigin: 'http://127.0.0.1:4310',
    allowedFrameOrigins: ['https://demo.example.com:443'],
    fullHeight: true,
    activeDemoIndex: 1,
  }));
  assert.match(tabHtml, /data-testid="comp-lib-demo-tabs"/);
  assert.match(tabHtml, /data-testid="comp-lib-demo-tab-0"/);
  assert.match(tabHtml, /aria-selected="true" data-active="true" data-testid="comp-lib-demo-tab-1"/);
  assert.match(tabHtml, /src="https:\/\/demo\.example\.com\/sheet-cancel"/);
  assert.doesNotMatch(tabHtml, /side-pane-section-title">预览/);
  assert.doesNotMatch(tabHtml, /side-pane-card comp-lib-preview/);
});

