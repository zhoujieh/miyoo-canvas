import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createCompanionSurfaceUiState,
  deriveCompanionAnchorMeta,
  reduceCompanionSurfaceUi,
  resolveCompanionPlaceholder,
  resolveCompanionPortalStyle,
  resolveCompanionSurfaceFlags,
} from '../../src/agents/companion-entry-reducer.mjs';
import {
  buildFreeDraftPinAnchor,
  buildHotwordsContext,
  collectModelEntityIds,
  computeCachedPlaneRect,
  createCompanionWorkspaceUiState,
  reduceCompanionWorkspaceUi,
  resolveSceneBoundAgent,
  resolveSceneEntryTransition,
} from '../../src/agents/companion-workspace-model.mjs';
import {
  createSessionCardUiState,
  extractToolCalls,
  groupItemsByTurnId,
  reduceSessionCardUi,
  resolveCardStyleContext,
  resolveFallbackFocusItems,
  resolveTurnPresentation,
} from '../../src/agents/companion-session-card-model.mjs';
import {
  computeAgentPickerNavModel,
  createAgentPickerUiState,
  reduceAgentPickerUi,
} from '../../src/agents/agent-picker-reducer.mjs';
import { COMPANION_ANCHOR_KINDS, COMPANION_STATES } from '../../src/agents/companion-entry-model.mjs';

test('[纯函数] companion-entry-reducer：草稿同步、能力开关、选择器切换与提交状态流转', () => {
  let state = createCompanionSurfaceUiState({ initialDraftText: '初稿' });
  assert.equal(state.text, '初稿');

  state = reduceCompanionSurfaceUi(state, { type: 'ADD_CAPABILITY', kind: 'skill', id: 'review' });
  state = reduceCompanionSurfaceUi(state, { type: 'ADD_CAPABILITY', kind: 'mcp', id: 'figma' });
  assert.deepEqual(state.selectedSkills, ['review']);
  assert.deepEqual(state.selectedMcps, ['figma']);
  state = reduceCompanionSurfaceUi(state, { type: 'TOGGLE_SKILL', id: 'review' });
  assert.deepEqual(state.selectedSkills, []);

  state = reduceCompanionSurfaceUi(state, { type: 'SET_AGENT_PICKER', open: true, view: 'create' });
  assert.equal(state.agentPickerOpen, true);
  assert.equal(state.agentPickerView, 'create');
  state = reduceCompanionSurfaceUi(state, { type: 'SET_LAUNCH_SELECTION', config: { agent: 'claude' } });
  assert.equal(state.preferSessionTarget, true);
  state = reduceCompanionSurfaceUi(state, { type: 'SET_AGENT_PICKER_VIEW', view: 'sessions' });
  assert.equal(state.pendingLaunchConfig, null);

  state = reduceCompanionSurfaceUi(state, { type: 'SUBMIT_START' });
  assert.equal(state.submitting, true);
  state = reduceCompanionSurfaceUi(state, { type: 'SUBMIT_SUCCEEDED' });
  assert.equal(state.submitting, false);
  assert.equal(state.text, '');

  state = reduceCompanionSurfaceUi(state, { type: 'SYNC_STAGE', nonce: 2, stage: 'composer' });
  assert.equal(state.stageTransition.seq, 1);
  state = reduceCompanionSurfaceUi(state, { type: 'DISMISS_GHOST', seq: 1 });
  assert.equal(state.dismissedGhostSeq, 1);

  const meta = deriveCompanionAnchorMeta({
    anchor: { kind: COMPANION_ANCHOR_KINDS.COMMENT_DRAFT, draftId: 'd1' },
    initialDraftText: 'hello',
  });
  assert.equal(meta.isCommentDraft, true);
  assert.equal(meta.activeDraftId, 'd1');
  assert.equal(meta.resolvedInitialDraftText, 'hello');

  assert.equal(
    resolveCompanionPlaceholder({ anchor: { kind: COMPANION_ANCHOR_KINDS.EMPTY_SCENE } }),
    '描述想生成的页面，回车建板',
  );
  const flags = resolveCompanionSurfaceFlags({
    effectivePhase: COMPANION_STATES.COMPOSER,
    phase: COMPANION_STATES.COMPOSER,
    hasAnchor: true,
    isCommentDraft: false,
    isCameraMoving: false,
  });
  assert.equal(flags.isComposer, true);
  assert.equal(flags.canPossiblyShow, true);
  const style = resolveCompanionPortalStyle({
    roundedX: 10,
    roundedY: 20,
    targetWidth: 368,
    effectiveExpandDir: 'left',
    isCommentDraft: true,
  });
  assert.equal(style.width, '368px');
});

test('[纯函数] companion-workspace-model：UI Reducer、场景归属、实体收集与自由草稿锚点', () => {
  let state = createCompanionWorkspaceUiState();
  state = reduceCompanionWorkspaceUi(state, { type: 'SELECT_BOT', bot: { agentId: 'bot-1' } });
  assert.equal(state.preferSessionTarget, false);
  assert.equal(state.selectedBot.agentId, 'bot-1');
  state = reduceCompanionWorkspaceUi(state, { type: 'SELECT_SESSION_TARGET' });
  assert.equal(state.preferSessionTarget, true);
  assert.equal(state.selectedBot, null);
  state = reduceCompanionWorkspaceUi(state, { type: 'COMMIT_SPACE_PAN_POINT', point: { x: 10, y: 20 } });
  assert.equal(state.layoutVersion, 1);
  assert.deepEqual(state.lastPointerPoint, { x: 10, y: 20 });

  assert.equal(computeCachedPlaneRect({ planeRect: { left: 10, top: 20, width: 100, height: 50 } }).right, 110);
  assert.equal(computeCachedPlaneRect({ planeRect: { width: 0, height: 0 } }), null);

  const bound = resolveSceneBoundAgent({
    sceneId: 's1',
    targetAgent: { agentId: 'a1', groupIds: ['s2'] },
    mergedAgents: [{ agentId: 'a2', groupIds: ['s1'] }],
    selectedBoardIds: [],
  });
  assert.equal(bound.agentId, 'a2');

  const ids = collectModelEntityIds({
    sections: new Map([['sec1', { id: 'sec1' }]]),
    boards: new Map([['b1', {}]]),
    navigation: [{ id: 'g1', items: [{ id: 'g2' }] }],
  });
  assert.equal(ids.sectionIds.has('sec1'), true);
  assert.equal(ids.boardIds.has('b1'), true);
  assert.equal(ids.sceneGroupIds.has('g2'), true);

  const transition = resolveSceneEntryTransition({
    prevEditing: 's1',
    editingSceneId: null,
    prevSceneId: 's1',
    currentSceneId: 's1',
    prevWorking: { sceneId: 's1', working: true },
    isSceneWorking: false,
    settledSceneIds: null,
  });
  assert.equal(transition.recentlyCreatedSceneId, 's1');
  assert.equal(transition.sceneEntryVisible, true);

  const anchor = buildFreeDraftPinAnchor({
    latestEntry: { id: 'f1', text: 'note', x: 100, y: 200 },
    bounds: null,
    camera: null,
    sceneId: 's1',
  });
  assert.equal(anchor.freeCanvas, true);
  assert.equal(anchor.draftText, 'note');
  const hotwords = buildHotwordsContext({
    current: { title: '首页' },
    scene: { boards: [{ title: '卡片' }] },
    styles: { element: { text: '购买' } },
    mergedAgents: [{ displayName: 'MiYoo' }],
    activeAgents: [{ sessionTitle: '主线' }],
  });
  assert.deepEqual(hotwords.visibleBoardTitles, ['卡片']);
});

test('[纯函数] companion-session-card-model：Reducer、轮次表现与改动项聚合', () => {
  let state = createSessionCardUiState({ initialFollowUpText: 'hi' });
  state = reduceSessionCardUi(state, { type: 'MARK_VERIFIED', id: 'item-1' });
  assert.equal(state.verifiedItemIds.has('item-1'), true);
  state = reduceSessionCardUi(state, { type: 'TOGGLE_PICKER', view: 'create' });
  assert.equal(state.composerPickerOpen, true);
  assert.equal(state.composerPickerView, 'create');
  state = reduceSessionCardUi(state, { type: 'SELECT_BOT', bot: { botId: 'b1' } });
  assert.equal(state.composerPickerOpen, false);
  assert.equal(state.preferSessionTarget, false);

  const errPres = resolveTurnPresentation({ status: 'failed', errorMessage: '超时' });
  assert.equal(errPres.tone, 'error');
  assert.equal(errPres.status, undefined);
  const tools = extractToolCalls({ turnId: 't1', messages: [{ kind: 'tool', name: 'read', status: 'running' }] }, { status: 'streaming', progress: 'thinking' });
  assert.equal(tools.length, 2);

  const grouped = groupItemsByTurnId([{ id: 'i1', turnId: 't1' }, { id: 'item-1', turnId: 't1' }], state.verifiedItemIds);
  assert.equal(grouped.get('t1').length, 1);
  assert.equal(resolveFallbackFocusItems([{ id: 'i2' }], 'missing', [], state.verifiedItemIds).length, 1);
  assert.equal(resolveCardStyleContext({ styleDiffs: [{ prop: 'color' }] }).hasStyleContext, true);
});

test('[纯函数] agent-picker-reducer：Provider/Model/Effort 切换、提交失败重试与导航模型计算', () => {
  let state = createAgentPickerUiState({
    installedAgents: [{ id: 'claude', isDefault: true }],
    defaultAgentId: 'claude',
  });
  assert.equal(state.pickedAgentId, 'claude');

  state = reduceAgentPickerUi(state, { type: 'SELECT_PROVIDER', agentId: 'codex' });
  assert.equal(state.pickedAgentId, 'codex');
  assert.equal(state.pickedModelId, null);
  state = reduceAgentPickerUi(state, { type: 'SELECT_MODEL', modelId: 'm1', effort: 'high' });
  assert.equal(state.pickedModelId, 'm1');
  assert.equal(state.pickedEffort, 'high');
  state = reduceAgentPickerUi(state, { type: 'SUBMIT_START' });
  state = reduceAgentPickerUi(state, { type: 'SUBMIT_FAILED', busy: false, message: 'err', retryOpId: 'op-1' });
  assert.equal(state.submitting, false);
  assert.equal(state.retryOpId, 'op-1');
  state = reduceAgentPickerUi(state, { type: 'SUBMIT_SUCCEEDED' });
  assert.equal(state.retryOpId, null);

  state = reduceAgentPickerUi(state, { type: 'SET_VIEWPORT_SIZE', size: { width: 320, height: 240 } });
  assert.equal(state.viewportSize.animate, false);
  state = reduceAgentPickerUi(state, { type: 'SET_VIEWPORT_SIZE', size: { width: 360, height: 260 } });
  assert.equal(state.viewportSize.animate, true);

  const nav = computeAgentPickerNavModel({
    onlineBots: [{ id: 'b1' }],
    labeledSessions: [{ agentId: 'a1' }],
    activeBotId: null,
    selectedAgentId: 'a1',
    hoveredSessionIdx: 0,
    currentModels: [{ id: 'm1' }, { id: 'm2' }],
    activeModelId: 'm2',
    hoveredModelIdx: null,
    canCreate: true,
    hasActions: true,
  });
  assert.equal(nav.totalTargets, 2);
  assert.equal(nav.navCount, 4);
  assert.equal(nav.selectedTargetIdx, 1);
  assert.equal(nav.highlightedSessionIdx, 0);
  assert.equal(nav.selectedModelIdx, 1);
});
