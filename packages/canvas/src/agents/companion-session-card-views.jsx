// @ts-check
import React from 'react';
import { IconButton, Text } from '../ui/controls';
import {
  ChatMessage,
  ChatMessageBubble,
  ChatMessageList,
  ChatMessageMetadata,
  ChatSendButton,
  ChatToolCalls,
  Markdown,
} from '../ui/rich-controls';
import { Glyph } from '../ui/icons';
import { VoiceInlineStatusAction, VoiceInlineTextEditor } from '../ui/voice-inline-editor';
import { VoiceMicIcon, VoicePill, VoiceWaveStrip } from '../ui/voice-pill';
import { CompanionContextDrawer, renderCompanionComposerBody } from '../ui/companion-composer';
import { relativeAnnotationTime } from '../review/annotation-time.mjs';
import { AgentPickerPopover } from './agent-picker-popover';
import { resolveInitialPickerView } from './agent-launch-model.mjs';
import { AgentTargetIcon } from './agent-status-pill';
import { CompanionAskUserCard } from './companion-ask-user-card';
import { ChangeItemActionRow, CompanionInlineError } from './companion-inline-error';
import { formatUserBubbleText } from './direct-error-copy.mjs';
import { extractToolCalls, resolveTurnPresentation } from './companion-session-card-model.mjs';

const EMPTY = /** @type {readonly any[]} */ (Object.freeze([]));

/**
 * @param {any} props
 */
export function CompanionSessionTurnsView(/** @type {any} */ {
  turns,
  sceneId,
  focusTurnId,
  streamingByTurn,
  itemsByTurnId,
  initialStreamingTurnIds,
  fallbackFocusItems,
  visibleAsks,
  store,
  onRestoreAnchor,
  onVerifyItem,
  onDismissItem = null,
  onAskUserAnswered,
  renderInlineChips = null,
}) {
  return (
    <>
      {turns.length > 0 && (
        <ChatMessageList density="compact" align="top" isStreaming={Boolean(
          turns[turns.length - 1]
          && streamingByTurn[turns[turns.length - 1].turnId]?.status === 'streaming'
          && !initialStreamingTurnIds?.has(turns[turns.length - 1].turnId),
        )}>
          {turns.map((/** @type {any} */ turn, /** @type {number} */ turnIndex) => {
            const isLastTurn = turnIndex === turns.length - 1;
            const highlighted = Boolean(focusTurnId && turn.turnId === focusTurnId);
            const stream = streamingByTurn[turn.turnId] ?? null;
            const turnItems = itemsByTurnId.get(turn.turnId) ?? EMPTY;
            const presentation = resolveTurnPresentation(turn, stream);
            const shouldAnimateStream = presentation.isStreaming
              && isLastTurn
              && !initialStreamingTurnIds?.has(turn.turnId);
            const { assistantText } = presentation;
            const userMessages = (turn.messages ?? []).filter((/** @type {any} */ m) => m?.role === 'user' && m.text);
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
                {userMessages.map((/** @type {any} */ msg, /** @type {number} */ idx) => (
                  <ChatMessage key={msg.id || `u-${idx}`} sender="user">
                    <ChatMessageBubble
                      data-bubble-tone="user"
                      metadata={tsLabel ? <ChatMessageMetadata timestamp={tsLabel} /> : undefined}
                    >
                      {formatUserBubbleText(msg.text, { currentSceneId: sceneId })}
                    </ChatMessageBubble>
                  </ChatMessage>
                ))}
                {(assistantText || toolCalls.length > 0) && (
                  <ChatMessage
                    sender="assistant"
                    metadata={hasAssistantMeta ? (
                      <ChatMessageMetadata timestamp={tsLabel} status={/** @type {any} */ (presentation.status)} />
                    ) : undefined}
                  >
                    {toolCalls.length > 0 && <ChatToolCalls calls={/** @type {any} */ (toolCalls)} />}
                    {assistantText && (
                      <div className="csc-assistant-body" data-bubble-tone={presentation.tone}>
                        {presentation.isError ? (
                          <div className="csc-error-notice" role="status" data-testid="csc-error-notice">
                            <Glyph name="Info" size={14} className="csc-error-notice-icon" />
                            <span>{assistantText}</span>
                          </div>
                        ) : (
                          <>
                            <Markdown
                              density="compact"
                              contentWidth="100%"
                              headingLevelStart={4}
                              autolink="gfm"
                              isStreaming={shouldAnimateStream}
                            >
                              {assistantText}
                            </Markdown>
                            {typeof renderInlineChips === 'function' ? renderInlineChips(assistantText) : null}
                          </>
                        )}
                      </div>
                    )}
                  </ChatMessage>
                )}
                {turnItems.length > 0 && (
                  <div className="csc-change-list">
                    {turnItems.map((/** @type {any} */ item) => (
                      <ChangeItemActionRow
                        key={item.id}
                        item={item}
                        onRestoreAnchor={onRestoreAnchor}
                        onVerifyItem={onVerifyItem}
                        onDismissItem={onDismissItem}
                      />
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </ChatMessageList>
      )}

      {(fallbackFocusItems.length > 0 || visibleAsks.length > 0) && (
        <div className={`csc-aux-stack${turns.length === 0 ? ' csc-aux-stack--standalone' : ''}`}>
          {fallbackFocusItems.length > 0 && (
            <div className="csc-change-list">
              {fallbackFocusItems.map((/** @type {any} */ item) => (
                <ChangeItemActionRow
                  key={item.id}
                  item={item}
                  onRestoreAnchor={onRestoreAnchor}
                  onVerifyItem={onVerifyItem}
                  onDismissItem={onDismissItem}
                />
              ))}
            </div>
          )}

          {visibleAsks.map((/** @type {any} */ ask) => (
            <CompanionAskUserCard
              key={ask.askId}
              ask={ask}
              store={store}
              onAnswered={onAskUserAnswered ? (/** @type {any} */ askId, /** @type {any} */ res) => onAskUserAnswered(askId, res, visibleAsks) : null}
            />
          ))}
        </div>
      )}
    </>
  );
}

/**
 * @param {any} props
 */
export function renderCompanionSessionComposerView(/** @type {any} */ {
  composerShellRef,
  inputRef,
  ui,
  dispatchUi,
  resolvedSlashMenu,
  submitError,
  submitErrorCode,
  onRetrySubmit,
  onClearSubmitError,
  styleDiffs,
  styleSummary,
  selectedSkills,
  selectedMcps,
  onUndoPendingStyles,
  onRemoveSkill,
  onRemoveMcp,
  launchState,
  agents,
  activeSession,
  activeBotTarget,
  isBotLinked,
  linkedSession,
  followUpTriggerLabel,
  sceneId,
  sceneTitle,
  storage,
  onlineBotCount,
  onSelectBot,
  onSelectSession,
  onCreateSession,
  hasVoiceTrigger,
  isInlineVoice,
  isInlineListening,
  voice,
  voiceField,
  voicePhase,
  voiceElapsedMs,
  onToggleVoice,
  displayFollowUpText,
  hasPendingStyles,
  hasStyleContext,
  hasCustomSlashSlot,
  slash,
  inputCaretChange,
  emitCaretChange,
  updateFollowUpText,
  handleInputKeyDown,
  handleSend,
}) {
  return (
    <div
      className="csc-footer"
      onCompositionStart={() => {
        dispatchUi({ type: 'SET_FIELD', key: 'composing', value: true });
        if (isInlineListening) voiceField?.editorHandlers?.pauseFromElement?.(inputRef.current, displayFollowUpText);
      }}
      onCompositionEnd={() => dispatchUi({ type: 'SET_FIELD', key: 'composing', value: false })}
    >
      {resolvedSlashMenu}
      <CompanionInlineError
        message={submitError}
        code={submitErrorCode}
        disabled={ui.sending}
        onRetry={onRetrySubmit}
        onDismiss={onClearSubmitError}
      />
      <div className="csc-composer-stack" data-multiline="true">
        <CompanionContextDrawer
          testId="companion-card-context-drawer"
          className="csc-composer-drawer"
          styleDiffs={styleDiffs}
          styleSummary={styleSummary}
          selectedSkills={selectedSkills}
          selectedMcps={selectedMcps}
          disabled={ui.sending}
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
          data-multiline="true"
          onClick={event => {
            const target = /** @type {HTMLElement | null} */ (event.target);
            if (target?.closest?.('button, a, textarea, [role="button"]')) return;
            if (ui.composerPickerOpen) dispatchUi({ type: 'SET_FIELD', key: 'composerPickerOpen', value: false });
            inputRef.current?.focus?.();
          }}
        >
          <AgentPickerPopover
            open={ui.composerPickerOpen}
            anchorRef={composerShellRef}
            triggerSelector='[data-testid="companion-followup-agent-trigger"]'
            showSubmitButton={false}
            placement="above"
            alignment="start"
            matchAnchorWidth
            testId="companion-followup-agent-popover"
            popoverClassName="companion-agent-popover"
            view={ui.composerPickerView}
            onViewChange={(/** @type {string} */ nextView) => dispatchUi({ type: 'SET_PICKER_VIEW', view: nextView })}
            launchState={launchState}
            agents={agents}
            selectedAgentId={isBotLinked ? null : (activeSession?.agentId ?? null)}
            selectedBotId={activeBotTarget?.botId ?? null}
            selectedLaunchConfig={ui.pendingLaunchConfig}
            currentGroupId={sceneId}
            currentGroupTitle={sceneTitle}
            storage={storage}
            confirmLabel="开本场景新会话"
            onSelectionChange={(/** @type {any} */ cfg) => { if (cfg?.agent) dispatchUi({ type: 'SET_LAUNCH_SELECTION', config: cfg }); }}
            onSelectBot={onSelectBot}
            onSelectSession={(/** @type {any} */ agent) => { dispatchUi({ type: 'SELECT_SESSION' }); onSelectSession?.(agent); }}
            onConfirmLaunch={onCreateSession ? async (/** @type {any} */ cfg) => {
              const res = await onCreateSession(cfg);
              if (res?.ok) dispatchUi({ type: 'LAUNCH_SUCCEEDED', clearPending: false });
              return res;
            } : null}
            onClose={(/** @type {string} */ reason) => {
              dispatchUi({ type: 'SET_FIELD', key: 'composerPickerOpen', value: false });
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
            multiline: true,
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
                aria-expanded={ui.composerPickerOpen}
                icon={linkedSession ? <AgentTargetIcon agent={linkedSession} size={16} fallback={<Glyph name="Plus" size={18} />} /> : <Glyph name="Plus" size={18} />}
                onPointerDown={(/** @type {any} */ event) => event.stopPropagation()}
                onClick={(/** @type {any} */ event) => {
                  event.stopPropagation();
                  if (event.detail > 0) event.currentTarget?.blur?.();
                  const nextView = resolveInitialPickerView({
                    agents,
                    launchAvailable: Boolean(launchState?.available),
                    pendingLaunchConfig: ui.pendingLaunchConfig,
                    hasBots: onlineBotCount > 0,
                  });
                  dispatchUi({ type: 'TOGGLE_PICKER', view: nextView });
                }}
              />
            ),
            actions: (
              <>
                {isInlineVoice ? <VoiceInlineStatusAction isFinalizingAsr={Boolean(voiceField?.isFinalizingAsr)} isPolishing={Boolean(voiceField?.isPolishing)} canUndoPolish={Boolean(voiceField?.canUndoPolish)} canRetry={Boolean(voiceField?.canRetry)} onUndoPolish={() => voiceField?.undoPolish?.()} onRetry={() => voiceField?.retryLastCapture?.()} /> : null}
                {hasVoiceTrigger ? (
                  <IconButton
                    size="sm"
                    variant="ghost"
                    className="companion-capsule-icon-btn csc-composer-icon-btn"
                    label={isInlineListening ? '暂停语音输入' : '语音追问'}
                    tooltip={isInlineListening ? '暂停语音输入（可随时改字续录）' : '中文语音追问'}
                    data-testid="companion-followup-voice-trigger"
                    data-recording={isInlineListening ? 'true' : undefined}
                    icon={<VoiceMicIcon active={isInlineListening} size={18} levels={voice?.levels} telemetryStore={voice?.telemetryStore} />}
                    isDisabled={ui.sending || voicePhase === 'summarizing'}
                    onClick={onToggleVoice}
                  />
                ) : null}
                <ChatSendButton
                  size="sm"
                  className="companion-send-btn"
                  data-testid="companion-followup-send"
                  sendIcon={<Glyph name="ArrowUp" size={18} />}
                  isDisabled={(!displayFollowUpText.trim() && !hasPendingStyles && !isInlineListening) || ui.sending}
                  onSend={() => { void handleSend(displayFollowUpText); }}
                />
              </>
            ),
            children: voicePhase === 'recording' && !isInlineVoice ? (
              <VoicePill
                className="csc-voice-pill"
                testId="companion-followup-voice-pill"
                elapsedMs={voice?.state?.elapsedMs ?? voiceElapsedMs}
                levels={voice?.levels}
                telemetryStore={voice?.telemetryStore}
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
            ) : isInlineVoice ? (
              <div className="csc-voice-inline-stack" data-testid="companion-followup-voice-inline">
                <VoiceInlineTextEditor
                  inputRef={inputRef}
                  className="csc-composer-input"
                  testId="companion-followup-input"
                  rows={1}
                  value={ui.followUpText}
                  finalText={voiceField?.finalText ?? ui.followUpText}
                  activeClause={voiceField?.activeClause ?? ''}
                  insertOffset={voiceField?.insertOffset ?? null}
                  listening={isInlineListening}
                  placeholder={isInlineListening ? '正在听写…随时改字即暂停' : (hasStyleContext ? '补充说明，或回车直发' : '继续追问或补充要求…')}
                  ariaLabel="继续追问"
                  disabled={ui.sending}
                  onChange={(/** @type {any} */ event) => {
                    const { nextVal, nextCaret } = voiceField?.editorHandlers
                      ? voiceField.editorHandlers.onChange(event)
                      : { nextVal: event.target.value, nextCaret: event.target.selectionStart ?? event.target.value.length };
                    if (!voiceField?.editorHandlers) updateFollowUpText(nextVal);
                    if (hasCustomSlashSlot) {
                      if (typeof inputCaretChange === 'function') inputCaretChange(nextCaret, nextVal);
                    } else {
                      slash.handleInputChange(nextVal, nextCaret);
                    }
                  }}
                  onKeyDown={handleInputKeyDown}
                  onKeyUp={inputCaretChange ? emitCaretChange : undefined}
                  onPointerDown={(/** @type {any} */ event) => {
                    if (ui.composerPickerOpen) dispatchUi({ type: 'SET_FIELD', key: 'composerPickerOpen', value: false });
                    voiceField?.editorHandlers?.onPointerDown?.(event);
                  }}
                  onPaste={voiceField?.editorHandlers?.onPaste}
                  onCut={voiceField?.editorHandlers?.onCut}
                  onCompositionStart={voiceField?.editorHandlers?.onCompositionStart}
                  onCompositionEnd={voiceField?.editorHandlers?.onCompositionEnd}
                  onClick={inputCaretChange ? emitCaretChange : undefined}
                  onFocus={(/** @type {any} */ event) => { dispatchUi({ type: 'SET_FIELD', key: 'inputFocused', value: true }); if (ui.composerPickerOpen) dispatchUi({ type: 'SET_FIELD', key: 'composerPickerOpen', value: false }); if (inputCaretChange) emitCaretChange(event); }}
                  onBlur={() => dispatchUi({ type: 'SET_FIELD', key: 'inputFocused', value: false })}
                  onSelect={(/** @type {any} */ event) => { voiceField?.editorHandlers?.onSelect?.(event); if (inputCaretChange) emitCaretChange(event); else slash.handleInputSelect(event); }}
                />
                {isInlineListening && <VoiceWaveStrip elapsedMs={voice?.state?.elapsedMs ?? voiceElapsedMs} levels={voice?.levels} telemetryStore={voice?.telemetryStore} warned={Boolean(voice?.state?.warned)} />}
              </div>
            ) : (
              <textarea
                ref={inputRef}
                className="csc-composer-input"
                data-testid="companion-followup-input"
                rows={1}
                value={ui.followUpText}
                placeholder={hasStyleContext ? '补充说明，或回车直发' : '继续追问或补充要求…'}
                aria-label="继续追问"
                disabled={ui.sending}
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
                onPointerDown={() => { if (ui.composerPickerOpen) dispatchUi({ type: 'SET_FIELD', key: 'composerPickerOpen', value: false }); }}
                onClick={inputCaretChange ? emitCaretChange : undefined}
                onFocus={event => {
                  dispatchUi({ type: 'SET_FIELD', key: 'inputFocused', value: true });
                  if (ui.composerPickerOpen) dispatchUi({ type: 'SET_FIELD', key: 'composerPickerOpen', value: false });
                  if (inputCaretChange) emitCaretChange(event);
                }}
                onBlur={() => dispatchUi({ type: 'SET_FIELD', key: 'inputFocused', value: false })}
                onSelect={inputCaretChange ? emitCaretChange : slash.handleInputSelect}
              />
            ),
          })}
        </div>
      </div>
    </div>
  );
}
