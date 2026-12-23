import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { IconButton, MiYooProvider, canvasTheme } from '../ui/controls';
import { Glyph } from '../ui/icons';
import {
  AnimatePresence,
  ExpandingSurface,
  MOTION_DURATION,
  MOTION_EASE,
  motion,
  useReducedMotion,
} from '../ui/motion';
import { themeStore } from '../workspace/theme.mjs';
import { AgentTargetIcon } from './agent-status-pill';
import { SceneWorkingRing } from './scene-working-ring';
import { CompanionCapabilitiesPicker } from './companion-capabilities-picker';
import { CompanionSessionCard } from './companion-session-card';
import { companionStreamStore, useCompanionStreamStore } from './companion-stream-store.mjs';
import {
  COMPANION_CARD_WIDTH,
  COMPANION_COMPOSER_WIDTH,
  COMPANION_STATES,
  HOVER_ARM_DELAY_MS,
  HOVER_LEAVE_DELAY_MS,
  computeCompanionPlacement,
  computePointerSpeed,
} from './companion-entry-model.mjs';
import '../ui/companion-entry.css';

const EMPTY = Object.freeze([]);

function readViewportRect() {
  if (typeof window === 'undefined') return { left: 0, top: 0, width: 1280, height: 720 };
  return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
}

function readElementRect(selector) {
  if (typeof document === 'undefined') return null;
  const node = document.querySelector(selector);
  if (!node) return null;
  const rect = node.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 ? rect : null;
}

/**
 * 随行 AI 入口主体（支持直接 SSR 渲染测试，默认由 CompanionEntryPortal 挂载至 document.body）。
 * 严格使用屏幕像素级 `translate3d(Math.round(x)px, Math.round(y)px, 0)` 与 `ui/motion` 三段 60fps 零重排形变。
 */
export function CompanionEntrySurface({
  state,
  dispatch,
  sceneId,
  sceneTitle = '',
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
  viewportRect = null,
  inspectorRect = null,
  toolbarRect = null,
  onSelectSession = null,
  onConfirmLaunch = null,
  onSubmitPrompt = null,
  onSendFollowUp = null,
  onHoldCompareStart = null,
  onHoldCompareEnd = null,
  onRestoreAnchor = null,
  onVerifyItem = null,
  store = companionStreamStore,
}) {
  const reduced = Boolean(useReducedMotion());
  const [text, setText] = useState('');
  const [composing, setComposing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [selectedSkills, setSelectedSkills] = useState([]);
  const [selectedMcps, setSelectedMcps] = useState([]);
  const [submenuOpen, setSubmenuOpen] = useState(false);
  const [measuredHeight, setMeasuredHeight] = useState(0);

  const armTimerRef = useRef(null);
  const leaveTimerRef = useRef(null);
  const pointerSampleRef = useRef(null);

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
        side: state.placementSide ?? 'right',
      });
    }, HOVER_ARM_DELAY_MS);
    return () => clearTimeout(armTimerRef.current);
  }, [state.phase, state.placementSide, pendingAskCount, dispatch]);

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

  const placement = useMemo(() => computeCompanionPlacement({
    anchor: state.anchor,
    viewport: viewportRect ?? readViewportRect(),
    phase: effectivePhase,
    surfaceHeight: measuredHeight || undefined,
    inspectorRect: inspectorRect ?? readElementRect('#canvas-inspector'),
    toolbarRect: toolbarRect ?? readElementRect('.canvas-toolbar'),
    prevSide: state.placementSide,
    lockedSide: state.lockedSide,
  }), [
    state.anchor,
    viewportRect,
    effectivePhase,
    measuredHeight,
    inspectorRect,
    toolbarRect,
    state.placementSide,
    state.lockedSide,
  ]);

  useEffect(() => {
    if (placement?.side) {
      dispatch({ type: 'SYNC_PLACEMENT_SIDE', side: placement.side });
    }
  }, [placement?.side, dispatch]);

  const handleToggleSkill = useCallback(skillId => {
    setSelectedSkills(prev => (prev.includes(skillId) ? prev.filter(id => id !== skillId) : [...prev, skillId]));
  }, []);

  const handleToggleMcp = useCallback(mcpId => {
    setSelectedMcps(prev => (prev.includes(mcpId) ? prev.filter(id => id !== mcpId) : [...prev, mcpId]));
  }, []);

  const handleCardDirtyChange = useCallback(patch => {
    dispatch({ type: 'SET_DIRTY', patch });
  }, [dispatch]);

  const handleSubmit = async () => {
    const trimmed = text.trim();
    if (!trimmed || submitting || !onSubmitPrompt) return;
    setSubmitting(true);
    try {
      const ok = await onSubmitPrompt({
        text: trimmed,
        skills: selectedSkills,
        preferredMcps: selectedMcps,
        targetAgentId: targetAgent?.agentId ?? null,
        anchor: state.anchor,
      });
      if (ok !== false) {
        setText('');
        dispatch({ type: 'SUBMIT_SUCCESS' });
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (!canCollaborateAgent || state.phase === COMPANION_STATES.HIDDEN || !placement) {
    return null;
  }

  const isPill = effectivePhase === COMPANION_STATES.PILL || effectivePhase === COMPANION_STATES.HOVER_ARMING;
  const isCard = effectivePhase === COMPANION_STATES.SESSION_CARD;
  const surfaceWidth = isCard ? COMPANION_CARD_WIDTH : COMPANION_COMPOSER_WIDTH;

  const handlePillPointerMove = event => {
    const next = { x: event.clientX, y: event.clientY, t: event.timeStamp || Date.now() };
    const speed = computePointerSpeed(pointerSampleRef.current, next);
    pointerSampleRef.current = next;
    if (state.phase === COMPANION_STATES.PILL) {
      dispatch({ type: 'POINTER_ENTER_PILL', speedPxPerMs: speed });
    }
  };

  const handlePillPointerEnter = event => {
    const next = { x: event.clientX, y: event.clientY, t: event.timeStamp || Date.now() };
    const speed = computePointerSpeed(pointerSampleRef.current, next);
    pointerSampleRef.current = next;
    dispatch({ type: 'POINTER_ENTER_PILL', speedPxPerMs: speed });
  };

  const handleSurfaceEnter = () => {
    dispatch({ type: 'POINTER_ENTER_SURFACE' });
  };

  const handleSurfaceLeave = () => {
    dispatch({ type: 'POINTER_LEAVE' });
  };

  return (
    <div
      className="companion-entry-portal"
      data-testid="companion-entry-portal"
      data-companion-phase={state.phase}
      data-companion-side={placement.side}
      style={{
        transform: `translate3d(${Math.round(placement.x)}px, ${Math.round(placement.y)}px, 0)`,
      }}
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

      <AnimatePresence mode="wait" initial={false}>
        {isPill ? (
          <motion.div
            key="pill"
            className="companion-pill-shell"
            initial={reduced ? { opacity: 1 } : { opacity: 1, scale: 0.92 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.92 }}
            transition={{ duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.fast, ease: MOTION_EASE.out }}
          >
            <button
              type="button"
              className="companion-pill-btn"
              data-testid="companion-entry-pill"
              data-has-ask={pendingAskCount > 0 || undefined}
              aria-label="随行 AI 入口"
              onPointerEnter={handlePillPointerEnter}
              onPointerMove={handlePillPointerMove}
              onPointerLeave={handleSurfaceLeave}
              onClick={() => {
                if (pendingAskCount > 0) {
                  dispatch({ type: 'OPEN_SESSION_CARD', side: placement.side });
                } else {
                  dispatch({ type: 'OPEN_COMPOSER', side: placement.side });
                }
              }}
            >
              {isSceneWorking ? (
                <SceneWorkingRing size={16} color={targetAgent?.color} />
              ) : (
                <AgentTargetIcon agent={targetAgent} size={15} fallback={<Glyph name="Sparkles" size={15} />} />
              )}
              {pendingAskCount > 0 && <span className="companion-pill-ask-dot" aria-hidden="true" />}
            </button>
          </motion.div>
        ) : (
          <motion.div
            key="surface"
            className="companion-surface-shell"
            initial={reduced ? { opacity: 1 } : { opacity: 1, scale: 0.97 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.97 }}
            transition={{ duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.base, ease: MOTION_EASE.out }}
            onPointerEnter={handleSurfaceEnter}
            onPointerLeave={handleSurfaceLeave}
          >
            <ExpandingSurface width={surfaceWidth} capsule={false} onMeasure={setMeasuredHeight}>
              {isCard ? (
                <CompanionSessionCard
                  sceneId={sceneId}
                  sceneTitle={sceneTitle}
                  focusTurnId={state.focusTurnId}
                  focusItems={focusItems}
                  changeItems={changeItems}
                  agents={agents}
                  activeSession={targetAgent}
                  launchState={launchState}
                  storage={storage}
                  canCollaborateAgent={canCollaborateAgent}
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
                  onClose={() => dispatch({ type: 'DISMISS' })}
                  onDirtyChange={handleCardDirtyChange}
                  store={store}
                />
              ) : (
                <div className="companion-composer" data-testid="companion-entry-composer">
                  {(promptVoicePhase === 'recording' || promptVoicePhase === 'summarizing') && (
                    <div className="companion-voice-status" data-testid="companion-voice-status" data-voice-phase={promptVoicePhase} role="status">
                      <span className="companion-voice-dot" aria-hidden="true" />
                      <span>
                        {promptVoicePhase === 'recording'
                          ? `正在录音 ${Math.max(1, Math.round((voice?.state?.elapsedMs ?? 0) / 1000))}s，再次点击麦克风结束`
                          : '正在转写语音…'}
                      </span>
                    </div>
                  )}
                  <div className="companion-composer-input-row">
                    <textarea
                      className="companion-composer-textarea"
                      data-testid="companion-composer-input"
                      rows={2}
                      aria-label="告诉 AI 想要调整什么"
                      placeholder={
                        state.anchor?.kind === 'empty-scene' || state.anchor?.kind === 'scene-created'
                          ? '描述这个场景要生成的页面，回车立即建板…'
                          : '告诉 AI 怎么改，回车立即执行…'
                      }
                      value={text}
                      disabled={submitting}
                      onCompositionStart={() => setComposing(true)}
                      onCompositionEnd={() => setComposing(false)}
                      onChange={event => setText(event.target.value)}
                      onKeyDown={event => {
                        if (event.nativeEvent?.isComposing || composing || event.keyCode === 229) return;
                        if (event.key === 'Escape') {
                          event.preventDefault();
                          dispatch({ type: 'DISMISS' });
                          return;
                        }
                        if (event.key === 'Enter' && !event.shiftKey) {
                          event.preventDefault();
                          void handleSubmit();
                        }
                      }}
                    />
                    {voice?.availability?.visible && (
                      <IconButton
                        size="sm"
                        variant={promptVoicePhase === 'recording' ? 'secondary' : 'ghost'}
                        label={promptVoicePhase === 'recording' ? '停止语音输入' : '语音输入指令'}
                        tooltip={promptVoicePhase === 'recording' ? '停止录音并填入文本' : '中文语音输入'}
                        data-testid="companion-voice-trigger"
                        aria-pressed={promptVoicePhase === 'recording'}
                        icon={<Glyph name={promptVoicePhase === 'recording' ? 'Square' : 'Mic'} size={14} />}
                        onClick={() => handleTogglePromptVoice('composer')}
                      />
                    )}
                    <IconButton
                      size="sm"
                      variant="primary"
                      label="立即发送给 AI"
                      data-testid="companion-composer-send"
                      icon={<Glyph name="ArrowUp" size={14} />}
                      isLoading={submitting}
                      isDisabled={!text.trim() || submitting}
                      onClick={() => { void handleSubmit(); }}
                    />
                  </div>
                  <div className="companion-composer-toolbar">
                    <CompanionCapabilitiesPicker
                      canCollaborateAgent={canCollaborateAgent}
                      agents={agents}
                      targetAgent={targetAgent}
                      launchState={launchState}
                      currentGroupId={sceneId}
                      currentGroupTitle={sceneTitle}
                      storage={storage}
                      selectedSkills={selectedSkills}
                      selectedMcps={selectedMcps}
                      onToggleSkill={handleToggleSkill}
                      onToggleMcp={handleToggleMcp}
                      onSelectSession={onSelectSession}
                      onConfirmLaunch={onConfirmLaunch}
                      onSubmenuOpenChange={setSubmenuOpen}
                    />
                    <IconButton
                      size="sm"
                      variant="ghost"
                      label="查看本场景会话"
                      tooltip="展开完整会话卡"
                      data-testid="companion-expand-session"
                      icon={<Glyph name="MessagesSquare" size={14} />}
                      onClick={() => dispatch({ type: 'OPEN_SESSION_CARD', side: placement.side })}
                    />
                  </div>
                </div>
              )}
            </ExpandingSurface>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/**
 * 通过 `document.body` Portal 挂载随行 AI 入口（绝不挂在画布缩放层内部）。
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
