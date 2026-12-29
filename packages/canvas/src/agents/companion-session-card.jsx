import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  ChatLayout,
  ChatMessage,
  ChatMessageBubble,
  ChatMessageList,
  ChatMessageMetadata,
  ChatSendButton,
  ChatToolCalls,
  IconButton,
  LibraryEmptyState,
  Markdown,
  Text,
} from '../ui/controls';
import { Glyph } from '../ui/icons';
import { VoiceInlineTextEditor } from '../ui/voice-inline-editor';
import { VoiceMicIcon, VoicePill, VoiceWaveStrip } from '../ui/voice-pill';
import { shouldAutoPauseOnKeyDown } from '../review/voice-companion-model.mjs';
import {
  CAPSULE_SINGLE_LINE_HEIGHT,
  CompanionContextDrawer,
  renderCompanionComposerBody,
  useComposerMultiline,
} from '../ui/companion-composer';
import { isImeComposingKeyEvent } from '../review/annotation-input';
import { relativeAnnotationTime } from '../review/annotation-time.mjs';
import { AnimatePresence } from '../ui/motion';
import { AgentPickerPopover } from './agent-picker-popover';
import { isSameLaunchConfig, resolveInitialPickerView } from './agent-launch-model.mjs';
import { AgentTargetIcon } from './agent-status-pill';
import { CompanionAskUserCard } from './companion-ask-user-card';
import { ChangeItemActionRow, CompanionInlineError, buildPendingLaunchDisplayAgent, buildSelectedBotDisplayAgent, launchPendingConfigIfNeeded, useDefaultBotTarget } from './companion-inline-error';
import { SlashCommandMenu, useSlashCommandTrigger } from './slash-command-menu';
import { companionStreamStore, isAskVisibleForScene, useCompanionStreamStore } from './companion-stream-store.mjs';
import {
  SYSTEM_NOTICE_ERROR_RE,
  SYSTEM_RETURN_PREFIX_RE,
  formatUserBubbleText,
  normalizeDirectErrorCopy,
  resolveVisiblePromptText,
} from './direct-error-copy.mjs';
import '../ui/companion-session-card.css';

export { formatUserBubbleText, normalizeDirectErrorCopy };

const EMPTY = Object.freeze([]);
const COMPOSER_MAX_HEIGHT = 120;
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;
const ERROR_TURN_STATUSES = new Set(['error', 'failed', 'returned', 'rejected', 'delivery_failed', 'cancelled', 'timeout']);
const TERMINAL_TURN_STATUSES = new Set(['replied', 'done', ...ERROR_TURN_STATUSES]);

/**
 * 解析单轮回复的语义形态与投递状态标记：
 * - 终态轮次（`replied`/`done`/错误态）即使遗留旧流对象也绝不再标为 `streaming`/`sending`；
 * - 失败/退回/错误/未送达轮次：强制走 `tone: 'error'` 且严禁返回 `status: 'delivered'`（杜绝假双勾），正文归一化为简洁大白话；
 * - 禁止对普通 AI 正文无锚点关键词误判：仅根据错误状态、显式错误字段、`systemNotice` 或系统退回模板前缀判定报错；
 * - 纯系统提示（无 AI 正文仅 systemNotice）：走 `tone: 'system'`；
 * - 流式生成中走 `status: 'sending'`，正常完成回复走 `tone: 'assistant'` + `status: 'delivered'`。
 */
export function resolveTurnPresentation(turn, stream = null) {
  const isTurnTerminal = TERMINAL_TURN_STATUSES.has(turn?.status);
  const isStreaming = !isTurnTerminal && stream?.status === 'streaming';
  const rawAssistantText = (isTurnTerminal ? (turn?.replyExcerpt || stream?.text) : (stream?.text || turn?.replyExcerpt)) || turn?.systemNotice || '';
  const hasErrorStatus = ERROR_TURN_STATUSES.has(turn?.status) || ERROR_TURN_STATUSES.has(stream?.status);
  const hasExplicitError = Boolean(turn?.errorMessage || turn?.errorReason);
  const hasSystemNoticeError = Boolean(turn?.systemNotice && SYSTEM_NOTICE_ERROR_RE.test(turn.systemNotice));
  const trimmedAssistant = rawAssistantText.trim();
  const hasReturnTemplatePrefix = Boolean(trimmedAssistant && SYSTEM_RETURN_PREFIX_RE.test(trimmedAssistant));
  const isError = !isStreaming && (hasErrorStatus || hasExplicitError || hasSystemNoticeError || hasReturnTemplatePrefix);
  const isSystemNotice = !isStreaming && !isError && Boolean(turn?.systemNotice && !stream?.text && !turn?.replyExcerpt);
  const tone = isError ? 'error' : isSystemNotice ? 'system' : 'assistant';
  const status = isStreaming ? 'sending' : (isError || isSystemNotice ? undefined : 'delivered');
  const assistantText = isError
    ? normalizeDirectErrorCopy(rawAssistantText || turn?.errorMessage || '')
    : rawAssistantText;
  return { assistantText, isStreaming, isError, isSystemNotice, tone, status, errorBadge: null };
}

function extractToolCalls(turn, stream) {
  const calls = [];
  const rawMessages = Array.isArray(turn?.messages) ? turn.messages : EMPTY;
  for (let i = 0; i < rawMessages.length; i += 1) {
    const msg = rawMessages[i];
    if (!msg || !['tool', 'tool_call', 'tool_use'].includes(msg.kind)) continue;
    calls.push({
      key: msg.id || `tool-${i}`,
      name: msg.name || msg.toolName || '执行工具',
      status: msg.status === 'error' ? 'error' : (msg.status === 'running' ? 'running' : 'complete'),
      target: msg.text ? msg.text.slice(0, 60) : undefined,
    });
  }
  if (stream?.progress && stream.status === 'streaming') {
    calls.push({
      key: `stream-progress-${turn?.turnId ?? 'live'}`,
      name: stream.progress,
      status: 'running',
    });
  }
  return calls;
}

/**
 * 随行 AI 阶段 ③ 完整会话卡（严格对齐 `@astryxdesign/core/Chat` 官方组件规范）：
 * - 三段式干净布局：极简紧凑顶栏 + `ChatLayout` 唯一滚动主体（托管自动滚动、底部毛玻璃停靠层与回到底部按钮）+ 无框内嵌输入壳；
 * - 仅内部订阅 `companionStreamStore`，避免顶层 Workspace 高频重渲染；
 * - 预留可选扩展 props：`slashMenu` / `renderSlashMenu`、`onInputKeyDown`、`inputCaretChange`（供 Wave 2 挂入 `/` 斜杠命令菜单）。
 */
export function CompanionSessionCard({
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
  onDeleteDraft = null,
  initialFollowUpText = '',
  initialFollowUpKey = '',
  onChangeFollowUpText = null,
  agents = EMPTY,
  activeSession = null,
  launchState = null,
  storage = null,
  canCollaborateAgent = true,
  voice = null,
  voiceVisible = false,
  voicePhase = 'idle',
  voiceElapsedMs = 0,
  promptVoiceResult = null,
  onToggleVoice = null,
  onSelectSession = null,
  onCreateSession = null,
  onSendFollowUp = null,
  onRestoreAnchor = null,
  restoreNotice = null,
  onVerifyItem = null,
  onDismissItem = null,
  onCollapseToComposer = null,
  onClose = null,
  onDirtyChange = null,
  selectedSkills = EMPTY, selectedMcps = EMPTY, selectedSlashIds = EMPTY,
  skills = EMPTY, mcps = EMPTY, slashCandidates = null,
  onRemoveSkill = null, onRemoveMcp = null, onSelectSlashItem = null, onSlashOpenChange = null,
  slashMenu = null, renderSlashMenu = null, onInputKeyDown = null, inputCaretChange = null,
  submitError = '', submitErrorCode = null, onRetrySubmit = null, onClearSubmitError = null,
  onAskUserAnswered = null,
  selectedBot = undefined,
  onSelectBot = null,
  store = companionStreamStore,
}) {
  const [followUpText, setFollowUpText] = useState(() => String(initialFollowUpText ?? ''));
  const [inputFocused, setInputFocused] = useState(false);
  const [composing, setComposing] = useState(false);
  const [sending, setSending] = useState(false);
  const [composerPickerOpen, setComposerPickerOpen] = useState(false);
  const [composerPickerView, setComposerPickerView] = useState('sessions');
  const [pendingLaunchConfig, setPendingLaunchConfig] = useState(null);
  const [localSelectedBot, setLocalSelectedBot] = useState(null);
  const [preferSessionTarget, setPreferSessionTarget] = useState(false);
  const [verifiedItemIds, setVerifiedItemIds] = useState(() => new Set());
  const layoutRef = useRef(null);
  const inputRef = useRef(null);
  const composerShellRef = useRef(null);
  const initialScrollSettledRef = useRef(false);
  const prevFocusTurnIdRef = useRef(focusTurnId);
  const prevFollowUpKeyRef = useRef(initialFollowUpKey);

  const updateFollowUpText = useCallback((nextVal, { notifyDraft = true } = {}) => {
    const resolved = typeof nextVal === 'function' ? nextVal(followUpText) : String(nextVal ?? '');
    setFollowUpText(resolved);
    if (notifyDraft) onChangeFollowUpText?.(resolved);
  }, [followUpText, onChangeFollowUpText]);

  useEffect(() => {
    if (prevFollowUpKeyRef.current === initialFollowUpKey) return;
    prevFollowUpKeyRef.current = initialFollowUpKey;
    setFollowUpText(String(initialFollowUpText ?? ''));
  }, [initialFollowUpKey, initialFollowUpText]);

  // 仅卡片内部订阅流式 Store，隔离高频流式刷新
  const turns = useCompanionStreamStore(state => state.turnsByScene[sceneId] ?? EMPTY, store);
  const streamingByTurn = useCompanionStreamStore(state => state.streamingByTurn, store);
  const askQueue = useCompanionStreamStore(state => state.askUserQueue, store);
  // 记录打开面板前已处于流式态的轮次：仅停留面板期间新发起的最后一条消息展示流式动画，避免展开形变时历史内容闪烁
  const initialStreamingTurnIdsRef = useRef(null);
  if (initialStreamingTurnIdsRef.current === null) {
    initialStreamingTurnIdsRef.current = new Set(
      Object.entries(streamingByTurn)
        .filter(([, entry]) => entry?.status === 'streaming')
        .map(([id]) => id),
    );
  }

  const lastVoiceNonceRef = useRef(0);
  useEffect(() => {
    if (!promptVoiceResult || promptVoiceResult.target !== 'followup' || !promptVoiceResult.nonce) return;
    if (promptVoiceResult.nonce === lastVoiceNonceRef.current) return;
    lastVoiceNonceRef.current = promptVoiceResult.nonce;
    const incoming = String(promptVoiceResult.text ?? '').trim();
    if (!incoming) return;
    setFollowUpText(prev => {
      const merged = prev.trim() ? `${prev.trim()} ${incoming}` : incoming;
      onChangeFollowUpText?.(merged);
      return merged;
    });
  }, [promptVoiceResult, onChangeFollowUpText]);
  useEffect(() => {
    if (!voice?.inlineVoiceEnabled || !voice?.live?.isListening) return;
    const synced = voice.live.finalText;
    if (typeof synced === 'string' && synced !== followUpText && !voice.live.hasDraft) {
      setFollowUpText(synced);
      onChangeFollowUpText?.(synced);
    }
  }, [voice?.inlineVoiceEnabled, voice?.live?.isListening, voice?.live?.finalText, voice?.live?.hasDraft, followUpText, onChangeFollowUpText]);

  const sceneTurnIds = useMemo(
    () => new Set(turns.map(t => t?.turnId).filter(Boolean)),
    [turns],
  );
  const visibleAsks = useMemo(() => {
    const focusTurn = focusTurnId;
    return askQueue.filter(ask => {
      if (!ask) return false;
      if (ask.status !== 'pending' && ask.status !== 'answered') return false;
      if (focusTurn && ask.turnId && ask.turnId !== focusTurn) return false;
      return isAskVisibleForScene(ask, {
        sceneId,
        sceneBoardIds,
        agentId: activeSession?.agentId ?? null,
        focusTurnId: focusTurn,
        sceneTurnIds,
      });
    });
  }, [askQueue, focusTurnId, sceneId, sceneBoardIds, activeSession?.agentId, sceneTurnIds]);

  const hasPendingAsk = visibleAsks.some(ask => ask.status === 'pending');
  const hasCustomSlashSlot = Boolean(slashMenu || typeof renderSlashMenu === 'function');
  const slash = useSlashCommandTrigger({
    text: followUpText, skills, mcps, slashCandidates, inputRef,
    onChangeText: updateFollowUpText, onSelectSlashItem, onOpenChange: onSlashOpenChange,
    enabled: Boolean(!hasCustomSlashSlot && canCollaborateAgent && onSendFollowUp),
  });

  const anyMenuOpen = Boolean(composerPickerOpen || slash.slashOpen);
  const hasFollowUpText = Boolean(followUpText.trim());

  useEffect(() => {
    onDirtyChange?.({
      hasInputFocus: inputFocused,
      hasText: hasFollowUpText,
      isComposing: composing,
      hasOpenSubmenu: anyMenuOpen,
      hasPendingAskUser: hasPendingAsk,
    });
  }, [inputFocused, hasFollowUpText, composing, anyMenuOpen, hasPendingAsk, onDirtyChange]);

  useIsomorphicLayoutEffect(() => {
    initialScrollSettledRef.current = false;
  }, [sceneId]);

  // 首次挂载直接同步落底（或直达目标轮次），严禁首帧平滑慢滚导致内容缓缓上移
  useIsomorphicLayoutEffect(() => {
    const container = layoutRef.current;
    if (!container) return;
    if (!initialScrollSettledRef.current) {
      if (turns.length === 0) return;
      if (focusTurnId && typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
        const target = container.querySelector(`#turn-${CSS.escape(focusTurnId)}`);
        if (target) {
          const offset = Math.max(0, target.offsetTop - Math.max(0, (container.clientHeight - target.offsetHeight) / 2));
          container.scrollTop = offset;
          initialScrollSettledRef.current = true;
          prevFocusTurnIdRef.current = focusTurnId;
          return;
        }
      }
      container.scrollTop = container.scrollHeight;
      initialScrollSettledRef.current = true;
      prevFocusTurnIdRef.current = focusTurnId;
      return;
    }
    if (focusTurnId && focusTurnId !== prevFocusTurnIdRef.current && typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      prevFocusTurnIdRef.current = focusTurnId;
      const target = container.querySelector(`#turn-${CSS.escape(focusTurnId)}`);
      target?.scrollIntoView?.({ block: 'center', behavior: 'auto' });
    }
  }, [sceneId, focusTurnId, turns.length]);

  const itemsByTurnId = useMemo(() => {
    const map = new Map();
    for (const item of changeItems ?? EMPTY) {
      if (!item?.turnId) continue;
      if (item.status === 'verified' || verifiedItemIds.has(item.id)) continue;
      const list = map.get(item.turnId) ?? [];
      list.push(item);
      map.set(item.turnId, list);
    }
    return map;
  }, [changeItems, verifiedItemIds]);

  const fallbackFocusItems = useMemo(() => {
    if (focusTurnId && turns.some(t => t.turnId === focusTurnId)) return EMPTY;
    return Array.isArray(focusItems)
      ? focusItems.filter(item => item && item.status !== 'verified' && !verifiedItemIds.has(item.id))
      : EMPTY;
  }, [focusItems, focusTurnId, turns, verifiedItemIds]);

  const runItemActionWithHide = useCallback(async (item, handler) => {
    if (!item?.id || !handler) return false;
    const ok = await handler(item);
    if (ok !== false) setVerifiedItemIds(prev => (prev.has(item.id) ? prev : new Set([...prev, item.id])));
    return ok;
  }, []);
  const handleVerifyItemWithHide = useCallback(item => runItemActionWithHide(item, onVerifyItem), [runItemActionWithHide, onVerifyItem]);
  const handleDismissItemWithHide = useCallback(item => runItemActionWithHide(item, onDismissItem), [runItemActionWithHide, onDismissItem]);

  const isAnyStreaming = useMemo(() => {
    const lastTurn = turns[turns.length - 1];
    if (!lastTurn || TERMINAL_TURN_STATUSES.has(lastTurn.status)) return false;
    return streamingByTurn[lastTurn.turnId]?.status === 'streaming'
      && !initialStreamingTurnIdsRef.current?.has(lastTurn.turnId);
  }, [turns, streamingByTurn]);

  const isInlineVoice = Boolean(voice?.inlineVoiceEnabled);
  const isInlineListening = Boolean(isInlineVoice && voicePhase === 'recording');
  const displayFollowUpText = isInlineListening && voice?.live?.hasDraft ? voice.live.combinedText : followUpText;
  const hasVoiceTrigger = Boolean(voiceVisible && onToggleVoice && (isInlineVoice || voicePhase !== 'recording'));
  useComposerMultiline({ inputRef, text: displayFollowUpText, singleLineBudgetPx: hasVoiceTrigger ? 256 : 288, singleLineHeight: CAPSULE_SINGLE_LINE_HEIGHT, maxHeight: COMPOSER_MAX_HEIGHT, resetKey: initialFollowUpKey });
  const composerMultiline = true;

  const hasPendingStyles = Array.isArray(pendingStyleItemIds) && pendingStyleItemIds.length > 0;

  const isBotControlled = selectedBot !== undefined;
  const { defaultBot, onlineBotCount } = useDefaultBotTarget({ launchState, storage, sceneId, enabled: !isBotControlled });
  const activeBotTarget = pendingLaunchConfig?.agent
    ? null
    : (isBotControlled ? selectedBot : (preferSessionTarget ? null : (localSelectedBot ?? (activeSession?.kind === 'bot' ? activeSession : defaultBot))));

  const handleSend = async (submittedValue = displayFollowUpText) => {
    const trimmed = String(submittedValue ?? displayFollowUpText ?? '').trim();
    if ((!trimmed && !hasPendingStyles && !isInlineListening) || sending || !onSendFollowUp) return;
    setSending(true);
    try {
      let targetAgentId = activeBotTarget?.agentId ?? null;
      if (pendingLaunchConfig?.agent && onCreateSession) {
        const launched = await launchPendingConfigIfNeeded({ pendingLaunchConfig, onConfirmLaunch: onCreateSession, groupId: sceneId, groupTitle: sceneTitle });
        if (!launched.ok) return;
        targetAgentId = launched.agentId;
        setPendingLaunchConfig(null);
        setLocalSelectedBot(null);
        setComposerPickerOpen(false);
      }
      const ok = await onSendFollowUp(trimmed, targetAgentId ? { targetAgentId } : undefined);
      if (ok !== false) {
        setFollowUpText('');
        inputCaretChange?.(0, '');
      }
    } finally {
      setSending(false);
    }
  };

  const emitCaretChange = useCallback(event => {
    if (typeof inputCaretChange !== 'function') return;
    const el = event?.currentTarget;
    const value = el?.value ?? followUpText;
    const offset = Number.isFinite(el?.selectionStart) ? el.selectionStart : value.length;
    inputCaretChange(offset, value);
  }, [inputCaretChange, followUpText]);

  const handleInputKeyDown = event => {
    if (isImeComposingKeyEvent(event)) return;
    if (!hasCustomSlashSlot && slash.handleKeyDown(event)) return;
    if (isInlineListening && shouldAutoPauseOnKeyDown(event)) {
      voice?.pauseForManualEdit?.(event.currentTarget?.value ?? displayFollowUpText, event.currentTarget?.selectionStart ?? null);
    }
    onInputKeyDown?.(event);
    if (event.defaultPrevented) return;
    if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault(); void handleSend(displayFollowUpText);
    }
  };

  const sessionLabel = activeSession?.displayName || activeSession?.name || activeSession?.sessionTitle || sceneTitle || '场景会话';

  const resolvedSlashMenu = slashMenu ?? (typeof renderSlashMenu === 'function'
    ? renderSlashMenu({ value: followUpText, setValue: updateFollowUpText, onChange: updateFollowUpText, isDisabled: sending, anchorRef: composerShellRef })
    : (
      <AnimatePresence>
        {slash.slashOpen && (
          <SlashCommandMenu
            key="slash-menu" ref={slash.menuRef} anchorRef={composerShellRef} inputRef={inputRef} items={slash.slashItems} selectedIds={selectedSlashIds}
            query={slash.query} resetKey={slash.slashSig} placement="top" onSelect={slash.handleChooseSlashItem} onClose={slash.closeSlashMenu}
          />
        )}
      </AnimatePresence>
    ));

  const normalizedStyleDiffs = Array.isArray(styleDiffs) ? styleDiffs.filter(Boolean) : EMPTY;
  const hasStyleDiffs = normalizedStyleDiffs.length > 0;
  const hasStyleSummaryOnly = !hasStyleDiffs && Boolean(styleSummary);
  const hasStyleContext = hasStyleDiffs || hasStyleSummaryOnly;
  const hasSelectedCaps = selectedSkills.length > 0 || selectedMcps.length > 0;
  const contextItemCount = (hasStyleDiffs ? normalizedStyleDiffs.length : (hasStyleSummaryOnly ? 1 : 0))
    + selectedSkills.length
    + selectedMcps.length;
  const showContextDrawer = contextItemCount > 0;
  const drawerLabel = useMemo(() => {
    const categories = [
      hasStyleContext ? '项样式改动' : null,
      hasSelectedCaps ? '项已选能力' : null,
    ].filter(Boolean);
    return categories.length === 1 ? categories[0] : '项上下文';
  }, [hasStyleContext, hasSelectedCaps]);

  const handleComposerPickerViewChange = useCallback(nextView => {
    if (nextView === 'sessions') setPendingLaunchConfig(null);
    setComposerPickerView(nextView);
  }, []);

  const handleLaunchSelectionChange = useCallback(cfg => {
    if (!cfg?.agent) return;
    setPreferSessionTarget(true);
    setLocalSelectedBot(null);
    setPendingLaunchConfig(prev => (isSameLaunchConfig(prev, cfg) ? prev : cfg));
  }, []);

  const handleSelectBot = useCallback(bot => {
    setPendingLaunchConfig(null);
    setPreferSessionTarget(false);
    setLocalSelectedBot(buildSelectedBotDisplayAgent(bot));
    onSelectBot?.(bot);
    setComposerPickerOpen(false);
  }, [onSelectBot]);

  const linkedSession = pendingLaunchConfig?.agent
    ? buildPendingLaunchDisplayAgent(pendingLaunchConfig, launchState)
    : (activeBotTarget
      || (activeSession && (activeSession.agentId || activeSession.botId || activeSession.brand || activeSession.name || activeSession.displayName)
        ? activeSession
        : null));
  const isBotLinked = Boolean(linkedSession && (linkedSession.kind === 'bot' || linkedSession.connectionMode === 'bot' || linkedSession.botId));
  const followUpTriggerLabel = linkedSession
    ? (isBotLinked
      ? `当前 Bot：${linkedSession.displayName || linkedSession.name || linkedSession.botId || 'Bot'}`
      : `当前会话：${sessionLabel}`)
    : '选择会话与模型';

  const followUpComposer = canCollaborateAgent && onSendFollowUp ? (
    <div
      className="csc-footer"
      onCompositionStart={() => { setComposing(true); if (isInlineListening) voice?.pauseForManualEdit?.(inputRef.current?.value ?? displayFollowUpText, inputRef.current?.selectionStart ?? null); }}
      onCompositionEnd={() => setComposing(false)}
    >
      {resolvedSlashMenu}
      <CompanionInlineError
        message={submitError}
        code={submitErrorCode}
        disabled={sending}
        onRetry={onRetrySubmit}
        onDismiss={onClearSubmitError}
      />
      <div
        className="csc-composer-stack"
        data-multiline={composerMultiline ? 'true' : undefined}
      >
        <CompanionContextDrawer
          testId="companion-card-context-drawer"
          className="csc-composer-drawer"
          styleDiffs={styleDiffs}
          styleSummary={styleSummary}
          selectedSkills={selectedSkills}
          selectedMcps={selectedMcps}
          disabled={sending}
          defaultIsCollapsed
          onUndoPendingStyles={onUndoPendingStyles}
          onRemoveSkill={onRemoveSkill}
          onRemoveMcp={onRemoveMcp}
          activeChipsTestId="companion-card-active-chips"
        />
        <div
          ref={composerShellRef}
          className="csc-composer-shell"
          data-testid="csc-composer-shell"
          data-multiline={composerMultiline ? 'true' : undefined}
          onClick={event => {
            if (event.target?.closest?.('button, a, textarea, [role="button"]')) return;
            if (composerPickerOpen) setComposerPickerOpen(false); inputRef.current?.focus?.();
          }}
        >
        <AgentPickerPopover
          open={composerPickerOpen} anchorRef={composerShellRef} triggerSelector='[data-testid="companion-followup-agent-trigger"]' showSubmitButton={false} placement="above" alignment="start" matchAnchorWidth
          testId="companion-followup-agent-popover" popoverClassName="companion-agent-popover"
          view={composerPickerView} onViewChange={handleComposerPickerViewChange} launchState={launchState}
          agents={agents} selectedAgentId={isBotLinked ? null : (activeSession?.agentId ?? null)} selectedBotId={activeBotTarget?.botId ?? null} selectedLaunchConfig={pendingLaunchConfig} currentGroupId={sceneId} currentGroupTitle={sceneTitle}
          storage={storage} confirmLabel="开本场景新会话"
          onSelectionChange={handleLaunchSelectionChange}
          onSelectBot={handleSelectBot}
          onSelectSession={agent => { setPendingLaunchConfig(null); setPreferSessionTarget(true); setLocalSelectedBot(null); onSelectSession?.(agent); setComposerPickerOpen(false); }}
          onConfirmLaunch={onCreateSession ? async cfg => { const res = await onCreateSession(cfg); if (res?.ok) { setPreferSessionTarget(true); setLocalSelectedBot(null); setComposerPickerOpen(false); } return res; } : null}
          onClose={reason => {
            setComposerPickerOpen(false);
            if (reason === 'confirmed' && typeof requestAnimationFrame === 'function') {
              requestAnimationFrame(() => inputRef.current?.focus?.({ preventScroll: true }));
            }
          }}
        />
        {renderCompanionComposerBody({
          className: 'csc-composer-grid',
          testId: 'csc-composer-grid',
          leadingTestId: 'csc-composer-leading',
          fieldTestId: 'csc-composer-field',
          actionsTestId: 'csc-composer-actions',
          multiline: composerMultiline,
          leading: (
            <IconButton
              size="sm"
              variant="ghost"
              className="companion-capsule-icon-btn csc-composer-icon-btn"
              label={followUpTriggerLabel}
              tooltip={followUpTriggerLabel}
              data-testid="companion-followup-agent-trigger"
              data-has-echo={linkedSession ? 'true' : undefined}
              aria-haspopup="dialog"
              aria-expanded={composerPickerOpen}
              icon={linkedSession ? <AgentTargetIcon agent={linkedSession} size={16} fallback={<Glyph name="Plus" size={18} />} /> : <Glyph name="Plus" size={18} />}
              onPointerDown={event => event.stopPropagation()}
              onClick={event => {
                event.stopPropagation();
                if (event.detail > 0) event.currentTarget?.blur?.();
                setComposerPickerOpen(prev => {
                  const next = !prev;
                  if (next) setComposerPickerView(resolveInitialPickerView({
                    agents,
                    launchAvailable: Boolean(launchState?.available),
                    pendingLaunchConfig,
                    hasBots: onlineBotCount > 0,
                  }));
                  return next;
                });
              }}
            />
          ),
          actions: (
            <>
              {hasVoiceTrigger ? (
                <IconButton size="sm" variant="ghost" className="companion-capsule-icon-btn csc-composer-icon-btn"
                  label={isInlineListening ? '暂停语音输入' : '语音追问'} tooltip={isInlineListening ? '暂停语音输入（可随时改字续录）' : '中文语音追问'}
                  data-testid="companion-followup-voice-trigger" data-recording={isInlineListening ? 'true' : undefined}
                  icon={<VoiceMicIcon active={isInlineListening} size={18} levels={voice?.levels} />} isDisabled={sending || voicePhase === 'summarizing'} onClick={onToggleVoice} />
              ) : null}
              <ChatSendButton size="sm" className="companion-send-btn" data-testid="companion-followup-send"
                sendIcon={<Glyph name="ArrowUp" size={18} />} isDisabled={(!displayFollowUpText.trim() && !hasPendingStyles && !isInlineListening) || sending}
                onSend={() => { void handleSend(displayFollowUpText); }} />
            </>
          ),
          children: voicePhase === 'recording' && !isInlineVoice ? (
            <VoicePill className="csc-voice-pill" testId="companion-followup-voice-pill" elapsedMs={voice?.state?.elapsedMs ?? voiceElapsedMs}
              levels={voice?.levels} warned={Boolean(voice?.state?.warned)} confirmCancel={Boolean(voice?.state?.confirmCancel)}
              onStop={() => { void voice?.stopAndSummarize?.(); }} onCancel={() => voice?.requestCancel?.()}
              onConfirmCancel={() => voice?.confirmCancel?.()} onKeepRecording={() => voice?.keepRecording?.()} onCollapse={() => { void voice?.stopAndSummarize?.(); }} />
          ) : voicePhase === 'summarizing' ? (
            <Text type="caption" color="secondary" className="csc-voice-summarizing">正在转写语音…</Text>
          ) : isInlineVoice ? (
            <div className="csc-voice-inline-stack" data-testid="companion-followup-voice-inline">
              <VoiceInlineTextEditor inputRef={inputRef} className="csc-composer-input" testId="companion-followup-input" rows={1}
                value={followUpText} finalText={voice?.live?.finalText ?? followUpText} activeClause={voice?.live?.activeClause ?? ''}
                insertOffset={voice?.live?.insertOffset ?? null} listening={isInlineListening}
                placeholder={isInlineListening ? '正在听写…随时改字即暂停' : (hasStyleContext ? '补充说明，或回车直发' : '继续追问或补充要求…')}
                ariaLabel="继续追问" disabled={sending}
                onChange={event => {
                  const nextValue = event.target.value; const nextCaret = event.target.selectionStart ?? nextValue.length;
                  if (isInlineListening) voice?.pauseForManualEdit?.(nextValue, nextCaret); else voice?.setInsertOffset?.(nextCaret);
                  updateFollowUpText(nextValue);
                  if (hasCustomSlashSlot) { if (typeof inputCaretChange === 'function') inputCaretChange(nextCaret, nextValue); }
                  else slash.handleInputChange(nextValue, nextCaret);
                }}
                onKeyDown={handleInputKeyDown} onKeyUp={inputCaretChange ? emitCaretChange : undefined}
                onPointerDown={event => { if (composerPickerOpen) setComposerPickerOpen(false); if (isInlineListening && String(displayFollowUpText).trim()) voice?.pauseForManualEdit?.(event.currentTarget?.value ?? displayFollowUpText, event.currentTarget?.selectionStart ?? null); }}
                onPaste={event => { if (isInlineListening) voice?.pauseForManualEdit?.(event.currentTarget?.value ?? displayFollowUpText, event.currentTarget?.selectionStart ?? null); }}
                onCut={event => { if (isInlineListening) voice?.pauseForManualEdit?.(event.currentTarget?.value ?? displayFollowUpText, event.currentTarget?.selectionStart ?? null); }}
                onClick={inputCaretChange ? emitCaretChange : undefined}
                onFocus={event => { setInputFocused(true); if (composerPickerOpen) setComposerPickerOpen(false); if (inputCaretChange) emitCaretChange(event); }}
                onBlur={() => setInputFocused(false)}
                onSelect={event => { if (!isInlineListening) voice?.setInsertOffset?.(event.currentTarget?.selectionStart ?? null); if (inputCaretChange) emitCaretChange(event); else slash.handleInputSelect(event); }} />
              {isInlineListening && <VoiceWaveStrip elapsedMs={voice?.state?.elapsedMs ?? voiceElapsedMs} levels={voice?.levels} warned={Boolean(voice?.state?.warned)} />}
            </div>
          ) : (
            <textarea
              ref={inputRef}
              className="csc-composer-input"
              data-testid="companion-followup-input"
              rows={1}
              value={followUpText}
              placeholder={hasStyleContext ? '补充说明，或回车直发' : '继续追问或补充要求…'}
              aria-label="继续追问"
              disabled={sending}
              onChange={event => {
                const nextValue = event.target.value;
                const nextCaret = event.target.selectionStart ?? nextValue.length;
                updateFollowUpText(nextValue);
                if (hasCustomSlashSlot) {
                  if (typeof inputCaretChange === 'function') inputCaretChange(nextCaret, nextValue);
                } else {
                  slash.handleInputChange(nextValue, nextCaret);
                }
              }}
              onKeyDown={handleInputKeyDown}
              onKeyUp={inputCaretChange ? emitCaretChange : undefined}
              onPointerDown={() => { if (composerPickerOpen) setComposerPickerOpen(false); }}
              onClick={inputCaretChange ? emitCaretChange : undefined}
              onFocus={event => {
                setInputFocused(true);
                if (composerPickerOpen) setComposerPickerOpen(false);
                if (inputCaretChange) emitCaretChange(event);
              }}
              onBlur={() => setInputFocused(false)}
              onSelect={inputCaretChange ? emitCaretChange : slash.handleInputSelect}
            />
          ),
        })}
        </div>
      </div>
    </div>
  ) : null;

  const hasAuxContent = fallbackFocusItems.length > 0 || visibleAsks.length > 0;
  const hasAnyContent = turns.length > 0 || hasAuxContent;

  const emptyState = (
    <div className="csc-empty-state" data-testid="companion-session-empty-state">
      <LibraryEmptyState
        isCompact
        headingLevel={4}
        icon={<Glyph name="MessagesSquare" size={20} />}
        title="本场景热会话已就绪"
        description="直接描述想修改的界面或体验，回车发送。"
      />
    </div>
  );

  return (
    <section
      className="companion-session-card csc-root"
      data-testid="companion-session-card"
      aria-label="场景 AI 会话"
    >
      {activeSession?.longConversationHint && (
        <div className="csc-long-hint" data-testid="companion-long-conversation-hint">
          <span className="csc-long-hint-text">当前会话轮次较多，可随时开启新会话保持响应轻快</span>
          {onCreateSession && (
            <Button
              size="sm"
              variant="ghost"
              label="新会话"
              onClick={() => {
                setComposerPickerView('create');
                setComposerPickerOpen(true);
              }}
            />
          )}
        </div>
      )}

      {/* 独立滚动裁切壳：严格从顶栏下缘开始并隔离溢出，杜绝消息滚入顶栏下方产生半截残字 */}
      <div className="csc-body" data-testid="csc-body">
        {/* 省略 scrollRef 以启用 ChatLayout 原生自滚动模式（dock sticky 贴底 + 内置自动接线回到底部按钮） */}
        <ChatLayout
          ref={layoutRef}
          density="compact"
          className="csc-layout"
          emptyState={emptyState}
          composer={followUpComposer}
        >
        {hasAnyContent ? (
          <>
            {turns.length > 0 && (
              <ChatMessageList density="compact" align="top" isStreaming={isAnyStreaming}>
                {turns.map((turn, turnIndex) => {
                  const isLastTurn = turnIndex === turns.length - 1;
                  const highlighted = Boolean(focusTurnId && turn.turnId === focusTurnId);
                  const stream = streamingByTurn[turn.turnId] ?? null;
                  const turnItems = itemsByTurnId.get(turn.turnId) ?? EMPTY;
                  const presentation = resolveTurnPresentation(turn, stream);
                  const shouldAnimateStream = presentation.isStreaming
                    && isLastTurn
                    && !initialStreamingTurnIdsRef.current?.has(turn.turnId);
                  const { assistantText } = presentation;
                  const userMessages = (turn.messages ?? []).filter(m => m?.role === 'user' && m.text);
                  const toolCalls = extractToolCalls(turn, stream);
                  const tsLabel = turn.updatedAt || turn.createdAt ? relativeAnnotationTime(turn.updatedAt || turn.createdAt) : null;
                  const hasAssistantMeta = Boolean(tsLabel || presentation.status);
                  return (
                    <div
                      key={turn.turnId}
                      id={`turn-${turn.turnId}`}
                      className="csc-turn"
                      data-turn-id={turn.turnId}
                      data-turn-tone={presentation.tone}
                      data-highlighted={highlighted || undefined}
                    >
                      {userMessages.map((msg, idx) => (
                        <ChatMessage
                          key={msg.id || `u-${idx}`}
                          sender="user"
                          metadata={tsLabel ? <ChatMessageMetadata timestamp={tsLabel} /> : undefined}
                        >
                          <ChatMessageBubble className="csc-bubble csc-bubble--user" data-bubble-tone="user">
                            {formatUserBubbleText(msg.text, { currentSceneId: sceneId })}
                          </ChatMessageBubble>
                        </ChatMessage>
                      ))}
                      {(assistantText || toolCalls.length > 0) && (
                        <ChatMessage
                          sender="assistant"
                          metadata={hasAssistantMeta ? (
                            <ChatMessageMetadata
                              timestamp={tsLabel}
                              status={presentation.status}
                            />
                          ) : undefined}
                        >
                          {toolCalls.length > 0 && <ChatToolCalls calls={toolCalls} />}
                          {assistantText && (
                            <ChatMessageBubble
                              className={`csc-bubble csc-bubble--${presentation.tone}`}
                              data-bubble-tone={presentation.tone}
                            >
                              {presentation.isError ? (
                                <div className="csc-error-notice" role="status" data-testid="csc-error-notice">
                                  <Glyph name="Info" size={14} className="csc-error-notice-icon" />
                                  <span>{assistantText}</span>
                                </div>
                              ) : (
                                <Markdown density="compact" contentWidth="100%" isStreaming={shouldAnimateStream}>
                                  {assistantText}
                                </Markdown>
                              )}
                            </ChatMessageBubble>
                          )}
                        </ChatMessage>
                      )}
                      {turnItems.length > 0 && (
                        <div className="csc-change-list">
                          {turnItems.map(item => (
                            <ChangeItemActionRow key={item.id} item={item} onRestoreAnchor={onRestoreAnchor} onVerifyItem={onVerifyItem ? handleVerifyItemWithHide : null} onDismissItem={onDismissItem ? handleDismissItemWithHide : null} />
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </ChatMessageList>
            )}

            {hasAuxContent && (
              <div className={`csc-aux-stack${turns.length === 0 ? ' csc-aux-stack--standalone' : ''}`}>
                {fallbackFocusItems.length > 0 && (
                  <div className="csc-change-list">
                    {fallbackFocusItems.map(item => (
                      <ChangeItemActionRow key={item.id} item={item} onRestoreAnchor={onRestoreAnchor} onVerifyItem={onVerifyItem ? handleVerifyItemWithHide : null} onDismissItem={onDismissItem ? handleDismissItemWithHide : null} />
                    ))}
                  </div>
                )}

                {visibleAsks.map(ask => (
                  <CompanionAskUserCard
                    key={ask.askId}
                    ask={ask}
                    store={store}
                    onAnswered={onAskUserAnswered ? (askId, res) => onAskUserAnswered(askId, res, visibleAsks) : null}
                  />
                ))}
              </div>
            )}
          </>
        ) : null}
        </ChatLayout>
      </div>
    </section>
  );
}
