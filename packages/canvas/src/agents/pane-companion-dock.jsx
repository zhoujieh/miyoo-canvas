// @ts-check
import React, { useCallback, useEffect, useMemo, useReducer, useRef } from 'react';
import { requestJsonResponse } from '../lib/request-json.mjs';
import { ESCAPE_PRIORITIES, WORKSPACE_COMMANDS } from '../workspace/workspace-store.mjs';
import { Glyph as RawGlyph } from '../ui/icons';
import {
  AnimatePresence,
  MOTION_DURATION,
  MOTION_EASE,
  motion,
  useReducedMotion,
} from '../ui/motion';
import { isSameLaunchConfig, resolveInitialPickerView } from './agent-launch-model.mjs';
import { CompanionCapsule as RawCompanionCapsule } from './companion-capsule';
import {
  buildPendingLaunchDisplayAgent,
  buildSelectedBotDisplayAgent,
  launchPendingConfigIfNeeded,
  useDefaultBotTarget,
} from './companion-inline-error';
import { CompanionSessionCard as RawCompanionSessionCard } from './companion-session-card';
import { companionStreamStore, useCompanionStreamStore } from './companion-stream-store.mjs';
import { useInlineVoiceField } from '../review/use-inline-voice-field.mjs';
import { SLASH_ITEM_KINDS } from './slash-command-model.mjs';
import './pane-companion-dock.css';

const CompanionCapsule = /** @type {import('react').ComponentType<any>} */ (RawCompanionCapsule);
const CompanionSessionCard = /** @type {import('react').ComponentType<any>} */ (RawCompanionSessionCard);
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
  text: '', expanded: false, submitting: false, submitError: /** @type {{ message: string, code: any } | null} */ (null),
  selectedSkills: /** @type {string[]} */ ([]), selectedMcps: /** @type {string[]} */ ([]),
  agentPickerOpen: false, agentPickerView: 'sessions', pendingLaunchConfig: /** @type {any} */ (null),
  selectedBot: /** @type {any} */ (null), preferSessionTarget: false, hasPendingSubmit: false,
});

/** @param {any} state @param {any} action */
function reduceDockState(state, action) {
  switch (action.type) {
    case 'PATCH': return { ...state, ...action.patch };
    case 'APPEND_VOICE': return { ...state, text: state.text.trim() ? `${state.text.trim()} ${action.text}` : action.text };
    case 'TOGGLE_SKILL': return { ...state, selectedSkills: state.selectedSkills.includes(action.id) ? state.selectedSkills.filter((/** @type {string} */ x) => x !== action.id) : [...state.selectedSkills, action.id] };
    case 'TOGGLE_MCP': return { ...state, selectedMcps: state.selectedMcps.includes(action.id) ? state.selectedMcps.filter((/** @type {string} */ x) => x !== action.id) : [...state.selectedMcps, action.id] };
    case 'ADD_ITEM': {
      const key = action.item?.kind === SLASH_ITEM_KINDS.MCP ? 'selectedMcps' : 'selectedSkills';
      return !action.item || state[key].includes(action.item.id) ? state : { ...state, [key]: [...state[key], action.item.id] };
    }
    case 'SELECT_BOT': return { ...state, pendingLaunchConfig: null, preferSessionTarget: false, selectedBot: action.bot };
    case 'SELECT_SESSION': return { ...state, pendingLaunchConfig: null, preferSessionTarget: true, selectedBot: null };
    case 'SET_LAUNCH': return { ...state, preferSessionTarget: true, selectedBot: null, pendingLaunchConfig: isSameLaunchConfig(state.pendingLaunchConfig, action.cfg) ? state.pendingLaunchConfig : action.cfg };
    default: return state;
  }
}

/**
 * 解析面板直连发送的目标分流，避免把 Bot UUID 误塞进 `targetAgentId`。
 * @param {{ launchedAgentId?: string | null, options?: any, activeSelectedBot?: any, effectiveTargetAgent?: any }} params
 * @returns {{ targetAgentId: string | null, targetBotId: string | null }}
 */
export function resolvePaneDockSubmitTarget({ launchedAgentId = null, options = null, activeSelectedBot = null, effectiveTargetAgent = null } = {}) {
  if (launchedAgentId || options?.targetAgentId) {
    return { targetAgentId: launchedAgentId ?? options.targetAgentId ?? null, targetBotId: null };
  }
  if (options?.targetBotId) {
    return { targetAgentId: null, targetBotId: options.targetBotId };
  }
  if (activeSelectedBot || effectiveTargetAgent?.kind === 'bot') {
    return {
      targetAgentId: null,
      targetBotId: activeSelectedBot?.botId ?? effectiveTargetAgent?.botId ?? activeSelectedBot?.agentId ?? effectiveTargetAgent?.agentId ?? null,
    };
  }
  return { targetAgentId: effectiveTargetAgent?.agentId ?? null, targetBotId: null };
}

const PANE_DOCK_OVERLAY_SELECTOR = '.slash-command-menu, .agent-picker-popover, [data-agent-picker-popover], [data-pane-dock-overlay]';
const PANE_HOST_SELECTOR = '.workspace-right-pane, .req-board-root, .comp-lib-root';

/**
 * 判定滚动/点击事件目标是否位于底部 Dock 与其关联浮层之外，用于自动收起会话列表。
 * @param {EventTarget | null | undefined} target
 * @param {{ contains?: (node: any) => boolean } | null | undefined} dockEl
 * @returns {boolean}
 */
export function shouldAutoCollapsePaneDock(target, dockEl) {
  if (!target) return false;
  if (dockEl && typeof dockEl.contains === 'function' && dockEl.contains(target)) {
    return false;
  }
  const node = /** @type {any} */ (target);
  const el = typeof node.closest === 'function' ? node : node.parentElement;
  if (el && typeof el.closest === 'function' && el.closest(PANE_DOCK_OVERLAY_SELECTOR)) {
    return false;
  }
  return true;
}

/** @param {any} params */
function usePaneDockLifecycle({ threadKey, isPublicReview, canCollaborateAgent, promptVoiceResult, commandBus, expanded, hasCard, quickPrompt, dispatch, sendDirect, dockRef, capsuleWrapRef, store }) {
  const lastVoiceNonceRef = useRef(0);
  const lastQuickNonceRef = useRef(0);

  useEffect(() => {
    if (!isPublicReview && canCollaborateAgent && threadKey) {
      void store.loadSceneThreads({ sceneId: threadKey, sceneGroupId: threadKey, anchorId: threadKey, isPublicReview });
    }
  }, [isPublicReview, canCollaborateAgent, threadKey, store]);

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

  useEffect(() => {
    if (!expanded) return undefined;
    const rootEl = dockRef.current;
    if (!rootEl) return undefined;
    const paneHost = rootEl.closest?.(PANE_HOST_SELECTOR) ?? rootEl.parentElement;
    if (!paneHost || typeof paneHost.addEventListener !== 'function') return undefined;
    const handleOutsideInteract = (/** @type {Event} */ event) => {
      if (!shouldAutoCollapsePaneDock(event.target, dockRef.current)) return;
      dispatch({ type: 'PATCH', patch: { expanded: false } });
    };
    paneHost.addEventListener('scroll', handleOutsideInteract, { capture: true, passive: true });
    paneHost.addEventListener('wheel', handleOutsideInteract, { capture: true, passive: true });
    paneHost.addEventListener('touchmove', handleOutsideInteract, { capture: true, passive: true });
    paneHost.addEventListener('pointerdown', handleOutsideInteract, { capture: true });
    return () => {
      paneHost.removeEventListener('scroll', handleOutsideInteract, { capture: true });
      paneHost.removeEventListener('wheel', handleOutsideInteract, { capture: true });
      paneHost.removeEventListener('touchmove', handleOutsideInteract, { capture: true });
      paneHost.removeEventListener('pointerdown', handleOutsideInteract, { capture: true });
    };
  }, [expanded, dockRef, dispatch]);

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

  return (
    <div className="pane-dock-card" data-testid={`pane-companion-card-${threadKey}`} data-expanded={isExpanded ? 'true' : 'false'}>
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
              <CompanionSessionCard
                sceneId={threadKey} sceneTitle={title} agents={agents} activeSession={activeSession} launchState={launchState}
                storage={storage} canCollaborateAgent={canCollaborateAgent}
                selectedBot={activeSelectedBot} onSelectBot={onSelectBot} onSelectSession={onSelectSession}
                onSendFollowUp={null} renderInlineChips={renderInlineChips} store={store}
              />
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
  const lastFailedSubmitRef = useRef(/** @type {{ value: string, options: any } | null} */ (null));
  const dockRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const capsuleWrapRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const turns = useCompanionStreamStore((/** @type {any} */ s) => s.turnsByScene[threadKey] ?? EMPTY, store);
  const capabilities = useCompanionStreamStore((/** @type {any} */ s) => s.capabilities, store);
  const voicePrefix = paneCapsuleVoiceCapturePrefix(threadKey);
  const handleChangeDockText = useCallback((/** @type {string} */ next) => dispatch({ type: 'PATCH', patch: { text: next, submitError: null } }), []);
  const voiceField = useInlineVoiceField({ voice, captureIdPrefix: voicePrefix, targetKind: 'prompt', sceneTabId: sceneId ?? threadKey, text: st.text, onChangeText: handleChangeDockText });
  const dismissCanvasOverlay = useCallback(() => {
    commandBus?.dispatch?.(WORKSPACE_COMMANDS.DISMISS_STYLE_SELECTION);
    commandBus?.dispatch?.(WORKSPACE_COMMANDS.CLEAR_SELECTED_CHANGE_ITEM);
  }, [commandBus]);

  const isBotControlled = controlledSelectedBot !== undefined;
  const { defaultBot, onlineBotCount } = useDefaultBotTarget({ launchState, storage, sceneId: threadKey, enabled: !isBotControlled });
  const activeSelectedBot = st.pendingLaunchConfig?.agent ? null : (isBotControlled ? controlledSelectedBot : (st.preferSessionTarget ? null : (st.selectedBot ?? (targetAgent?.kind === 'bot' ? targetAgent : defaultBot))));
  const effectiveTargetAgent = st.pendingLaunchConfig?.agent ? buildPendingLaunchDisplayAgent(st.pendingLaunchConfig, launchState) : (activeSelectedBot ?? targetAgent);
  const selectedSlashIds = useMemo(() => new Set([...st.selectedSkills.map((/** @type {string} */ id) => `${SLASH_ITEM_KINDS.SKILL}:${id}`), ...st.selectedMcps.map((/** @type {string} */ id) => `${SLASH_ITEM_KINDS.MCP}:${id}`)]), [st.selectedSkills, st.selectedMcps]);

  const sendDirect = useCallback(async (/** @type {string} */ rawValue, /** @type {any} */ options = null) => {
    let trimmed = String(rawValue ?? '').trim();
    if ((!trimmed && !voiceField.isListening && !voiceField.hasContent) || st.submitting || isPublicReview) return false;
    dispatch({ type: 'PATCH', patch: { submitting: true, submitError: null } });
    dismissCanvasOverlay();
    try {
      trimmed = await voiceField.finalizeBeforeSubmit(rawValue);
      if (!trimmed) return false;
      const launched = await launchPendingConfigIfNeeded({ pendingLaunchConfig: st.pendingLaunchConfig, explicitTargetAgentId: options?.targetAgentId ?? null, onConfirmLaunch, onLaunched: () => dispatch({ type: 'SELECT_SESSION' }) });
      if (!launched.ok) { dispatch({ type: 'PATCH', patch: { submitError: { message: launched.message || '启动会话失败', code: launched.code ?? null } } }); return false; }
      const { targetAgentId, targetBotId } = resolvePaneDockSubmitTarget({ launchedAgentId: launched.agentId ?? null, options, activeSelectedBot, effectiveTargetAgent });
      const { ok, payload } = await requestJsonResponse('/api/threads', { method: 'POST', withPageToken: true, body: { threadKey, displayText: trimmed, contextEnvelope, deliveryMode: 'steer', targetAgentId, targetBotId, selectedSkills: st.selectedSkills, selectedMcps: st.selectedMcps } });
      if (!ok) { lastFailedSubmitRef.current = { value: trimmed, options }; dispatch({ type: 'PATCH', patch: { submitError: { message: payload?.message || '发送失败，请重试', code: payload?.code ?? null } } }); return false; }
      lastFailedSubmitRef.current = null;
      dispatch({ type: 'PATCH', patch: { text: '', expanded: true } });
      if (payload?.turnId) store.upsertSceneTurns(threadKey, [{ turnId: payload.turnId, agentId: payload.agentId ?? targetAgentId ?? targetBotId, anchorIds: [threadKey], messages: [{ index: 0, id: null, role: 'user', kind: 'message', text: trimmed, ts: new Date().toISOString() }], replyExcerpt: '', status: 'running', source: 'pane-direct', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }], { merge: true });
      return true;
    } catch {
      lastFailedSubmitRef.current = { value: trimmed, options };
      dispatch({ type: 'PATCH', patch: { submitError: { message: '发送失败，请检查服务连接', code: 'NETWORK_ERROR' } } });
      return false;
    } finally { dispatch({ type: 'PATCH', patch: { submitting: false } }); }
  }, [st.submitting, st.pendingLaunchConfig, st.selectedSkills, st.selectedMcps, isPublicReview, dismissCanvasOverlay, onConfirmLaunch, activeSelectedBot, effectiveTargetAgent, threadKey, contextEnvelope, store, voiceField]);

  const hasCard = turns.length > 0 || st.expanded;
  usePaneDockLifecycle({ threadKey, isPublicReview, canCollaborateAgent, promptVoiceResult, commandBus, expanded: st.expanded, hasCard, quickPrompt, dispatch, sendDirect, dockRef, capsuleWrapRef, store });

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
            placeholder={placeholder} submitting={st.submitting} canSubmit={!st.submitting && Boolean(st.text.trim() || voiceField.isListening || voiceField.hasContent)}
            selectedSkills={st.selectedSkills} selectedMcps={st.selectedMcps} selectedSlashIds={selectedSlashIds}
            skills={capabilities?.skills ?? EMPTY} mcps={capabilities?.mcps ?? EMPTY} slashCandidates={capabilities?.slashCandidates ?? null}
            agents={agents} sceneSessions={agents} targetAgent={effectiveTargetAgent} selectedBotId={activeSelectedBot?.botId ?? null}
            launchState={launchState} sceneId={sceneId ?? threadKey} sceneTitle={sceneTitle || title} storage={storage}
            voice={voice} captureIdPrefix={voicePrefix} promptVoicePhase={voiceField.voicePhase} activeDraftId={threadKey} autoFocus={false} alwaysMultiline
            agentPickerOpen={st.agentPickerOpen} agentPickerView={st.agentPickerView} hasPendingSubmit={st.hasPendingSubmit} selectedLaunchConfig={st.pendingLaunchConfig}
            onInputFocusChange={(/** @type {boolean} */ f) => { if (f) dismissCanvasOverlay(); }}
            onExpandSession={turns.length > 0 ? () => dispatch({ type: 'PATCH', patch: { expanded: !st.expanded } }) : null}
            onAgentPickerViewChange={(/** @type {any} */ v) => dispatch({ type: 'PATCH', patch: { agentPickerView: v, ...(v === 'sessions' ? { pendingLaunchConfig: null } : null) } })}
            onAgentPickerOpenChange={(/** @type {any} */ open) => {
              if (!open) { pendingSubmitRef.current = null; dispatch({ type: 'PATCH', patch: { agentPickerOpen: false, hasPendingSubmit: false } }); return; }
              dismissCanvasOverlay();
              dispatch({ type: 'PATCH', patch: { agentPickerOpen: true, agentPickerView: resolveInitialPickerView({ agents, launchAvailable: Boolean(launchState?.available), pendingLaunchConfig: st.pendingLaunchConfig, hasBots: onlineBotCount > 0 }) } });
            }}
            onSelectionChange={(/** @type {any} */ cfg) => { if (cfg?.agent) dispatch({ type: 'SET_LAUNCH', cfg }); }}
            onSelectBot={(/** @type {any} */ bot) => { const n = buildSelectedBotDisplayAgent(bot); dispatch({ type: 'SELECT_BOT', bot: n }); onSelectBot?.(bot); consumePending({ targetBotId: n?.botId ?? n?.agentId ?? null }); }}
            onSelectSession={(/** @type {any} */ agent) => { dispatch({ type: 'SELECT_SESSION' }); onSelectSession?.(agent); consumePending({ targetAgentId: agent?.agentId ?? null }); }}
            onConfirmLaunch={onConfirmLaunch ? async (/** @type {any} */ cfg) => { const res = await onConfirmLaunch(cfg); if (res?.ok) { dispatch({ type: 'SELECT_SESSION' }); consumePending({ targetAgentId: res.agentId ?? res.agent?.agentId ?? res.session?.agentId ?? null }); } return res; } : null}
            onToggleSkill={(/** @type {string} */ id) => dispatch({ type: 'TOGGLE_SKILL', id })} onToggleMcp={(/** @type {string} */ id) => dispatch({ type: 'TOGGLE_MCP', id })}
            onSelectSlashItem={(/** @type {any} */ item) => dispatch({ type: 'ADD_ITEM', item })} onToggleVoice={handleToggleVoice}
            onSubmit={(/** @type {string} */ val) => { void sendDirect(val); }}
            submitError={st.submitError?.message || ''} submitErrorCode={st.submitError?.code ?? null}
            onRetrySubmit={() => { const last = lastFailedSubmitRef.current; void sendDirect(last?.value ?? st.text, last?.options ?? null); }}
            onClearSubmitError={() => { lastFailedSubmitRef.current = null; dispatch({ type: 'PATCH', patch: { submitError: null } }); }}
          />
        </div>
      </div>
    </div>
  );
}
