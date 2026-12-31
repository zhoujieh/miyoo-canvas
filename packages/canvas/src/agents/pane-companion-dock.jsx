// @ts-check
import React, { Suspense, useCallback, useEffect, useReducer, useRef } from 'react';
import { ESCAPE_PRIORITIES, WORKSPACE_COMMANDS } from '../workspace/workspace-store.mjs';
import { Glyph as RawGlyph } from '../ui/icons';
import {
  AnimatePresence,
  MOTION_DURATION,
  MOTION_EASE,
  motion,
  useReducedMotion,
} from '../ui/motion';
import { resolveInitialPickerView } from './agent-launch-model.mjs';
import { CompanionCapsule as RawCompanionCapsule } from './companion-capsule';
import {
  LazyCompanionSessionCard,
  getResolvedCompanionSessionCard,
  preloadCompanionSessionCard,
} from './companion-session-card-loader.mjs';
import { companionStreamStore } from './companion-stream-store.mjs';
import { useInlineVoiceField } from '../review/use-inline-voice-field.mjs';
import { shouldAutoCollapsePaneDock, usePaneDockAutoCollapse } from './pane-companion-dock-effects';
import {
  resolvePaneThreadSubmitTarget,
  usePaneThreadController,
} from './use-pane-thread-controller.mjs';
import './pane-companion-dock.css';

/** @public */
export { preloadCompanionSessionCard, shouldAutoCollapsePaneDock };
/** @public */
export { resolvePaneThreadSubmitTarget as resolvePaneDockSubmitTarget };

const CompanionCapsule = /** @type {import('react').ComponentType<any>} */ (RawCompanionCapsule);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);
const EMPTY = /** @type {readonly any[]} */ (Object.freeze([]));

/** @param {string} threadKey */
export const paneVoiceCapturePrefix = threadKey => `pane:${threadKey}:`;

/** @param {string} threadKey */
export const paneCapsuleVoiceCapturePrefix = threadKey => `pane:${threadKey}:capsule:`;

/** @param {string} threadKey */
export const paneCardVoiceCapturePrefix = threadKey => `pane:${threadKey}:card:`;

/** @param {any} result @param {string} threadKey */
export function isVoiceResultForPane(result, threadKey) {
  if (!result || !result.nonce) return false;
  return typeof result.captureId === 'string' && result.captureId.startsWith(paneVoiceCapturePrefix(threadKey));
}

/** @param {any} result @param {string} threadKey */
export function isVoiceResultForPaneCapsule(result, threadKey) {
  if (!isVoiceResultForPane(result, threadKey)) return false;
  return !result.captureId.startsWith(paneCardVoiceCapturePrefix(threadKey));
}

const INITIAL_DOCK_STATE = Object.freeze({
  text: '',
  expanded: false,
  agentPickerOpen: false,
  agentPickerView: 'sessions',
  hasPendingSubmit: false,
});

/** @param {any} state @param {any} action */
function reduceDockState(state, action) {
  switch (action.type) {
    case 'PATCH': return { ...state, ...action.patch };
    case 'APPEND_VOICE': return { ...state, text: state.text.trim() ? `${state.text.trim()} ${action.text}` : action.text };
    default: return state;
  }
}

/** @param {any} params */
function usePaneDockLifecycle({ threadKey, promptVoiceResult, commandBus, expanded, hasCard, quickPrompt, dispatch, sendDirect, dockRef, capsuleWrapRef }) {
  const lastVoiceNonceRef = useRef(0);
  const lastQuickNonceRef = useRef(0);

  useEffect(() => {
    if (!isVoiceResultForPaneCapsule(promptVoiceResult, threadKey) || promptVoiceResult.nonce === lastVoiceNonceRef.current) return;
    lastVoiceNonceRef.current = promptVoiceResult.nonce;
    const incoming = String(promptVoiceResult.text ?? '').trim();
    if (incoming) dispatch({ type: 'APPEND_VOICE', text: incoming });
  }, [promptVoiceResult, threadKey, dispatch]);

  useEffect(() => {
    if (!commandBus || typeof commandBus.register !== 'function') return undefined;
    const controller = new AbortController();
    commandBus.register(WORKSPACE_COMMANDS.ESCAPE_DISMISS_EXPANDED, ESCAPE_PRIORITIES.PANE_COMPANION, () => {
      if (!expanded) return false;
      dispatch({ type: 'PATCH', patch: { expanded: false } });
      return true;
    }, { signal: controller.signal });
    return () => controller.abort();
  }, [commandBus, expanded, dispatch]);

  usePaneDockAutoCollapse({ expanded, dockRef, dispatch });

  useEffect(() => {
    if (quickPrompt?.nonce && quickPrompt.nonce !== lastQuickNonceRef.current) {
      lastQuickNonceRef.current = quickPrompt.nonce;
      if (typeof quickPrompt.text === 'string' && quickPrompt.text.trim()) void sendDirect(quickPrompt.text);
    }
    const rootEl = dockRef.current;
    const capsuleEl = capsuleWrapRef.current;
    if (!rootEl || !capsuleEl || typeof ResizeObserver !== 'function') return undefined;
    const update = () => {
      const style = typeof getComputedStyle === 'function' ? getComputedStyle(rootEl) : null;
      const padY = style
        ? (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0)
        : 44;
      const capsuleHeight = Math.ceil(capsuleEl.offsetHeight || 56);
      const headEl = rootEl.querySelector('.pane-dock-card-head');
      const headHeight = headEl instanceof HTMLElement ? Math.ceil(headEl.offsetHeight) : 0;
      const totalHeight = Math.ceil(capsuleHeight + headHeight + (padY > 0 ? padY : 44));
      rootEl.parentElement?.style.setProperty('--pane-dock-height', `${totalHeight}px`);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(capsuleEl);
    const headEl = rootEl.querySelector('.pane-dock-card-head');
    if (headEl instanceof HTMLElement) ro.observe(headEl);
    return () => ro.disconnect();
  }, [dockRef, capsuleWrapRef, hasCard, quickPrompt, sendDirect]);
}

/** @param {any} props */
export function PaneDockExpandedCard({
  threadKey,
  title,
  expanded = true,
  agents,
  activeSession,
  launchState,
  storage,
  canCollaborateAgent,
  activeSelectedBot,
  onSelectBot,
  onSelectSession,
  renderInlineChips,
  store,
  onCollapse,
  onToggle = onCollapse,
}) {
  const reduced = useReducedMotion();
  const isExpanded = Boolean(expanded);
  const bodyTransition = reduced
    ? { duration: MOTION_DURATION.reduced, ease: isExpanded ? MOTION_EASE.out : MOTION_EASE.in }
    : { duration: MOTION_DURATION.base, ease: MOTION_EASE.out };

  const SessionCard = getResolvedCompanionSessionCard() ?? LazyCompanionSessionCard;
  return (
    <div
      className="pane-dock-card"
      data-testid={`pane-companion-card-${threadKey}`}
      data-expanded={isExpanded ? 'true' : 'false'}
      onPointerEnter={() => {
        void preloadCompanionSessionCard().catch((/** @type {unknown} */ err) => {
          console.debug?.('[pane-dock] 悬停预热会话卡失败', err);
        });
      }}
    >
      <button
        type="button"
        className="pane-dock-card-head"
        data-testid={`pane-companion-toggle-${threadKey}`}
        aria-expanded={isExpanded}
        onClick={onToggle ?? onCollapse}
      >
        <span className="pane-dock-card-title"><Glyph name="MessagesSquare" size={13} /><span>{title}</span></span>
        <span
          className="pane-dock-card-chevron"
          data-testid={`pane-companion-collapse-${threadKey}`}
          data-expanded={isExpanded ? 'true' : 'false'}
          aria-hidden="true"
        >
          <Glyph name="ChevronUp" size={14} />
        </span>
      </button>
      <AnimatePresence initial={false}>
        {isExpanded && (
          <motion.div
            key="body"
            className="pane-dock-card-body-motion"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={bodyTransition}
          >
            <div className="pane-dock-card-body">
              <Suspense fallback={null}>
                <SessionCard
                  sceneId={threadKey} sceneTitle={title} agents={agents} activeSession={activeSession} launchState={launchState}
                  storage={storage} canCollaborateAgent={canCollaborateAgent}
                  selectedBot={activeSelectedBot} onSelectBot={onSelectBot} onSelectSession={onSelectSession}
                  onSendFollowUp={null} renderInlineChips={renderInlineChips} store={store}
                />
              </Suspense>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/**
 * 公共底部悬浮 Chat 容器（ComponentLibrary & RequirementBoard 共享）。
 * 发送走 `POST /api/threads`（绝不写 `canvas/changes.json` 或插大头针），按 `captureId` 隔离语音。
 * @param {any} props
 */
export function PaneCompanionDock({
  threadKey, title = '对话助手', placeholder = '输入问题或修改指令，/ 选工具', contextEnvelope = null,
  isPublicReview = false, canCollaborateAgent = false, agents = EMPTY, targetAgent = null,
  launchState = null, sceneId = null, sceneTitle = '', storage = null, voice = null,
  promptVoiceResult = null, selectedBot: controlledSelectedBot = undefined,
  onSelectBot = null, onSelectSession = null, onConfirmLaunch = null,
  commandBus = null, renderInlineChips = null, quickPrompt = null, store = companionStreamStore,
}) {
  const [st, dispatch] = useReducer(reduceDockState, INITIAL_DOCK_STATE);
  const pendingSubmitRef = useRef(/** @type {string | null} */ (null));
  const dockRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const capsuleWrapRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const voicePrefix = paneCapsuleVoiceCapturePrefix(threadKey);
  const clearSubmitErrorRef = useRef(/** @type {(() => void) | null} */ (null));
  const handleChangeDockText = useCallback((/** @type {string} */ next) => {
    dispatch({ type: 'PATCH', patch: { text: next } });
    clearSubmitErrorRef.current?.();
  }, []);
  const voiceField = useInlineVoiceField({ voice, captureIdPrefix: voicePrefix, targetKind: 'prompt', sceneTabId: sceneId ?? threadKey, text: st.text, onChangeText: handleChangeDockText });
  const dismissCanvasOverlay = useCallback(() => {
    commandBus?.dispatch?.(WORKSPACE_COMMANDS.DISMISS_STYLE_SELECTION);
    commandBus?.dispatch?.(WORKSPACE_COMMANDS.CLEAR_SELECTED_CHANGE_ITEM);
  }, [commandBus]);
  const handleBeforeSubmit = useCallback(async (/** @type {string} */ rawValue) => {
    const trimmed = String(rawValue ?? '').trim();
    if (!trimmed && !voiceField.isListening && !voiceField.hasContent) return null;
    dismissCanvasOverlay();
    return await voiceField.finalizeBeforeSubmit(rawValue);
  }, [voiceField, dismissCanvasOverlay]);
  const handleSubmitSuccess = useCallback(() => {
    dispatch({ type: 'PATCH', patch: { text: '', expanded: true } });
  }, []);

  const thread = usePaneThreadController({
    threadKey,
    contextEnvelope,
    sourceTag: 'pane-direct',
    isPublicReview,
    canCollaborateAgent,
    targetAgent,
    launchState,
    storage,
    selectedBot: controlledSelectedBot,
    onConfirmLaunch,
    onBeforeSubmit: handleBeforeSubmit,
    onSubmitSuccess: handleSubmitSuccess,
    preloadCard: st.expanded,
    store,
  });
  clearSubmitErrorRef.current = thread.clearSubmitError;
  const { turns, capabilities, onlineBotCount, activeSelectedBot, effectiveTargetAgent, selectedSlashIds } = thread;
  const sendDirect = thread.sendThreadMessage;
  const hasCard = turns.length > 0 || st.expanded;
  usePaneDockLifecycle({ threadKey, promptVoiceResult, commandBus, expanded: st.expanded, hasCard, quickPrompt, dispatch, sendDirect, dockRef, capsuleWrapRef });

  const handleToggleVoice = voiceField.toggleVoice;

  if (isPublicReview || !canCollaborateAgent) return null;
  const consumePending = (/** @type {{ targetAgentId?: string | null, targetBotId?: string | null }} */ nextTarget) => {
    const pending = pendingSubmitRef.current; pendingSubmitRef.current = null;
    dispatch({ type: 'PATCH', patch: { hasPendingSubmit: false } });
    if (pending !== null && (nextTarget?.targetAgentId || nextTarget?.targetBotId)) {
      void sendDirect(pending, { targetAgentId: nextTarget.targetAgentId ?? null, targetBotId: nextTarget.targetBotId ?? null });
    }
  };

  return (
    <div ref={dockRef} className="pane-dock-root" data-testid={`pane-companion-dock-${threadKey}`}>
      <div className="pane-dock-shell" data-testid={`pane-companion-shell-${threadKey}`}>
        {hasCard && (
          <PaneDockExpandedCard
            threadKey={threadKey}
            title={title}
            expanded={st.expanded}
            agents={agents}
            activeSession={effectiveTargetAgent}
            launchState={launchState}
            storage={storage}
            canCollaborateAgent={canCollaborateAgent}
            activeSelectedBot={activeSelectedBot}
            onSelectBot={onSelectBot}
            onSelectSession={onSelectSession}
            renderInlineChips={renderInlineChips}
            store={store}
            onToggle={() => dispatch({ type: 'PATCH', patch: { expanded: !st.expanded } })}
            onCollapse={() => dispatch({ type: 'PATCH', patch: { expanded: false } })}
          />
        )}
        <div ref={capsuleWrapRef} className="pane-dock-capsule-wrap">
          <CompanionCapsule
            text={st.text} onChangeText={handleChangeDockText}
            placeholder={placeholder} submitting={thread.submitting} canSubmit={!thread.submitting && Boolean(st.text.trim() || voiceField.isListening || voiceField.hasContent)}
            selectedSkills={thread.selectedSkills} selectedMcps={thread.selectedMcps} selectedSlashIds={selectedSlashIds}
            skills={capabilities?.skills ?? EMPTY} mcps={capabilities?.mcps ?? EMPTY} slashCandidates={capabilities?.slashCandidates ?? null}
            agents={agents} sceneSessions={agents} targetAgent={effectiveTargetAgent} selectedBotId={activeSelectedBot?.botId ?? null}
            launchState={launchState} sceneId={sceneId ?? threadKey} sceneTitle={sceneTitle || title} storage={storage}
            voice={voice} captureIdPrefix={voicePrefix} promptVoicePhase={voiceField.voicePhase} activeDraftId={threadKey} autoFocus={false} alwaysMultiline
            agentPickerOpen={st.agentPickerOpen} agentPickerView={st.agentPickerView} hasPendingSubmit={st.hasPendingSubmit} selectedLaunchConfig={thread.pendingLaunchConfig}
            onInputFocusChange={(/** @type {boolean} */ f) => { if (f) dismissCanvasOverlay(); }}
            onExpandSession={turns.length > 0 ? () => dispatch({ type: 'PATCH', patch: { expanded: !st.expanded } }) : null}
            onAgentPickerViewChange={(/** @type {any} */ v) => { if (v === 'sessions') thread.clearPendingLaunchConfig(); dispatch({ type: 'PATCH', patch: { agentPickerView: v } }); }}
            onAgentPickerOpenChange={(/** @type {any} */ open) => {
              if (!open) { pendingSubmitRef.current = null; dispatch({ type: 'PATCH', patch: { agentPickerOpen: false, hasPendingSubmit: false } }); return; }
              dismissCanvasOverlay();
              dispatch({ type: 'PATCH', patch: { agentPickerOpen: true, agentPickerView: resolveInitialPickerView({ agents, launchAvailable: Boolean(launchState?.available), pendingLaunchConfig: thread.pendingLaunchConfig, hasBots: onlineBotCount > 0 }) } });
            }}
            onSelectionChange={(/** @type {any} */ cfg) => { if (cfg?.agent) thread.setPendingLaunchConfig(cfg); }}
            onSelectBot={(/** @type {any} */ bot) => { const n = thread.selectBot(bot); onSelectBot?.(bot); consumePending({ targetBotId: n?.botId ?? n?.agentId ?? null }); }}
            onSelectSession={(/** @type {any} */ agent) => { thread.selectSession(); onSelectSession?.(agent); consumePending({ targetAgentId: agent?.agentId ?? null }); }}
            onConfirmLaunch={onConfirmLaunch ? async (/** @type {any} */ cfg) => { const res = await onConfirmLaunch(cfg); if (res?.ok) { thread.selectSession(); consumePending({ targetAgentId: res.agentId ?? res.agent?.agentId ?? res.session?.agentId ?? null }); } return res; } : null}
            onToggleSkill={thread.toggleSkill} onToggleMcp={thread.toggleMcp}
            onSelectSlashItem={thread.selectSlashItem} onToggleVoice={handleToggleVoice}
            onSubmit={(/** @type {string} */ val) => { void sendDirect(val); }}
            submitError={thread.submitError?.message || ''} submitErrorCode={thread.submitError?.code ?? null}
            onRetrySubmit={() => thread.retryLastSubmit(st.text)}
            onClearSubmitError={thread.clearSubmitError}
          />
        </div>
      </div>
    </div>
  );
}
