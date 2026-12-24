import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import {
  ChatComposer,
  ChatComposerDrawer,
  ChatComposerInput,
  ChatSendButton,
  IconButton,
  MiYooProvider,
  Text,
  canvasTheme,
} from '../ui/controls';
import { Glyph } from '../ui/icons';
import { MiyooAvatar } from '../ui/miyoo-avatar';
import { VoicePill } from '../ui/voice-pill';
import {
  MOTION_DURATION,
  MOTION_EASE,
  motion,
  useMotionValue,
  useReducedMotion,
  useSpring,
} from '../ui/motion';
import { isImeComposingKeyEvent } from '../review/annotation-input';
import { themeStore } from '../workspace/theme.mjs';
import { AgentAuroraGlow } from './agent-aurora-glow';
import { CompanionPlusMenu } from './companion-capabilities-picker';
import { CompanionSessionCard } from './companion-session-card';
import { companionStreamStore, useCompanionStreamStore } from './companion-stream-store.mjs';
import {
  COMPANION_ANCHOR_KINDS,
  COMPANION_CARD_WIDTH,
  COMPANION_COMPOSER_WIDTH,
  COMPANION_PILL_SIZE,
  COMPANION_STATES,
  HOVER_ARM_DELAY_MS,
  HOVER_LEAVE_DELAY_MS,
  computeCompanionPlacement,
  isCompanionPointerInside,
} from './companion-entry-model.mjs';
import '../ui/companion-entry.css';

const EMPTY = Object.freeze([]);
const POS_SPRING = { stiffness: 380, damping: 32, mass: 0.7 };
const MORPH_SPRING = { type: 'spring', stiffness: 420, damping: 34, mass: 0.75 };

export const COMPANION_CHROME_SELECTORS = Object.freeze({
  inspector: '#canvas-inspector:not([inert]):not([hidden])',
  toolbar: '.canvas-controls',
  leftPanel: '.desktop-panel--left:not([inert]):not([hidden])',
  bottomBar: '.workspace-statusbar',
});

function readViewportRect() {
  if (typeof window === 'undefined') return { left: 0, top: 0, width: 1280, height: 720 };
  return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
}

function readElementRect(selector, doc = typeof document !== 'undefined' ? document : null) {
  if (!doc) return null;
  const node = doc.querySelector(selector);
  if (!node) return null;
  const rect = node.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 ? rect : null;
}

/**
 * 采集工作区四周固定工具栏与状态栏的避障矩形（底栏对应真实 DOM 类名 `.workspace-statusbar`）。
 */
export function readCompanionChromeRects(doc = typeof document !== 'undefined' ? document : null) {
  return {
    inspectorRect: readElementRect(COMPANION_CHROME_SELECTORS.inspector, doc),
    toolbarRect: readElementRect(COMPANION_CHROME_SELECTORS.toolbar, doc),
    leftPanelRect: readElementRect(COMPANION_CHROME_SELECTORS.leftPanel, doc),
    bottomBarRect: readElementRect(COMPANION_CHROME_SELECTORS.bottomBar, doc),
  };
}

/**
 * 采集画布当前全部禁区障碍矩形（全部可见画板主体、右上角 `(i)`/`←` 外置操作栏、标题热区）。
 */
function collectLiveObstacles() {
  if (typeof document === 'undefined') return EMPTY;
  const list = [];
  for (const el of document.querySelectorAll('[data-board] .board-surface')) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) list.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height, kind: 'board' });
  }
  for (const el of document.querySelectorAll('.board-title-actions')) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) list.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height, kind: 'board-actions' });
  }
  for (const el of document.querySelectorAll('.board-heading')) {
    const r = el.getBoundingClientRect();
    const row = el.querySelector('.board-title-row')?.getBoundingClientRect() ?? null;
    const left = row && row.width > 0 ? Math.min(r.left, row.left) : r.left;
    const top = row && row.height > 0 ? Math.min(r.top, row.top) : r.top;
    const right = row && row.width > 0 ? Math.max(r.right, row.right) : r.right;
    const bottom = row && row.height > 0 ? Math.max(r.bottom, row.bottom) : r.bottom;
    if (right > left && bottom > top) {
      list.push({ left, top, right, bottom, width: right - left, height: bottom - top, kind: 'board-heading' });
    }
  }
  for (const el of document.querySelectorAll('.section-title-actions')) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) list.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height, kind: 'section-actions' });
  }
  return list;
}

/**
 * 随行 MiYoo AI 入口单表面三态连续形变体：
 * - 外层 Portal 使用 Motion `useSpring` 弹簧平滑跟随轨迹（无瞬移）；
 * - 内层采用唯一一张 `<motion.div>` 液态玻璃表面在 40×40 MiYoo IP 入口 ⇄ 380px 原生 `ChatComposer` ⇄ 400px 原生 `ChatLayout` 会话卡之间连续形变；
 * - 完整复用 `@astryxdesign/core/Chat` 组件族（`ChatComposer` + `ChatComposerInput` + `ChatComposerDrawer` + `ChatSendButton`），语音复用 `VoicePill`。
 */
export function CompanionEntrySurface({
  state,
  dispatch,
  sceneId,
  sceneTitle = '',
  connected = true,
  canCollaborateAgent = true,
  agents = EMPTY,
  targetAgent = null,
  isSceneWorking = false,
  launchState = null,
  storage = null,
  changeItems = EMPTY,
  focusItems = EMPTY,
  voice = null,
  promptVoiceResult = null,
  restoreNotice = null,
  lastPointerPoint = null,
  layoutVersion = 0,
  obstacles = null,
  viewportRect = null,
  inspectorRect = null,
  toolbarRect = null,
  leftPanelRect = null,
  bottomBarRect = null,
  onSelectSession = null,
  onConfirmLaunch = null,
  onSubmitPrompt = null,
  onSaveCommentOnly = null,
  onSendFollowUp = null,
  onHoldCompareStart = null,
  onHoldCompareEnd = null,
  onRestoreAnchor = null,
  onVerifyItem = null,
  onDismissCommentDraft = null,
  store = companionStreamStore,
}) {
  const reduced = Boolean(useReducedMotion());
  const [text, setText] = useState('');
  const [composing, setComposing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [selectedSkills, setSelectedSkills] = useState([]);
  const [selectedMcps, setSelectedMcps] = useState([]);
  const [submenuOpen, setSubmenuOpen] = useState(false);

  const armTimerRef = useRef(null);
  const leaveTimerRef = useRef(null);
  const portalRef = useRef(null);
  const submenuOpenRef = useRef(false);
  const placementSideRef = useRef(state.placementSide ?? 'bottom');
  placementSideRef.current = state.placementSide ?? 'bottom';
  const prevPlacementRef = useRef(null);
  const hadVisiblePosRef = useRef(false);

  const askQueue = useCompanionStreamStore(s => s.askUserQueue, store);
  const pendingAskCount = useMemo(
    () => askQueue.filter(ask => ask?.status === 'pending').length,
    [askQueue],
  );

  const isPromptVoice = voice?.state?.targetKind === 'prompt';
  const promptVoicePhase = isPromptVoice ? (voice?.state?.phase ?? 'idle') : 'idle';
  const isVoiceRecording = Boolean(voice?.state?.phase === 'recording');
  const lastVoiceNonceRef = useRef(0);

  useEffect(() => {
    if (!promptVoiceResult || promptVoiceResult.target !== 'composer' || !promptVoiceResult.nonce) return;
    if (promptVoiceResult.nonce === lastVoiceNonceRef.current) return;
    lastVoiceNonceRef.current = promptVoiceResult.nonce;
    const incoming = String(promptVoiceResult.text ?? '').trim();
    if (!incoming) return;
    setText(prev => (prev.trim() ? `${prev.trim()} ${incoming}` : incoming));
  }, [promptVoiceResult]);

  useEffect(() => {
    if (state.phase === COMPANION_STATES.PILL || state.phase === COMPANION_STATES.HIDDEN) {
      submenuOpenRef.current = false;
      setSubmenuOpen(false);
    }
  }, [state.phase]);

  useEffect(() => {
    dispatch({
      type: 'SET_DIRTY',
      patch: {
        hasText: Boolean(text.trim()),
        isComposing: composing,
        isRecording: isVoiceRecording,
        hasOpenSubmenu: submenuOpen,
        hasPendingAskUser: pendingAskCount > 0,
      },
    });
  }, [text, composing, isVoiceRecording, submenuOpen, pendingAskCount, dispatch]);

  useEffect(() => {
    clearTimeout(armTimerRef.current);
    if (state.phase !== COMPANION_STATES.HOVER_ARMING) return undefined;
    armTimerRef.current = setTimeout(() => {
      dispatch({
        type: 'HOVER_ARM_TIMER_FIRED',
        targetPhase: pendingAskCount > 0 ? COMPANION_STATES.SESSION_CARD : COMPANION_STATES.COMPOSER,
        side: placementSideRef.current ?? 'bottom',
      });
    }, HOVER_ARM_DELAY_MS);
    return () => clearTimeout(armTimerRef.current);
  }, [state.phase, pendingAskCount, dispatch]);

  useEffect(() => {
    clearTimeout(leaveTimerRef.current);
    if (state.phase !== COMPANION_STATES.HOVER_LEAVING) return undefined;
    leaveTimerRef.current = setTimeout(() => {
      dispatch({ type: 'LEAVE_TIMER_FIRED' });
    }, HOVER_LEAVE_DELAY_MS);
    return () => clearTimeout(leaveTimerRef.current);
  }, [state.phase, dispatch]);

  const effectivePhase = state.phase === COMPANION_STATES.HOVER_LEAVING
    ? (state.returnPhase || COMPANION_STATES.COMPOSER)
    : state.phase;
  // pill 与 hover-arming 共享同一 pill 定位阶段，鼠标移入蓄力期间绝不触发重算移动
  const placementPhase = (effectivePhase === COMPANION_STATES.PILL || effectivePhase === COMPANION_STATES.HOVER_ARMING)
    ? COMPANION_STATES.PILL
    : effectivePhase;

  const placement = useMemo(() => {
    const chromeRects = readCompanionChromeRects();
    const resolved = computeCompanionPlacement({
      anchor: state.anchor,
      viewport: viewportRect ?? readViewportRect(),
      phase: placementPhase,
      obstacles: obstacles ?? collectLiveObstacles(),
      lastPointerPoint,
      inspectorRect: inspectorRect ?? chromeRects.inspectorRect,
      toolbarRect: toolbarRect ?? chromeRects.toolbarRect,
      leftPanelRect: leftPanelRect ?? chromeRects.leftPanelRect,
      bottomBarRect: bottomBarRect ?? chromeRects.bottomBarRect,
      prevSide: state.placementSide,
      prevPlacement: prevPlacementRef.current,
      lockedSide: state.lockedSide,
    });
    if (resolved) prevPlacementRef.current = resolved;
    return resolved;
  }, [
    state.anchor,
    viewportRect,
    placementPhase,
    layoutVersion,
    obstacles,
    lastPointerPoint,
    inspectorRect,
    toolbarRect,
    leftPanelRect,
    bottomBarRect,
    state.placementSide,
    state.lockedSide,
  ]);

  useEffect(() => {
    if (placement?.side) {
      dispatch({ type: 'SYNC_PLACEMENT_SIDE', side: placement.side });
    }
  }, [placement?.side, dispatch]);

  const rawX = useMotionValue(placement?.x ?? 0);
  const rawY = useMotionValue(placement?.y ?? 0);
  const springX = useSpring(rawX, POS_SPRING);
  const springY = useSpring(rawY, POS_SPRING);

  useEffect(() => {
    if (!placement || state.phase === COMPANION_STATES.HIDDEN) {
      hadVisiblePosRef.current = false;
      return;
    }
    if (!hadVisiblePosRef.current || reduced) {
      rawX.jump(placement.x);
      rawY.jump(placement.y);
      springX.jump(placement.x);
      springY.jump(placement.y);
      hadVisiblePosRef.current = true;
    } else {
      rawX.set(placement.x);
      rawY.set(placement.y);
    }
  }, [placement?.x, placement?.y, state.phase, reduced, rawX, rawY, springX, springY]);

  const handleToggleSkill = useCallback(skillId => {
    setSelectedSkills(prev => (prev.includes(skillId) ? prev.filter(id => id !== skillId) : [...prev, skillId]));
  }, []);

  const handleToggleMcp = useCallback(mcpId => {
    setSelectedMcps(prev => (prev.includes(mcpId) ? prev.filter(id => id !== mcpId) : [...prev, mcpId]));
  }, []);

  const handleSubmenuOpenChange = useCallback(nextOpen => {
    const isOpen = Boolean(nextOpen);
    submenuOpenRef.current = isOpen;
    setSubmenuOpen(isOpen);
    dispatch({ type: 'SET_DIRTY', patch: { hasOpenSubmenu: isOpen } });
  }, [dispatch]);

  const handleCardDirtyChange = useCallback(patch => {
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'hasOpenSubmenu')) {
      submenuOpenRef.current = Boolean(patch.hasOpenSubmenu);
    }
    dispatch({ type: 'SET_DIRTY', patch });
  }, [dispatch]);

  const handleTogglePromptVoice = useCallback(target => {
    if (!voice) return;
    if (voice.state?.phase === 'recording' && voice.state?.targetKind === 'prompt') {
      void voice.stopAndSummarize?.();
      return;
    }
    void voice.startCaptureSession?.({
      id: `companion:${target}:${Date.now()}`,
      targetKind: 'prompt',
      sceneTabId: sceneId,
      draftText: target === 'composer' ? text : '',
    });
  }, [voice, sceneId, text]);

  const isCommentDraft = state.anchor?.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT;
  const hasPendingStylesToSend = Array.isArray(state.pendingStyleItemIds) && state.pendingStyleItemIds.length > 0;
  const canSubmitComposer = !submitting && (Boolean(text.trim()) || hasPendingStylesToSend);

  const handleSubmit = async (submittedValue = text) => {
    const resolvedText = String(submittedValue ?? text ?? '').trim();
    if (submitting || (!resolvedText && !hasPendingStylesToSend) || !onSubmitPrompt) return;
    setSubmitting(true);
    try {
      const ok = await onSubmitPrompt({
        text: resolvedText,
        skills: selectedSkills,
        preferredMcps: selectedMcps,
        targetAgentId: targetAgent?.agentId ?? null,
        anchor: state.anchor,
        pendingStyleItemIds: state.pendingStyleItemIds ?? EMPTY,
      });
      if (ok !== false) {
        setText('');
        dispatch({ type: 'SUBMIT_SUCCESS' });
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveComment = async () => {
    const trimmed = text.trim();
    if (!trimmed || submitting || !onSaveCommentOnly) return;
    setSubmitting(true);
    try {
      const ok = await onSaveCommentOnly(trimmed);
      if (ok !== false) {
        setText('');
        dispatch({ type: 'SUBMIT_SUCCESS' });
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleDismiss = () => {
    if (isCommentDraft) onDismissCommentDraft?.();
    dispatch({ type: 'DISMISS' });
  };

  if (!canCollaborateAgent || state.phase === COMPANION_STATES.HIDDEN || !placement) {
    return null;
  }

  const isPill = effectivePhase === COMPANION_STATES.PILL || effectivePhase === COMPANION_STATES.HOVER_ARMING;
  const isCard = effectivePhase === COMPANION_STATES.SESSION_CARD;
  const targetWidth = isPill ? COMPANION_PILL_SIZE : isCard ? COMPANION_CARD_WIDTH : COMPANION_COMPOSER_WIDTH;
  const targetRadius = isPill ? 9999 : isCard ? 16 : 18;
  const stageName = isPill ? 'pill' : isCard ? 'session-card' : 'composer';

  const handlePillPointerMove = () => {
    if (state.phase === COMPANION_STATES.PILL) {
      dispatch({ type: 'POINTER_ENTER_PILL' });
    }
  };

  const handlePillPointerEnter = () => {
    dispatch({ type: 'POINTER_ENTER_PILL' });
  };

  const handleSurfaceEnter = () => dispatch({ type: 'POINTER_ENTER_SURFACE' });
  const handleSurfaceLeave = event => {
    if (submenuOpenRef.current || submenuOpen) return;
    if (isCompanionPointerInside(event?.relatedTarget, portalRef.current)) return;
    dispatch({ type: 'POINTER_LEAVE' });
  };

  const hasActiveTags = selectedSkills.length > 0 || selectedMcps.length > 0;
  const hasDrawer = Boolean(state.styleSummary || hasActiveTags);
  const morphTransition = reduced ? { duration: MOTION_DURATION.reduced } : MORPH_SPRING;
  const contentFadeTransition = { duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.fast, ease: MOTION_EASE.out };

  const composerPlaceholder = state.styleSummary
    ? '补充说明，或直接回车发给 AI…'
    : isCommentDraft
      ? '写下修改意见，回车直发给 AI…'
      : (state.anchor?.kind === COMPANION_ANCHOR_KINDS.EMPTY_SCENE || state.anchor?.kind === COMPANION_ANCHOR_KINDS.SCENE_CREATED)
        ? '描述要生成的页面，回车立即建板…'
        : '告诉 AI 怎么改，回车直发…';

  const composerDrawer = hasDrawer ? (
    <ChatComposerDrawer
      count={(state.styleSummary ? 1 : 0) + selectedSkills.length + selectedMcps.length}
      label={state.styleSummary || '已选能力'}
    >
      <div className="companion-drawer-content">
        {state.styleSummary && (
          <div className="companion-style-summary-bar" data-testid="companion-style-summary">
            <Glyph name="SlidersHorizontal" size={12} />
            <span>{state.styleSummary}</span>
            <Text type="caption" color="tertiary">回车直发</Text>
          </div>
        )}
        {hasActiveTags && (
          <div className="companion-active-chips" data-testid="companion-active-chips">
            {selectedSkills.map(id => (
              <button
                key={`s:${id}`}
                type="button"
                className="companion-active-chip"
                onClick={() => handleToggleSkill(id)}
                aria-label={`移除 Skill ${id}`}
              >
                <span>{id}</span>
                <Glyph name="X" size={11} />
              </button>
            ))}
            {selectedMcps.map(id => (
              <button
                key={`m:${id}`}
                type="button"
                className="companion-active-chip"
                onClick={() => handleToggleMcp(id)}
                aria-label={`移除 MCP ${id}`}
              >
                <span>MCP: {id}</span>
                <Glyph name="X" size={11} />
              </button>
            ))}
          </div>
        )}
      </div>
    </ChatComposerDrawer>
  ) : undefined;

  return (
    <motion.div
      ref={portalRef}
      className="companion-entry-portal"
      data-testid="companion-entry-portal"
      data-companion-phase={state.phase}
      data-companion-stage={stageName}
      data-companion-side={placement.side}
      style={typeof window === 'undefined'
        ? { transform: `translate3d(${Math.round(placement.x)}px, ${Math.round(placement.y)}px, 0)` }
        : { x: springX, y: springY }}
    >
      {placement.bridgeRect && !isPill && (
        <div
          className="companion-hover-bridge"
          data-testid="companion-hover-bridge"
          onPointerEnter={handleSurfaceEnter}
          onPointerLeave={handleSurfaceLeave}
          style={{
            left: `${placement.bridgeRect.left}px`,
            top: `${placement.bridgeRect.top}px`,
            width: `${placement.bridgeRect.width}px`,
            height: `${placement.bridgeRect.height}px`,
          }}
        />
      )}

      {/* 唯一单表面连续物理形变容器（40×40 MiYoo IP 入口 ⇄ 380px 原生 ChatComposer ⇄ 400px 原生 ChatLayout 会话卡） */}
      <motion.div
        className="companion-morph-surface"
        data-testid="companion-morph-surface"
        data-stage={stageName}
        data-has-ask={pendingAskCount > 0 || undefined}
        style={{ transformOrigin: placement.growOrigin || 'center top' }}
        initial={false}
        animate={{
          width: targetWidth,
          borderRadius: targetRadius,
        }}
        transition={morphTransition}
        onPointerEnter={isPill ? undefined : handleSurfaceEnter}
        onPointerLeave={handleSurfaceLeave}
      >
        {isPill && (
          <motion.button
            type="button"
            className="companion-pill-btn"
            data-testid="companion-entry-pill"
            data-has-ask={pendingAskCount > 0 || undefined}
            aria-label="MiYoo 随行 AI 入口"
            initial={false}
            animate={{ opacity: 1 }}
            transition={contentFadeTransition}
            onPointerEnter={handlePillPointerEnter}
            onPointerMove={handlePillPointerMove}
            onClick={() => {
              if (pendingAskCount > 0) {
                dispatch({ type: 'OPEN_SESSION_CARD', side: placement.side });
              } else {
                dispatch({ type: 'OPEN_COMPOSER', side: placement.side });
              }
            }}
          >
            {isSceneWorking && (
              <span className="companion-pill-aurora" data-testid="companion-pill-aurora" aria-hidden="true">
                <AgentAuroraGlow active variant="toolbar" width={COMPANION_PILL_SIZE} height={COMPANION_PILL_SIZE} roundness={1} />
              </span>
            )}
            <MiyooAvatar size={22} breathing={connected} label="MiYoo AI" />
            {pendingAskCount > 0 && <span className="companion-pill-ask-dot" aria-hidden="true" />}
          </motion.button>
        )}

        {!isPill && !isCard && (
          <motion.div
            className="companion-composer"
            data-testid="companion-entry-composer"
            initial={reduced ? false : { opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={contentFadeTransition}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
          >
            <ChatComposer
              density="compact"
              elevation="none"
              value={text}
              onChange={setText}
              placeholder={composerPlaceholder}
              isDisabled={submitting}
              onSubmit={val => { void handleSubmit(val); }}
              drawer={composerDrawer}
              footerActions={
                <CompanionPlusMenu
                  canCollaborateAgent={canCollaborateAgent}
                  agents={agents}
                  targetAgent={targetAgent}
                  launchState={launchState}
                  currentGroupId={sceneId}
                  currentGroupTitle={sceneTitle}
                  storage={storage}
                  selectedSkills={selectedSkills}
                  selectedMcps={selectedMcps}
                  isCommentDraft={isCommentDraft}
                  canSaveCommentOnly={Boolean(text.trim()) && !submitting}
                  onSaveCommentOnly={() => { void handleSaveComment(); }}
                  onExpandSession={() => dispatch({ type: 'OPEN_SESSION_CARD', side: placement.side })}
                  onToggleSkill={handleToggleSkill}
                  onToggleMcp={handleToggleMcp}
                  onSelectSession={onSelectSession}
                  onConfirmLaunch={onConfirmLaunch}
                  onSubmenuOpenChange={handleSubmenuOpenChange}
                />
              }
              input={
                promptVoicePhase === 'recording' ? (
                  <VoicePill
                    className="companion-voice-pill"
                    testId="companion-voice-pill"
                    elapsedMs={voice?.state?.elapsedMs ?? 0}
                    levels={voice?.levels}
                    warned={Boolean(voice?.state?.warned)}
                    confirmCancel={Boolean(voice?.state?.confirmCancel)}
                    onStop={() => { void voice?.stopAndSummarize?.(); }}
                    onCancel={() => voice?.requestCancel?.()}
                    onConfirmCancel={() => voice?.confirmCancel?.()}
                    onKeepRecording={() => voice?.keepRecording?.()}
                    onCollapse={() => { void voice?.stopAndSummarize?.(); }}
                  />
                ) : promptVoicePhase === 'summarizing' ? (
                  <Text type="caption" color="secondary" className="companion-voice-summarizing" data-testid="companion-voice-summarizing">
                    正在转写语音…
                  </Text>
                ) : (
                  <ChatComposerInput
                    value={text}
                    onChange={setText}
                    placeholder={composerPlaceholder}
                    label="告诉 MiYoo AI 想要做什么"
                    maxRows={6}
                    hasHistory={false}
                    pasteAsToken={false}
                    isDisabled={submitting}
                    onSubmit={val => { void handleSubmit(val); }}
                    onKeyDown={event => {
                      if (isImeComposingKeyEvent(event)) return;
                      if (event.key === 'Escape' && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
                        event.preventDefault();
                        handleDismiss();
                        return;
                      }
                      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && isCommentDraft && onSaveCommentOnly) {
                        event.preventDefault();
                        void handleSaveComment();
                        return;
                      }
                      if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !text.trim() && hasPendingStylesToSend) {
                        event.preventDefault();
                        void handleSubmit('');
                      }
                    }}
                  />
                )
              }
              sendActions={
                voice?.availability?.visible && promptVoicePhase !== 'recording' ? (
                  <IconButton
                    size="sm"
                    variant="ghost"
                    label="中文语音输入"
                    tooltip="语音输入"
                    data-testid="companion-voice-trigger"
                    icon={<Glyph name="Mic" size={15} />}
                    isDisabled={submitting || promptVoicePhase === 'summarizing'}
                    onClick={() => handleTogglePromptVoice('composer')}
                  />
                ) : null
              }
              sendButton={
                <ChatSendButton
                  size="sm"
                  data-testid="companion-composer-send"
                  isDisabled={!canSubmitComposer}
                  onSend={() => { void handleSubmit(text); }}
                />
              }
            />
          </motion.div>
        )}

        {isCard && (
          <motion.div
            initial={reduced ? false : { opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={contentFadeTransition}
          >
            <CompanionSessionCard
              sceneId={sceneId}
              sceneTitle={sceneTitle}
              focusTurnId={state.focusTurnId}
              focusItems={focusItems}
              changeItems={changeItems}
              styleSummary={state.styleSummary}
              agents={agents}
              activeSession={targetAgent}
              launchState={launchState}
              storage={storage}
              canCollaborateAgent={canCollaborateAgent}
              voice={voice}
              voiceVisible={Boolean(voice?.availability?.visible)}
              voicePhase={promptVoicePhase}
              voiceElapsedMs={voice?.state?.elapsedMs ?? 0}
              promptVoiceResult={promptVoiceResult}
              onToggleVoice={voice ? () => handleTogglePromptVoice('followup') : null}
              onSelectSession={onSelectSession}
              onCreateSession={onConfirmLaunch}
              onSendFollowUp={onSendFollowUp}
              onHoldCompareStart={onHoldCompareStart}
              onHoldCompareEnd={onHoldCompareEnd}
              onRestoreAnchor={onRestoreAnchor}
              restoreNotice={restoreNotice}
              onVerifyItem={onVerifyItem}
              onCollapseToComposer={() => dispatch({ type: 'OPEN_COMPOSER', side: placement.side })}
              onClose={handleDismiss}
              onDirtyChange={handleCardDirtyChange}
              store={store}
            />
          </motion.div>
        )}
      </motion.div>
    </motion.div>
  );
}

/**
 * 通过 `document.body` Portal 挂载随行 MiYoo AI 入口（绝不挂在画布缩放层内部）。
 */
export function CompanionEntryPortal(props) {
  const themeSnapshot = useSyncExternalStore(
    themeStore ? themeStore.subscribe : () => () => {},
    themeStore ? themeStore.getSnapshot : () => ({ mode: 'light' }),
    () => ({ mode: 'light' }),
  );
  const themeMode = themeSnapshot?.mode === 'dark' ? 'dark' : 'light';
  if (typeof document === 'undefined' || !props.canCollaborateAgent) return null;
  return createPortal(
    <MiYooProvider theme={canvasTheme} mode={themeMode}>
      <CompanionEntrySurface {...props} />
    </MiYooProvider>,
    document.body,
  );
}
