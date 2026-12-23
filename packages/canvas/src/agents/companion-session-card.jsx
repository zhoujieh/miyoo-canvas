import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  ChatMessage,
  ChatMessageBubble,
  ChatMessageList,
  IconButton,
  Markdown,
  Popover,
  Text,
} from '../ui/controls';
import { Glyph } from '../ui/icons';
import { AgentPickerPanel } from './agent-picker-popover';
import { AgentTargetIcon } from './agent-status-pill';
import { CompanionAskUserCard } from './companion-ask-user-card';
import { companionStreamStore, useCompanionStreamStore } from './companion-stream-store.mjs';
import { resolveCropRefUrl } from '../review/anchor-crop-uploader.mjs';

const EMPTY = Object.freeze([]);

function itemSummaryText(item) {
  if (!item) return '';
  if (item.kind === 'style') {
    return `${item.label || item.prop}: ${item.before ?? '—'} → ${item.after ?? '—'}`;
  }
  return item.text || item.note || item.elementText || item.selector || item.id;
}

function canCompareItem(item, cropsByAnchorId = null) {
  if (!item) return false;
  if (item.kind === 'style') return item.before !== undefined && item.before !== null;
  const cropRef = item.anchor?.cropRef ?? (item.anchorId ? cropsByAnchorId?.[item.anchorId] : null);
  return Boolean(resolveCropRefUrl(cropRef) || item.beforeSnapshotKey);
}

/**
 * 随行 AI 阶段 ③ 完整会话卡：
 * - 仅内部订阅 `companionStreamStore`（零 Workspace 重渲染）；
 * - 使用组件库 Chat + Markdown 展示场景热会话对话流、实时进度、`miyoo_ask_user` 拍板卡片；
 * - 支持定位高亮 `#turn-<turnId>`、长对话温和提示（不强切）、「按住对比改前」、「回到现场」与「通过」。
 */
export function CompanionSessionCard({
  sceneId,
  sceneTitle = '',
  focusTurnId = null,
  focusItems = EMPTY,
  changeItems = EMPTY,
  agents = EMPTY,
  activeSession = null,
  launchState = null,
  storage = null,
  canCollaborateAgent = true,
  voiceVisible = false,
  voicePhase = 'idle',
  voiceElapsedMs = 0,
  promptVoiceResult = null,
  onToggleVoice = null,
  onSelectSession = null,
  onCreateSession = null,
  onSendFollowUp = null,
  onHoldCompareStart = null,
  onHoldCompareEnd = null,
  onRestoreAnchor = null,
  restoreNotice = null,
  onVerifyItem = null,
  onCollapseToComposer = null,
  onClose = null,
  onDirtyChange = null,
  store = companionStreamStore,
}) {
  const [followUpText, setFollowUpText] = useState('');
  const [composing, setComposing] = useState(false);
  const [sending, setSending] = useState(false);
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
  const [sessionMenuView, setSessionMenuView] = useState('sessions');
  const bodyRef = useRef(null);

  // 仅卡片内部订阅流式 Store，隔离高频流式刷新
  const turns = useCompanionStreamStore(state => state.turnsByScene[sceneId] ?? EMPTY, store);
  const streamingByTurn = useCompanionStreamStore(state => state.streamingByTurn, store);
  const askQueue = useCompanionStreamStore(state => state.askUserQueue, store);
  const cropsByAnchorId = useCompanionStreamStore(state => state.cropsByAnchorId, store);

  const lastVoiceNonceRef = useRef(0);
  useEffect(() => {
    if (!promptVoiceResult || promptVoiceResult.target !== 'followup' || !promptVoiceResult.nonce) return;
    if (promptVoiceResult.nonce === lastVoiceNonceRef.current) return;
    lastVoiceNonceRef.current = promptVoiceResult.nonce;
    const incoming = String(promptVoiceResult.text ?? '').trim();
    if (!incoming) return;
    setFollowUpText(prev => (prev.trim() ? `${prev.trim()} ${incoming}` : incoming));
  }, [promptVoiceResult]);

  const visibleAsks = useMemo(() => {
    const focusTurn = focusTurnId;
    return askQueue.filter(ask => {
      if (!ask) return false;
      if (ask.status !== 'pending' && ask.status !== 'answered') return false;
      if (focusTurn && ask.turnId && ask.turnId !== focusTurn) return false;
      return true;
    });
  }, [askQueue, focusTurnId]);

  const hasPendingAsk = visibleAsks.some(ask => ask.status === 'pending');

  useEffect(() => {
    onDirtyChange?.({
      hasText: Boolean(followUpText.trim()),
      isComposing: composing,
      hasOpenSubmenu: sessionMenuOpen,
      hasPendingAskUser: hasPendingAsk,
    });
  }, [followUpText, composing, sessionMenuOpen, hasPendingAsk, onDirtyChange]);

  useEffect(() => {
    if (!focusTurnId || !bodyRef.current) return;
    const target = bodyRef.current.querySelector(`#turn-${CSS.escape(focusTurnId)}`);
    target?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  }, [focusTurnId, turns.length]);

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

  const handleSend = async () => {
    const trimmed = followUpText.trim();
    if (!trimmed || sending || !onSendFollowUp) return;
    setSending(true);
    try {
      const ok = await onSendFollowUp(trimmed);
      if (ok !== false) setFollowUpText('');
    } finally {
      setSending(false);
    }
  };

  const sessionLabel = activeSession?.displayName || activeSession?.name || activeSession?.sessionTitle || sceneTitle || '场景会话';

  return (
    <section
      className="companion-session-card"
      data-testid="companion-session-card"
      aria-label="场景 AI 会话"
    >
      <header className="companion-session-header">
        <div className="companion-session-title-group">
          <Popover
            isOpen={sessionMenuOpen}
            onOpenChange={setSessionMenuOpen}
            placement="bottom start"
            trigger={
              <button
                type="button"
                className="companion-session-select"
                data-testid="companion-session-switcher"
                aria-label="切换本场景会话"
              >
                <AgentTargetIcon agent={activeSession} size={14} fallback={<Glyph name="MessagesSquare" size={14} />} />
                <span className="companion-session-select-label">{sessionLabel}</span>
                <Glyph name="ChevronDown" size={12} />
              </button>
            }
          >
            <AgentPickerPanel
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
          </Popover>
        </div>
        <div className="companion-change-row-actions">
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
        <div className="companion-long-hint" data-testid="companion-long-conversation-hint">
          <span>当前会话轮次较多，可随时开启新会话保持响应轻快</span>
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

      <div ref={bodyRef} className="companion-session-body">
        {turns.length > 0 ? (
          <ChatMessageList density="compact" align="top">
            {turns.map(turn => {
              const highlighted = Boolean(focusTurnId && turn.turnId === focusTurnId);
              const stream = streamingByTurn[turn.turnId] ?? null;
              const turnItems = itemsByTurnId.get(turn.turnId) ?? EMPTY;
              const assistantText = stream?.text || turn.replyExcerpt || turn.systemNotice || '';
              const userMessages = (turn.messages ?? []).filter(m => m?.role === 'user' && m.text);
              return (
                <div
                  key={turn.turnId}
                  id={`turn-${turn.turnId}`}
                  className="companion-turn-block"
                  data-turn-id={turn.turnId}
                  data-highlighted={highlighted || undefined}
                >
                  {userMessages.map((msg, idx) => (
                    <ChatMessage key={msg.id || `u-${idx}`} sender="user">
                      <ChatMessageBubble>{msg.text}</ChatMessageBubble>
                    </ChatMessage>
                  ))}
                  {(assistantText || stream?.progress) && (
                    <ChatMessage sender="assistant">
                      <ChatMessageBubble>
                        {stream?.progress && (
                          <Text type="caption" color="secondary">{stream.progress}</Text>
                        )}
                        {assistantText && (
                          <Markdown density="compact" isStreaming={stream?.status === 'streaming'}>
                            {assistantText}
                          </Markdown>
                        )}
                      </ChatMessageBubble>
                    </ChatMessage>
                  )}
                  {turnItems.length > 0 && (
                    <div className="companion-change-list">
                      {turnItems.map(item => (
                        <ChangeItemActionRow
                          key={item.id}
                          item={item}
                          cropsByAnchorId={cropsByAnchorId}
                          onHoldCompareStart={onHoldCompareStart}
                          onHoldCompareEnd={onHoldCompareEnd}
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
        ) : (
          <div className="companion-change-list">
            {fallbackFocusItems.length > 0 ? fallbackFocusItems.map(item => (
              <ChangeItemActionRow
                key={item.id}
                item={item}
                cropsByAnchorId={cropsByAnchorId}
                onHoldCompareStart={onHoldCompareStart}
                onHoldCompareEnd={onHoldCompareEnd}
                onRestoreAnchor={onRestoreAnchor}
                onVerifyItem={onVerifyItem}
              />
            )) : (
              <Text type="caption" color="secondary">本场景热会话已就绪，可直接发指令或查看改动。</Text>
            )}
          </div>
        )}

        {restoreNotice && (
          <div className="companion-restore-hint" data-testid="companion-restore-hint" role="status">
            {restoreNotice.cropUrl && (
              <img className="companion-restore-crop" src={restoreNotice.cropUrl} alt="落点小图" />
            )}
            <span>{restoreNotice.message}</span>
          </div>
        )}

        {visibleAsks.map(ask => (
          <CompanionAskUserCard key={ask.askId} ask={ask} store={store} />
        ))}
      </div>

      {canCollaborateAgent && onSendFollowUp && (
        <div className="companion-session-footer">
          {(voicePhase === 'recording' || voicePhase === 'summarizing') && (
            <div className="companion-voice-status" data-testid="companion-voice-status" data-voice-phase={voicePhase} role="status">
              <span className="companion-voice-dot" aria-hidden="true" />
              <span>
                {voicePhase === 'recording'
                  ? `正在录音 ${Math.max(1, Math.round(voiceElapsedMs / 1000))}s，再次点击麦克风结束`
                  : '正在转写语音…'}
              </span>
            </div>
          )}
          <div className="companion-composer-input-row">
            <textarea
              className="companion-composer-textarea"
              data-testid="companion-followup-input"
              rows={1}
              aria-label="继续追问"
              placeholder="继续追问或补充要求，回车直发…"
              value={followUpText}
              disabled={sending}
              onCompositionStart={() => setComposing(true)}
              onCompositionEnd={() => setComposing(false)}
              onChange={event => setFollowUpText(event.target.value)}
              onKeyDown={event => {
                if (event.nativeEvent?.isComposing || composing || event.keyCode === 229) return;
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  void handleSend();
                }
              }}
            />
            {voiceVisible && onToggleVoice && (
              <IconButton
                size="sm"
                variant={voicePhase === 'recording' ? 'secondary' : 'ghost'}
                label={voicePhase === 'recording' ? '停止语音追问' : '语音追问'}
                tooltip={voicePhase === 'recording' ? '停止录音并填入文本' : '中文语音追问'}
                data-testid="companion-followup-voice-trigger"
                aria-pressed={voicePhase === 'recording'}
                icon={<Glyph name={voicePhase === 'recording' ? 'Square' : 'Mic'} size={14} />}
                onClick={onToggleVoice}
              />
            )}
            <IconButton
              size="sm"
              variant="primary"
              label="发送追问"
              data-testid="companion-followup-send"
              icon={<Glyph name="ArrowUp" size={14} />}
              isLoading={sending}
              isDisabled={!followUpText.trim() || sending}
              onClick={() => { void handleSend(); }}
            />
          </div>
        </div>
      )}
    </section>
  );
}

function ChangeItemActionRow({ item, cropsByAnchorId = null, onHoldCompareStart, onHoldCompareEnd, onRestoreAnchor, onVerifyItem }) {
  const isDone = item.status === 'done' || item.status === 'replied';
  const showCompare = canCompareItem(item, cropsByAnchorId) && typeof onHoldCompareStart === 'function';
  return (
    <div className="companion-change-row" data-change-item-id={item.id} data-status={item.status}>
      <span className="companion-change-row-label" title={itemSummaryText(item)}>
        {itemSummaryText(item)}
      </span>
      <span className="companion-change-row-actions">
        {showCompare && (
          <Button
            size="sm"
            variant="ghost"
            label="按住对比改前"
            data-testid="companion-hold-compare"
            onPointerDown={event => {
              event.preventDefault();
              onHoldCompareStart(item);
            }}
            onPointerUp={() => onHoldCompareEnd?.(item)}
            onPointerLeave={() => onHoldCompareEnd?.(item)}
            onPointerCancel={() => onHoldCompareEnd?.(item)}
          />
        )}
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
