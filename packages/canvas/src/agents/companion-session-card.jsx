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
import { VoicePill } from '../ui/voice-pill';
import {
  CAPSULE_SINGLE_LINE_HEIGHT,
  renderCompanionActiveCapabilityChips,
  renderCompanionComposerBody,
  renderCompanionStyleDiffBar,
  useComposerMultiline,
} from '../ui/companion-composer';
import { isImeComposingKeyEvent } from '../review/annotation-input';
import { relativeAnnotationTime } from '../review/annotation-time.mjs';
import { AgentPickerPopover } from './agent-picker-popover';
import { AgentTargetIcon } from './agent-status-pill';
import { CompanionAskUserCard } from './companion-ask-user-card';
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

function itemSummaryText(item) {
  if (!item) return '';
  if (item.kind === 'style') {
    return `${item.label || item.prop}: ${item.before ?? '—'} → ${item.after ?? '—'}`;
  }
  return resolveVisiblePromptText(item, '') || item.selector || '画布指令';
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
  onCollapseToComposer = null,
  onClose = null,
  onDirtyChange = null,
  selectedSkills = EMPTY,
  selectedMcps = EMPTY,
  onRemoveSkill = null,
  onRemoveMcp = null,
  slashMenu = null,
  renderSlashMenu = null,
  onInputKeyDown = null,
  inputCaretChange = null,
  store = companionStreamStore,
}) {
  const [followUpText, setFollowUpText] = useState(() => String(initialFollowUpText ?? ''));
  const [composing, setComposing] = useState(false);
  const [sending, setSending] = useState(false);
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
  const [sessionMenuView, setSessionMenuView] = useState('sessions');
  const [composerPickerOpen, setComposerPickerOpen] = useState(false);
  const [composerPickerView, setComposerPickerView] = useState('sessions');
  const sessionTriggerRef = useRef(null);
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

  const anyMenuOpen = sessionMenuOpen || composerPickerOpen;

  useEffect(() => {
    onDirtyChange?.({
      hasText: Boolean(followUpText.trim()),
      isComposing: composing,
      hasOpenSubmenu: anyMenuOpen,
      hasPendingAskUser: hasPendingAsk,
    });
  }, [followUpText, composing, anyMenuOpen, hasPendingAsk, onDirtyChange]);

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
      const list = map.get(item.turnId) ?? [];
      list.push(item);
      map.set(item.turnId, list);
    }
    return map;
  }, [changeItems]);

  const fallbackFocusItems = useMemo(() => {
    if (focusTurnId && turns.some(t => t.turnId === focusTurnId)) return EMPTY;
    return Array.isArray(focusItems) ? focusItems.filter(Boolean) : EMPTY;
  }, [focusItems, focusTurnId, turns]);

  const isAnyStreaming = useMemo(() => {
    const lastTurn = turns[turns.length - 1];
    if (!lastTurn || TERMINAL_TURN_STATUSES.has(lastTurn.status)) return false;
    return streamingByTurn[lastTurn.turnId]?.status === 'streaming'
      && !initialStreamingTurnIdsRef.current?.has(lastTurn.turnId);
  }, [turns, streamingByTurn]);

  const hasVoiceTrigger = Boolean(voiceVisible && onToggleVoice && voicePhase !== 'recording');
  const composerMultiline = useComposerMultiline({
    inputRef,
    text: followUpText,
    singleLineBudgetPx: hasVoiceTrigger ? 256 : 288,
    singleLineHeight: CAPSULE_SINGLE_LINE_HEIGHT,
    maxHeight: COMPOSER_MAX_HEIGHT,
    resetKey: initialFollowUpKey,
  });

  const hasPendingStyles = Array.isArray(pendingStyleItemIds) && pendingStyleItemIds.length > 0;

  const handleSend = async (submittedValue = followUpText) => {
    const trimmed = String(submittedValue ?? followUpText ?? '').trim();
    if ((!trimmed && !hasPendingStyles) || sending || !onSendFollowUp) return;
    setSending(true);
    try {
      const ok = await onSendFollowUp(trimmed);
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
    onInputKeyDown?.(event);
    if (event.defaultPrevented) return;
    if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      void handleSend(followUpText);
    }
  };

  const sessionLabel = activeSession?.displayName || activeSession?.name || activeSession?.sessionTitle || sceneTitle || '场景会话';

  const resolvedSlashMenu = slashMenu ?? (typeof renderSlashMenu === 'function'
    ? renderSlashMenu({ value: followUpText, setValue: updateFollowUpText, onChange: updateFollowUpText, isDisabled: sending, anchorRef: composerShellRef })
    : null);

  const hasSelectedCaps = selectedSkills.length > 0 || selectedMcps.length > 0;
  const hasStyleContext = Boolean((Array.isArray(styleDiffs) && styleDiffs.length > 0) || styleSummary);
  const contextSummaryText = styleSummary || (fallbackFocusItems.length > 0 ? `${fallbackFocusItems.length} 项关联改动` : null);
  const showContextStrip = Boolean(hasStyleContext || contextSummaryText || hasSelectedCaps);

  const followUpComposer = canCollaborateAgent && onSendFollowUp ? (
    <div
      className="csc-footer"
      onCompositionStart={() => setComposing(true)}
      onCompositionEnd={() => setComposing(false)}
    >
      {resolvedSlashMenu}
      {showContextStrip && (
        <div className="csc-context-strip">
          {(hasStyleContext || contextSummaryText) && renderCompanionStyleDiffBar({
            className: 'csc-style-summary-bar',
            testId: 'companion-card-context-drawer',
            iconName: hasStyleContext ? 'SlidersHorizontal' : 'Layers',
            styleDiffs,
            summaryText: contextSummaryText,
            fallbackClassName: 'csc-style-summary-text',
            disabled: sending,
            onUndo: hasStyleContext ? onUndoPendingStyles : null,
          })}
          {hasSelectedCaps && renderCompanionActiveCapabilityChips({
            testId: 'companion-card-active-chips',
            selectedSkills,
            selectedMcps,
            onRemoveSkill,
            onRemoveMcp,
          })}
        </div>
      )}
      <div
        ref={composerShellRef}
        className="csc-composer-shell"
        data-testid="csc-composer-shell"
        data-multiline={composerMultiline ? 'true' : undefined}
        onClick={event => {
          if (event.target?.closest?.('button, a, textarea, [role="button"]')) return;
          inputRef.current?.focus?.();
        }}
      >
        <AgentPickerPopover
          open={composerPickerOpen} anchorRef={composerShellRef} placement="above" alignment="start"
          testId="companion-followup-agent-popover" popoverClassName="companion-agent-popover"
          view={composerPickerView} onViewChange={setComposerPickerView} launchState={launchState}
          agents={agents} selectedAgentId={activeSession?.agentId ?? null} currentGroupId={sceneId} currentGroupTitle={sceneTitle}
          storage={storage} confirmLabel="开本场景新会话"
          onSelectSession={agent => { onSelectSession?.(agent); setComposerPickerOpen(false); }}
          onConfirmLaunch={onCreateSession ? async cfg => { const res = await onCreateSession(cfg); if (res?.ok) setComposerPickerOpen(false); return res; } : null}
          onClose={() => setComposerPickerOpen(false)}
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
              label="选择会话与模型"
              tooltip={`当前会话：${sessionLabel}`}
              data-testid="companion-followup-agent-trigger"
              aria-haspopup="dialog"
              aria-expanded={composerPickerOpen}
              icon={<Glyph name="Plus" size={18} />}
              onPointerDown={event => event.stopPropagation()}
              onClick={event => {
                event.stopPropagation();
                setComposerPickerOpen(prev => {
                  const next = !prev;
                  if (next) setComposerPickerView('sessions');
                  return next;
                });
              }}
            />
          ),
          actions: (
            <>
              {hasVoiceTrigger ? (
                <IconButton
                  size="sm"
                  variant="ghost"
                  className="companion-capsule-icon-btn csc-composer-icon-btn"
                  label="语音追问"
                  tooltip="中文语音追问"
                  data-testid="companion-followup-voice-trigger"
                  icon={<Glyph name="Mic" size={18} />}
                  isDisabled={sending || voicePhase === 'summarizing'}
                  onClick={onToggleVoice}
                />
              ) : null}
              <ChatSendButton
                size="sm"
                className="companion-send-btn"
                data-testid="companion-followup-send"
                sendIcon={<Glyph name="ArrowUp" size={18} />}
                isDisabled={(!followUpText.trim() && !hasPendingStyles) || sending}
                onSend={() => { void handleSend(followUpText); }}
              />
            </>
          ),
          children: voicePhase === 'recording' ? (
            <VoicePill
              className="csc-voice-pill"
              testId="companion-followup-voice-pill"
              elapsedMs={voice?.state?.elapsedMs ?? voiceElapsedMs}
              levels={voice?.levels}
              warned={Boolean(voice?.state?.warned)}
              confirmCancel={Boolean(voice?.state?.confirmCancel)}
              onStop={() => { void voice?.stopAndSummarize?.(); }}
              onCancel={() => voice?.requestCancel?.()}
              onConfirmCancel={() => voice?.confirmCancel?.()}
              onKeepRecording={() => voice?.keepRecording?.()}
              onCollapse={() => { void voice?.stopAndSummarize?.(); }}
            />
          ) : voicePhase === 'summarizing' ? (
            <Text type="caption" color="secondary" className="csc-voice-summarizing">正在转写语音…</Text>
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
                updateFollowUpText(nextValue);
                if (typeof inputCaretChange === 'function') {
                  const nextCaret = event.target.selectionStart ?? nextValue.length;
                  inputCaretChange(nextCaret, nextValue);
                }
              }}
              onKeyDown={handleInputKeyDown}
              onKeyUp={inputCaretChange ? emitCaretChange : undefined}
              onClick={inputCaretChange ? emitCaretChange : undefined}
              onFocus={inputCaretChange ? emitCaretChange : undefined}
              onSelect={inputCaretChange ? emitCaretChange : undefined}
            />
          ),
        })}
      </div>
    </div>
  ) : null;

  const hasAuxContent = fallbackFocusItems.length > 0 || Boolean(restoreNotice) || visibleAsks.length > 0;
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
      <header className="csc-header">
        <div className="csc-header-lead">
          <button
            ref={sessionTriggerRef}
            type="button"
            className="csc-session-trigger"
            data-testid="companion-session-switcher"
            aria-label="切换本场景会话"
            aria-expanded={sessionMenuOpen}
            onClick={() => {
              setSessionMenuOpen(prev => {
                const next = !prev;
                if (next) setSessionMenuView('sessions');
                return next;
              });
            }}
          >
            <AgentTargetIcon agent={activeSession} size={14} fallback={<Glyph name="MessagesSquare" size={14} />} />
            <span className="csc-session-label">{sessionLabel}</span>
            <Glyph name="ChevronDown" size={12} />
          </button>
          <AgentPickerPopover
            open={sessionMenuOpen}
            anchorRef={sessionTriggerRef}
            placement="below"
            alignment="start"
            testId="companion-session-picker"
            view={sessionMenuView}
            onViewChange={setSessionMenuView}
            launchState={launchState}
            agents={agents}
            selectedAgentId={activeSession?.agentId ?? null}
            currentGroupId={sceneId}
            currentGroupTitle={sceneTitle}
            storage={storage}
            confirmLabel="开本场景新会话"
            onSelectSession={agent => {
              onSelectSession?.(agent);
              setSessionMenuOpen(false);
            }}
            onConfirmLaunch={onCreateSession ? async cfg => {
              const res = await onCreateSession(cfg);
              if (res?.ok) setSessionMenuOpen(false);
              return res;
            } : null}
            onClose={() => setSessionMenuOpen(false)}
          />
        </div>
        <div className="csc-header-actions">
          {onDeleteDraft && (
            <IconButton
              size="sm"
              variant="ghost"
              className="companion-delete-draft-btn"
              label="删除草稿气泡"
              tooltip="删除草稿气泡"
              data-testid="companion-card-delete-draft"
              icon={<Glyph name="Trash2" size={14} />}
              isDisabled={sending}
              onClick={event => {
                event.stopPropagation();
                void onDeleteDraft();
              }}
            />
          )}
          {onCollapseToComposer && (
            <IconButton
              size="sm"
              variant="ghost"
              label="切回极简输入"
              tooltip="切回极简输入"
              icon={<Glyph name="Minus" size={14} />}
              onClick={onCollapseToComposer}
            />
          )}
          <IconButton
            size="sm"
            variant="ghost"
            label="收起会话"
            icon={<Glyph name="X" size={14} />}
            onClick={onClose}
          />
        </div>
      </header>

      {activeSession?.longConversationHint && (
        <div className="csc-long-hint" data-testid="companion-long-conversation-hint">
          <span className="csc-long-hint-text">当前会话轮次较多，可随时开启新会话保持响应轻快</span>
          {onCreateSession && (
            <Button
              size="sm"
              variant="ghost"
              label="新会话"
              onClick={() => {
                setSessionMenuView('create');
                setSessionMenuOpen(true);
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
                            <ChangeItemActionRow
                              key={item.id}
                              item={item}
                              onRestoreAnchor={onRestoreAnchor}
                              onVerifyItem={onVerifyItem}
                            />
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
                      <ChangeItemActionRow
                        key={item.id}
                        item={item}
                        onRestoreAnchor={onRestoreAnchor}
                        onVerifyItem={onVerifyItem}
                      />
                    ))}
                  </div>
                )}

                {restoreNotice && (
                  <div className="csc-restore-hint" data-testid="companion-restore-hint" role="status">
                    {restoreNotice.cropUrl && (
                      <img className="csc-restore-crop" src={restoreNotice.cropUrl} alt="落点小图" />
                    )}
                    <span>{restoreNotice.message}</span>
                  </div>
                )}

                {visibleAsks.map(ask => (
                  <CompanionAskUserCard key={ask.askId} ask={ask} store={store} />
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

function ChangeItemActionRow({ item, onRestoreAnchor, onVerifyItem }) {
  const isDone = item.status === 'done' || item.status === 'replied';
  return (
    <div className="csc-change-row" data-change-item-id={item.id} data-status={item.status}>
      <span className="csc-change-label" title={itemSummaryText(item)}>
        {itemSummaryText(item)}
      </span>
      <span className="csc-change-actions">
        {onRestoreAnchor && (item.anchor || item.selector) && (
          <IconButton
            size="sm"
            variant="ghost"
            label="回到现场"
            tooltip="回到现场"
            data-testid="companion-restore-anchor"
            icon={<Glyph name="Crosshair" size={13} />}
            onClick={() => onRestoreAnchor(item)}
          />
        )}
        {isDone && onVerifyItem && (
          <Button
            size="sm"
            variant="secondary"
            label="通过"
            data-testid="companion-verify-item"
            onClick={() => { void onVerifyItem(item); }}
          />
        )}
      </span>
    </div>
  );
}
