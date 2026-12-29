// @ts-check
import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { requestJsonResponse } from '../lib/request-json.mjs';
import { ESCAPE_PRIORITIES, WORKSPACE_COMMANDS } from '../workspace/workspace-store.mjs';
import { IconButton as RawIconButton, Tooltip as RawTooltip } from '../ui/controls';
import { Glyph as RawGlyph } from '../ui/icons';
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
const IconButton = /** @type {import('react').ComponentType<any>} */ (RawIconButton);
const Tooltip = /** @type {import('react').ComponentType<any>} */ (RawTooltip);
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

/** @param {any} params */
function usePaneDockLifecycle({ threadKey, isPublicReview, canCollaborateAgent, promptVoiceResult, commandBus, expanded, turnsLength, quickPrompt, dispatch, sendDirect, dockRef, store }) {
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
    if (quickPrompt?.nonce && quickPrompt.nonce !== lastQuickNonceRef.current) {
      lastQuickNonceRef.current = quickPrompt.nonce;
      if (typeof quickPrompt.text === 'string' && quickPrompt.text.trim()) void sendDirect(quickPrompt.text);
    }
    const el = dockRef.current;
    if (!el || typeof ResizeObserver !== 'function') return undefined;
    const update = () => {
      const height = Math.ceil(el.offsetHeight || 84);
      el.parentElement?.style.setProperty('--pane-dock-height', `${height}px`);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [dockRef, expanded, turnsLength, quickPrompt, sendDirect]);
}

/** @param {any} props */
function PaneDockExpandedCard({ threadKey, title, agents, activeSession, launchState, storage, canCollaborateAgent, voice, promptVoiceResult, activeSelectedBot, onSelectBot, onSelectSession, sendDirect, renderInlineChips, store, onCollapse }) {
  const cardVoicePrefix = paneCardVoiceCapturePrefix(threadKey);
  const [cardText, setCardText] = useState('');
  const [cardSyncKey, setCardSyncKey] = useState(0);
  const handleChangeCardText = useCallback((/** @type {string} */ next) => setCardText(next), []);
  const handleVoiceSyncCardText = useCallback((/** @type {string} */ next) => {
    setCardText(next);
    setCardSyncKey(k => k + 1);
  }, []);
  const cardVoiceField = useInlineVoiceField({
    voice, captureIdPrefix: cardVoicePrefix, targetKind: 'prompt', sceneTabId: threadKey,
    text: cardText, onChangeText: handleVoiceSyncCardText,
  });
  const scopedCardVoice = promptVoiceResult && typeof promptVoiceResult.captureId === 'string' && promptVoiceResult.captureId.startsWith(cardVoicePrefix)
    ? promptVoiceResult
    : null;
  return (
    <div className="pane-dock-card" data-testid={`pane-companion-card-${threadKey}`}>
      <div className="pane-dock-card-head">
        <span className="pane-dock-card-title"><Glyph name="MessagesSquare" size={13} /><span>{title}</span></span>
        <Tooltip content="收起会话" placement="above" alignment="end" hasHoverIndication={false}>
          <IconButton size="sm" variant="ghost" data-testid={`pane-companion-collapse-${threadKey}`} label="收起会话" icon={<Glyph name="ChevronDown" size={14} />} onClick={onCollapse} />
        </Tooltip>
      </div>
      <div className="pane-dock-card-body">
        <CompanionSessionCard
          sceneId={threadKey} sceneTitle={title} agents={agents} activeSession={activeSession} launchState={launchState}
          storage={storage} canCollaborateAgent={canCollaborateAgent}
          voice={voice} captureIdPrefix={cardVoicePrefix}
          voiceVisible={Boolean(voice?.availability?.visible)}
          voicePhase={cardVoiceField.voicePhase}
          voiceElapsedMs={voice?.state?.elapsedMs ?? 0}
          promptVoiceResult={scopedCardVoice}
          onToggleVoice={voice ? cardVoiceField.toggleVoice : null}
          initialFollowUpText={cardText}
          initialFollowUpKey={`${threadKey}:${cardSyncKey}`}
          onChangeFollowUpText={handleChangeCardText}
          selectedBot={activeSelectedBot} onSelectBot={onSelectBot} onSelectSession={onSelectSession}
          onSendFollowUp={(/** @type {string} */ followUp) => sendDirect(followUp)} renderInlineChips={renderInlineChips} store={store}
        />
      </div>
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

  usePaneDockLifecycle({ threadKey, isPublicReview, canCollaborateAgent, promptVoiceResult, commandBus, expanded: st.expanded, turnsLength: turns.length, quickPrompt, dispatch, sendDirect, dockRef, store });

  const handleToggleVoice = voiceField.toggleVoice;

  if (isPublicReview || !canCollaborateAgent) return null;
  const scopedVoice = isVoiceResultForPane(promptVoiceResult, threadKey) ? promptVoiceResult : null;
  const consumePending = (/** @type {{ targetAgentId?: string | null, targetBotId?: string | null }} */ nextTarget) => {
    const pending = pendingSubmitRef.current; pendingSubmitRef.current = null;
    dispatch({ type: 'PATCH', patch: { hasPendingSubmit: false } });
    if (pending !== null && (nextTarget?.targetAgentId || nextTarget?.targetBotId)) {
      void sendDirect(pending, { targetAgentId: nextTarget.targetAgentId ?? null, targetBotId: nextTarget.targetBotId ?? null });
    }
  };

  return (
    <div ref={dockRef} className="pane-dock-root" data-testid={`pane-companion-dock-${threadKey}`}>
      {st.expanded && <PaneDockExpandedCard threadKey={threadKey} title={title} agents={agents} activeSession={effectiveTargetAgent} launchState={launchState} storage={storage} canCollaborateAgent={canCollaborateAgent} voice={voice} promptVoiceResult={scopedVoice} activeSelectedBot={activeSelectedBot} onSelectBot={onSelectBot} onSelectSession={onSelectSession} sendDirect={sendDirect} renderInlineChips={renderInlineChips} store={store} onCollapse={() => dispatch({ type: 'PATCH', patch: { expanded: false } })} />}
      <div className="pane-dock-capsule-wrap ui-glass">
        <CompanionCapsule
          text={st.text} onChangeText={handleChangeDockText}
          placeholder={placeholder} submitting={st.submitting} canSubmit={!st.submitting && Boolean(st.text.trim() || voiceField.isListening || voiceField.hasContent)}
          selectedSkills={st.selectedSkills} selectedMcps={st.selectedMcps} selectedSlashIds={selectedSlashIds}
          skills={capabilities?.skills ?? EMPTY} mcps={capabilities?.mcps ?? EMPTY} slashCandidates={capabilities?.slashCandidates ?? null}
          agents={agents} sceneSessions={agents} targetAgent={effectiveTargetAgent} selectedBotId={activeSelectedBot?.botId ?? null}
          launchState={launchState} sceneId={sceneId ?? threadKey} sceneTitle={sceneTitle || title} storage={storage}
          voice={voice} captureIdPrefix={voicePrefix} promptVoicePhase={voiceField.voicePhase} activeDraftId={threadKey} autoFocus={false} alwaysMultiline
          agentPickerOpen={st.agentPickerOpen} agentPickerView={st.agentPickerView} hasPendingSubmit={st.hasPendingSubmit} selectedLaunchConfig={st.pendingLaunchConfig}
          onInputFocusChange={(/** @type {boolean} */ f) => { if (f) { dismissCanvasOverlay(); if (turns.length > 0 && !st.expanded) dispatch({ type: 'PATCH', patch: { expanded: true } }); } }}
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
  );
}
