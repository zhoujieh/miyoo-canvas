// @ts-check
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef } from 'react';
import { Button, LibraryEmptyState } from '../ui/controls';
import { ChatLayout } from '../ui/rich-controls';
import { Glyph } from '../ui/icons';
import { matchesVoiceCapture, useInlineVoiceField } from '../review/use-inline-voice-field.mjs';
import { CAPSULE_SINGLE_LINE_HEIGHT, useComposerMultiline } from '../ui/companion-composer';
import { isImeComposingKeyEvent } from '../review/annotation-input';
import { AnimatePresence } from '../ui/motion';
import { isSameLaunchConfig } from './agent-launch-model.mjs';
import { buildPendingLaunchDisplayAgent, buildSelectedBotDisplayAgent, launchPendingConfigIfNeeded, useDefaultBotTarget } from './companion-inline-error';
import { SlashCommandMenu, useSlashCommandTrigger } from './slash-command-menu';
import { companionStreamStore, useCompanionStreamStore } from './companion-stream-store.mjs';
import { formatUserBubbleText, normalizeDirectErrorCopy } from './direct-error-copy.mjs';
import {
  TERMINAL_TURN_STATUSES,
  computeScrollTopForTarget,
  createSessionCardUiState,
  getFocusScrollKindRank,
  groupItemsByTurnId,
  reduceSessionCardUi,
  resolveCardStyleContext,
  resolveCardVisibleAsks,
  resolveCompanionFocusScrollTarget,
  resolveFallbackFocusItems,
  resolveTurnPresentation,
} from './companion-session-card-model.mjs';
import { CompanionSessionTurnsView, renderCompanionSessionComposerView } from './companion-session-card-views';
import '../ui/companion-session-card.css';

/** @public */
export { formatUserBubbleText, normalizeDirectErrorCopy, resolveTurnPresentation };

const EMPTY = /** @type {readonly any[]} */ (Object.freeze([]));
const COMPOSER_MAX_HEIGHT = 120;
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

/** @param {any} params */
function useSessionCardFocusScroll({ layoutRef, settledScrollKindRef, prevFocusKeyRef, sceneId, focusTurnId, focusItemIds, focusKey, turnsLength, changeItemsLength, tailTurnSig = '' }) {
  useIsomorphicLayoutEffect(() => { settledScrollKindRef.current = null; }, [sceneId, settledScrollKindRef]);
  useIsomorphicLayoutEffect(() => {
    const container = layoutRef.current;
    if (!container) return;
    const hasFocusTarget = Boolean(focusTurnId || focusItemIds.length > 0);
    const prevKey = typeof prevFocusKeyRef.current === 'string' ? prevFocusKeyRef.current : '';
    const [prevFocus, prevTail = ''] = prevKey.split('\u0001');
    if (focusKey !== prevFocus) {
      if (hasFocusTarget || settledScrollKindRef.current === null) settledScrollKindRef.current = null;
    }
    prevFocusKeyRef.current = `${focusKey}\u0001${tailTurnSig}`;
    if (hasFocusTarget) {
      const matched = resolveCompanionFocusScrollTarget(container, { focusTurnId, focusItemIds });
      if (!matched) return;
      if (settledScrollKindRef.current !== null && getFocusScrollKindRank(matched.kind) <= getFocusScrollKindRank(settledScrollKindRef.current)) return;
      container.scrollTop = computeScrollTopForTarget(container, matched.element);
      settledScrollKindRef.current = matched.kind;
      return;
    }
    if (turnsLength === 0) return;
    if (settledScrollKindRef.current === null) {
      container.scrollTop = container.scrollHeight;
      settledScrollKindRef.current = 'bottom';
      return;
    }
    if (tailTurnSig && tailTurnSig !== prevTail) {
      const distToBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
      if (distToBottom <= 180) container.scrollTop = container.scrollHeight;
    }
  }, [layoutRef, settledScrollKindRef, prevFocusKeyRef, sceneId, focusTurnId, focusItemIds, focusKey, turnsLength, changeItemsLength, tailTurnSig]);

  useEffect(() => {
    if ((!focusTurnId && !focusItemIds.length) || typeof requestAnimationFrame !== 'function') return undefined;
    const rafId = requestAnimationFrame(() => {
      const container = layoutRef.current;
      if (!container) return;
      const matched = resolveCompanionFocusScrollTarget(container, { focusTurnId, focusItemIds });
      if (!matched) return;
      container.scrollTop = computeScrollTopForTarget(container, matched.element);
      settledScrollKindRef.current = matched.kind;
    });
    return () => { cancelAnimationFrame(rafId); };
  }, [layoutRef, settledScrollKindRef, sceneId, focusTurnId, focusItemIds, focusKey, turnsLength, changeItemsLength]);
}

/**
 * 随行 AI 阶段 ③ 完整会话卡（严格对齐 `@astryxdesign/core/Chat` 官方组件规范）。
 * @param {any} props
 */
export function CompanionSessionCard(/** @type {any} */ {
  sceneId,
  sceneTitle = '',
  sceneBoardIds = EMPTY,
  focusTurnId = null,
  focusItems = EMPTY,
  changeItems = EMPTY,
  styleSummary = null,
  styleDiffs = EMPTY,
  pendingStyleItemIds = EMPTY,
  onUndoPendingStyles = null,
  initialFollowUpText = '',
  initialFollowUpKey = '',
  onChangeFollowUpText = null,
  agents = EMPTY,
  activeSession = null,
  launchState = null,
  storage = null,
  canCollaborateAgent = true,
  voice = null,
  captureIdPrefix = 'companion:followup:',
  voiceVisible = false,
  voicePhase = 'idle',
  voiceElapsedMs = 0,
  promptVoiceResult = null,
  onToggleVoice = null,
  onSelectSession = null,
  onCreateSession = null,
  onSendFollowUp = null,
  onRestoreAnchor = null,
  onVerifyItem = null, onDismissItem = null,
  onDirtyChange = null,
  selectedSkills = EMPTY,
  selectedMcps = EMPTY,
  selectedSlashIds = EMPTY,
  skills = EMPTY,
  mcps = EMPTY,
  slashCandidates = null,
  onRemoveSkill = null,
  onRemoveMcp = null,
  onSelectSlashItem = null,
  onSlashOpenChange = null,
  slashMenu = null,
  renderSlashMenu = null,
  onInputKeyDown = null,
  inputCaretChange = null,
  submitError = '',
  submitErrorCode = null,
  onRetrySubmit = null,
  onClearSubmitError = null,
  onAskUserAnswered = null,
  selectedBot = undefined, onSelectBot = null, renderInlineChips = null,
  emptyTitle = '本场景热会话已就绪', emptyDescription = '直接描述想修改的界面或体验，回车发送', store = companionStreamStore,
}) {
  const [ui, dispatchUi] = useReducer(
    reduceSessionCardUi,
    initialFollowUpText,
    draft => createSessionCardUiState({ initialFollowUpText: draft }),
  );
  const layoutRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const inputRef = useRef(/** @type {HTMLTextAreaElement | null} */ (null));
  const composerShellRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const settledScrollKindRef = useRef(/** @type {'bottom' | 'turn' | 'change-row' | 'verify-row' | null} */ (null));
  const prevFocusKeyRef = useRef('');
  const prevFollowUpKeyRef = useRef(initialFollowUpKey);
  const lastVoiceNonceRef = useRef(0);

  const updateFollowUpText = useCallback((/** @type {any} */ nextVal, /** @type {any} */ { notifyDraft = true } = {}) => {
    const resolved = typeof nextVal === 'function' ? nextVal(ui.followUpText) : String(nextVal ?? '');
    dispatchUi({ type: 'SET_FOLLOW_UP_TEXT', value: resolved });
    if (notifyDraft) onChangeFollowUpText?.(resolved);
  }, [ui.followUpText, onChangeFollowUpText]);

  useEffect(() => {
    if (prevFollowUpKeyRef.current === initialFollowUpKey) return;
    prevFollowUpKeyRef.current = initialFollowUpKey;
    dispatchUi({ type: 'SET_FOLLOW_UP_TEXT', value: String(initialFollowUpText ?? '') });
  }, [initialFollowUpKey, initialFollowUpText]);

  const turns = useCompanionStreamStore(state => state.turnsByScene[sceneId] ?? EMPTY, store);
  const streamingByTurn = useCompanionStreamStore(state => state.streamingByTurn, store);
  const askQueue = useCompanionStreamStore(state => state.askUserQueue, store);
  const initialStreamingTurnIdsRef = useRef(/** @type {Set<string> | null} */ (null));
  if (initialStreamingTurnIdsRef.current === null) {
    initialStreamingTurnIdsRef.current = new Set(
      Object.entries(streamingByTurn)
        .filter(([, entry]) => entry?.status === 'streaming')
        .map(([id]) => id),
    );
  }

  useEffect(() => {
    if (!promptVoiceResult || promptVoiceResult.target !== 'followup' || !promptVoiceResult.nonce) return;
    if (promptVoiceResult.captureId && !matchesVoiceCapture(promptVoiceResult.captureId, captureIdPrefix)) return;
    if (promptVoiceResult.nonce === lastVoiceNonceRef.current) return;
    lastVoiceNonceRef.current = promptVoiceResult.nonce;
    const incoming = String(promptVoiceResult.text ?? '').trim();
    if (!incoming) return;
    dispatchUi({
      type: 'SET_FOLLOW_UP_TEXT',
      updater: (/** @type {string} */ prev) => {
        const merged = prev.trim() ? `${prev.trim()} ${incoming}` : incoming;
        onChangeFollowUpText?.(merged);
        return merged;
      },
    });
  }, [promptVoiceResult, captureIdPrefix, onChangeFollowUpText]);

  const voiceField = useInlineVoiceField({
    voice, captureIdPrefix, targetKind: 'prompt', sceneTabId: sceneId,
    text: ui.followUpText, onChangeText: updateFollowUpText, legacyVoicePhase: voicePhase,
  });

  const sceneTurnIds = useMemo(() => new Set(turns.map((/** @type {any} */ t) => t?.turnId).filter(Boolean)), [turns]);
  const visibleAsks = useMemo(
    () => resolveCardVisibleAsks({ askQueue, focusTurnId, sceneId, sceneBoardIds, agentId: activeSession?.agentId ?? null, sceneTurnIds }),
    [askQueue, focusTurnId, sceneId, sceneBoardIds, activeSession?.agentId, sceneTurnIds],
  );
  const hasPendingAsk = visibleAsks.some((/** @type {any} */ ask) => ask.status === 'pending');
  const hasCustomSlashSlot = Boolean(slashMenu || typeof renderSlashMenu === 'function');
  const slash = useSlashCommandTrigger({
    text: ui.followUpText, skills, mcps, slashCandidates, inputRef,
    onChangeText: updateFollowUpText, onSelectSlashItem, onOpenChange: onSlashOpenChange,
    enabled: Boolean(!hasCustomSlashSlot && canCollaborateAgent && onSendFollowUp),
  });
  const anyMenuOpen = Boolean(ui.composerPickerOpen || slash.slashOpen);
  const hasFollowUpText = Boolean(ui.followUpText.trim());

  const isVoiceBusy = Boolean(voiceField.isListening || voiceField.isFinalizingAsr || voiceField.isPolishing);
  useEffect(() => {
    onDirtyChange?.({
      hasInputFocus: ui.inputFocused,
      hasText: hasFollowUpText,
      isComposing: ui.composing,
      isRecording: isVoiceBusy,
      hasOpenSubmenu: anyMenuOpen,
      hasPendingAskUser: hasPendingAsk,
    });
  }, [ui.inputFocused, hasFollowUpText, ui.composing, isVoiceBusy, anyMenuOpen, hasPendingAsk, onDirtyChange]);

  const focusItemIds = useMemo(
    () => (Array.isArray(focusItems) ? focusItems.map((/** @type {any} */ item) => item?.id).filter(Boolean) : EMPTY),
    [focusItems],
  );
  const focusItemIdsKey = focusItemIds.join('\0');
  const focusKey = `${focusTurnId || ''}\n${focusItemIdsKey}`;

  const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  useSessionCardFocusScroll({
    layoutRef, settledScrollKindRef, prevFocusKeyRef, sceneId, focusTurnId, focusItemIds, focusKey,
    turnsLength: turns.length, changeItemsLength: changeItems.length,
    tailTurnSig: lastTurn ? `${turns.length}:${lastTurn.turnId}:${lastTurn.status}:${(lastTurn.replyExcerpt || '').length}:${(streamingByTurn[lastTurn.turnId]?.text || '').length}` : '',
  });

  const itemsByTurnId = useMemo(() => groupItemsByTurnId(changeItems, ui.verifiedItemIds), [changeItems, ui.verifiedItemIds]);
  const fallbackFocusItems = useMemo(() => resolveFallbackFocusItems(focusItems, focusTurnId, turns, ui.verifiedItemIds), [focusItems, focusTurnId, turns, ui.verifiedItemIds]);
  const runItemActionWithHide = useCallback(async (/** @type {any} */ item, /** @type {any} */ handler) => { if (!item?.id || !handler) return false; const ok = await handler(item); if (ok !== false) dispatchUi({ type: 'MARK_VERIFIED', id: item.id }); return ok; }, []);
  const handleVerifyItemWithHide = useCallback((/** @type {any} */ item) => runItemActionWithHide(item, onVerifyItem), [runItemActionWithHide, onVerifyItem]);
  const handleDismissItemWithHide = useCallback((/** @type {any} */ item) => runItemActionWithHide(item, onDismissItem), [runItemActionWithHide, onDismissItem]);

  const isInlineVoice = voiceField.isInlineVoice;
  const isInlineListening = voiceField.isListening;
  const displayFollowUpText = voiceField.displayText;
  const effectiveToggleVoice = onToggleVoice ?? (voice ? voiceField.toggleVoice : null);
  const hasVoiceTrigger = Boolean(voiceVisible && effectiveToggleVoice && (isInlineVoice || voiceField.voicePhase !== 'recording'));
  useComposerMultiline({ inputRef, text: displayFollowUpText, singleLineBudgetPx: hasVoiceTrigger ? 256 : 288, singleLineHeight: CAPSULE_SINGLE_LINE_HEIGHT, maxHeight: COMPOSER_MAX_HEIGHT, alwaysMultiline: true, resetKey: initialFollowUpKey });

  const hasPendingStyles = Array.isArray(pendingStyleItemIds) && pendingStyleItemIds.length > 0;
  const isBotControlled = selectedBot !== undefined;
  const { defaultBot, onlineBotCount } = useDefaultBotTarget({ launchState, storage, sceneId, enabled: !isBotControlled });
  const activeBotTarget = ui.pendingLaunchConfig?.agent
    ? null
    : (isBotControlled ? selectedBot : (ui.preferSessionTarget ? null : (ui.localSelectedBot ?? (activeSession?.kind === 'bot' ? activeSession : defaultBot))));

  const handleSend = async (submittedValue = displayFollowUpText) => {
    const trimmed = String(submittedValue ?? displayFollowUpText ?? '').trim();
    if (/** @type {any} */ (lastVoiceNonceRef).sendingLock || (!trimmed && !hasPendingStyles && !isInlineListening && !voiceField.hasContent) || ui.sending || !onSendFollowUp) return;
    /** @type {any} */ (lastVoiceNonceRef).sendingLock = true;
    dispatchUi({ type: 'SET_FIELD', key: 'sending', value: true });
    try {
      let targetAgentId = activeBotTarget?.agentId ?? null;
      if (ui.pendingLaunchConfig?.agent && onCreateSession) {
        const launched = await launchPendingConfigIfNeeded({ pendingLaunchConfig: ui.pendingLaunchConfig, onConfirmLaunch: onCreateSession, groupId: sceneId, groupTitle: sceneTitle });
        if (!launched.ok) return;
        targetAgentId = launched.agentId;
        dispatchUi({ type: 'LAUNCH_SUCCEEDED', clearPending: true });
      }
      const finalized = await voiceField.finalizeBeforeSubmit(trimmed);
      if (!finalized && !hasPendingStyles) return;
      const ok = await onSendFollowUp(finalized, targetAgentId ? { targetAgentId } : undefined);
      if (ok !== false) {
        dispatchUi({ type: 'SET_FOLLOW_UP_TEXT', value: '' });
        inputCaretChange?.(0, '');
      }
    } finally {
      /** @type {any} */ (lastVoiceNonceRef).sendingLock = false;
      dispatchUi({ type: 'SET_FIELD', key: 'sending', value: false });
    }
  };

  const emitCaretChange = useCallback((/** @type {any} */ event) => {
    if (typeof inputCaretChange !== 'function') return;
    const el = event?.currentTarget;
    const value = el?.value ?? ui.followUpText;
    inputCaretChange(Number.isFinite(el?.selectionStart) ? el.selectionStart : value.length, value);
  }, [inputCaretChange, ui.followUpText]);

  const handleInputKeyDown = (/** @type {any} */ event) => {
    if (isImeComposingKeyEvent(event)) return;
    if (!hasCustomSlashSlot && slash.handleKeyDown(event)) return;
    voiceField.editorHandlers.onKeyDown(event);
    onInputKeyDown?.(event);
    if (event.defaultPrevented) return;
    if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault(); void handleSend(displayFollowUpText);
    }
  };

  const handleSelectBot = useCallback((/** @type {any} */ bot) => {
    dispatchUi({ type: 'SELECT_BOT', bot: buildSelectedBotDisplayAgent(bot) });
    onSelectBot?.(bot);
  }, [onSelectBot]);

  const sessionLabel = activeSession?.displayName || activeSession?.name || activeSession?.sessionTitle || sceneTitle || '场景会话';
  const linkedSession = ui.pendingLaunchConfig?.agent
    ? buildPendingLaunchDisplayAgent(ui.pendingLaunchConfig, launchState)
    : (activeBotTarget || (activeSession && (activeSession.agentId || activeSession.botId || activeSession.brand || activeSession.name || activeSession.displayName) ? activeSession : null));
  const isBotLinked = Boolean(linkedSession && (linkedSession.kind === 'bot' || linkedSession.connectionMode === 'bot' || linkedSession.botId));
  const followUpTriggerLabel = linkedSession
    ? (isBotLinked ? `当前 Bot：${linkedSession.displayName || linkedSession.name || linkedSession.botId || 'Bot'}` : `当前会话：${sessionLabel}`)
    : '选择会话与模型';

  const { hasStyleContext } = resolveCardStyleContext({ styleDiffs, styleSummary });
  const resolvedSlashMenu = slashMenu ?? (typeof renderSlashMenu === 'function'
    ? renderSlashMenu({ value: ui.followUpText, setValue: updateFollowUpText, onChange: updateFollowUpText, isDisabled: ui.sending, anchorRef: composerShellRef })
    : (
      <AnimatePresence>
        {slash.slashOpen && (
          <SlashCommandMenu
            key="slash-menu" ref={slash.menuRef} anchorRef={composerShellRef} inputRef={inputRef} items={slash.slashItems}
            selectedIds={selectedSlashIds} query={slash.query} resetKey={slash.slashSig} placement="top"
            onSelect={slash.handleChooseSlashItem} onClose={slash.closeSlashMenu}
          />
        )}
      </AnimatePresence>
    ));

  const followUpComposer = canCollaborateAgent && onSendFollowUp ? renderCompanionSessionComposerView({
      composerShellRef, inputRef, ui, dispatchUi,
      resolvedSlashMenu, submitError, submitErrorCode,
      onRetrySubmit, onClearSubmitError, styleDiffs,
      styleSummary, selectedSkills, selectedMcps,
      onUndoPendingStyles, onRemoveSkill, onRemoveMcp,
      launchState, agents, activeSession, activeBotTarget,
      isBotLinked, linkedSession, followUpTriggerLabel,
      sceneId, sceneTitle, storage, onlineBotCount,
      onSelectBot: handleSelectBot, onSelectSession, onCreateSession,
      hasVoiceTrigger, isInlineVoice, isInlineListening,
      voice, voiceField, voicePhase: voiceField.voicePhase, voiceElapsedMs, onToggleVoice: effectiveToggleVoice,
      displayFollowUpText, hasPendingStyles, hasStyleContext,
      hasCustomSlashSlot, slash, inputCaretChange,
      emitCaretChange, updateFollowUpText,
      handleInputKeyDown, handleSend,
  }) : null;

  const hasAnyContent = turns.length > 0 || fallbackFocusItems.length > 0 || visibleAsks.length > 0;
  const emptyState = (
    <div className="csc-empty-state" data-testid="companion-session-empty-state">
      <LibraryEmptyState isCompact headingLevel={4} icon={<Glyph name="MessagesSquare" size={20} />} title={emptyTitle} description={emptyDescription} />
    </div>
  );

  // 保持 isSameLaunchConfig/TERMINAL_TURN_STATUSES 引用对齐旧行为
  void isSameLaunchConfig;
  void TERMINAL_TURN_STATUSES;

  return (
    <section className="companion-session-card csc-root" data-testid="companion-session-card" aria-label="场景 AI 会话">
      {activeSession?.longConversationHint && (
        <div className="csc-long-hint" data-testid="companion-long-conversation-hint">
          <span className="csc-long-hint-text">当前会话轮次较多，可随时开启新会话保持响应轻快</span>
          {onCreateSession && (
            <Button size="sm" variant="ghost" label="新会话" onClick={() => dispatchUi({ type: 'SET_PICKER_VIEW', view: 'create', open: true })} />
          )}
        </div>
      )}
      <div className="csc-body" data-testid="csc-body">
        <ChatLayout ref={layoutRef} density="compact" className="csc-layout" emptyState={emptyState} composer={followUpComposer}>
          {hasAnyContent ? (
            <CompanionSessionTurnsView
              turns={turns} sceneId={sceneId} focusTurnId={focusTurnId} streamingByTurn={streamingByTurn}
              itemsByTurnId={itemsByTurnId} initialStreamingTurnIds={initialStreamingTurnIdsRef.current}
              fallbackFocusItems={fallbackFocusItems} visibleAsks={visibleAsks} store={store}
              onRestoreAnchor={onRestoreAnchor} onVerifyItem={onVerifyItem ? handleVerifyItemWithHide : null} onDismissItem={onDismissItem ? handleDismissItemWithHide : null}
              onAskUserAnswered={onAskUserAnswered}
              renderInlineChips={renderInlineChips}
            />
          ) : null}
        </ChatLayout>
      </div>
    </section>
  );
}
