// @ts-check
import React, { useLayoutEffect, useRef, useState } from 'react';
import { Card, DropdownMenu, IconButton, Text } from '../ui/controls';
import { Glyph } from '../ui/icons';
import { useSurfaceShapeMotion } from '../ui/motion';
import { VoiceInlineStatusAction, VoiceInlineTextEditor } from '../ui/voice-inline-editor';
import { VoiceMicIcon } from '../ui/voice-pill';
import { AgentTargetIcon } from '../agents/agent-status-pill';
import { AnnotationInput, handleCommentTextareaKeyDown, measureAnnotationTextarea } from './annotation-input';
import { ReviewAvatar } from './review-author-popover';
import { useInlineVoiceField } from './use-inline-voice-field.mjs';

/**
 * 统一评论 / 修改单条目卡片骨架：
 * - 顶行：[28px 头像] + [名称 + 时间] + 右上角单一 `...` 更多操作菜单（列表内仅 hover/focus/展开时显现）；
 * - 正文：统一左侧缩进对齐头像右侧，不展示多余常驻状态标签或底部常驻按钮；
 * - 底部插槽：用于原地展开共享评论输入框或回复列表。
 */
export function CommentEntryCard(/** @type {any} */ {
  asCard = true, className = '', avatar, avatarSize = 28, authorName = '我', timeText = '', timeTitle,
  menuItems = [], menuTestId, menuDisabled = false, headerExtra = null, pinnedActions = null,
  hoverActions = false, onBodyClick, selected = false, body, footer = null, ...rest
}) {
  const [actionsOpen, setActionsOpen] = useState(false);
  const hasMenu = menuItems.length > 0;
  const Wrapper = asCard ? Card : 'div';
  const classes = ['comment-entry-card', className].filter(Boolean).join(' ');
  return (
    <Wrapper
      className={classes}
      data-hover-actions={hoverActions ? 'true' : undefined}
      data-has-hover-actions={hoverActions && hasMenu ? 'true' : undefined}
      data-actions-open={actionsOpen ? 'true' : undefined}
      {...rest}>
      <div className="comment-entry-header">
        <div className="comment-entry-author">
          <ReviewAvatar name={avatar?.name || authorName} avatar={avatar?.avatar} src={avatar?.src} size={avatarSize} className="comment-entry-avatar" />
          <div className="comment-entry-meta">
            <Text size="sm" weight="semibold" maxLines={1}>{authorName}</Text>
            {timeText && <Text type="caption" color="tertiary" title={timeTitle}>{timeText}</Text>}
          </div>
        </div>
        {(hasMenu || headerExtra || pinnedActions) && (
          <div className="comment-entry-header-actions">
            {(hasMenu || headerExtra) && (
              <div className={hoverActions ? 'comment-entry-actions comment-entry-actions--hover' : 'comment-entry-actions'}>
                {hasMenu && (
                  <DropdownMenu
                    placement="below" alignment="end" presentation="popover" onOpenChange={setActionsOpen}
                    renderTrigger={trigger => (
                      <IconButton {...trigger} size="sm" variant="ghost" label="更多操作" tooltip="更多操作"
                        isDisabled={menuDisabled} data-change-item-more={menuTestId || undefined} icon={<Glyph name="Ellipsis" size={14} />} />
                    )}
                    items={menuItems}
                  />
                )}
                {headerExtra}
              </div>
            )}
            {pinnedActions && <div className="comment-entry-actions comment-entry-actions--pinned">{pinnedActions}</div>}
          </div>
        )}
      </div>
      {onBodyClick ? (
        <button type="button" className="comment-entry-body-button" onClick={onBodyClick} aria-current={selected || undefined}>
          <div className="comment-entry-body">{body}</div>
        </button>
      ) : (
        <div className="comment-entry-body">{body}</div>
      )}
      {footer}
    </Wrapper>
  );
}

/** @param {any} props */
function CommentComposerInlineField({
  value, label, placeholder, busy, hasAutoFocus, isMultiline, testId, voiceField, onPaste, onMultilineMeasure,
}) {
  const inputRef = useRef(/** @type {any} */ (null));
  const measureRef = useRef({ lastMultiline: null, singleLineWidth: 0, lastWidth: 0 });
  const cbRef = useRef(onMultilineMeasure);
  cbRef.current = onMultilineMeasure;
  const rawValue = String(voiceField.displayText ?? '');
  useLayoutEffect(() => {
    if (hasAutoFocus) inputRef.current?.focus?.({ preventScroll: true });
  }, [hasAutoFocus]);
  useLayoutEffect(() => {
    const node = inputRef.current;
    if (!node) return undefined;
    const resize = () => {
      const result = measureAnnotationTextarea(node, rawValue, measureRef.current, { multiline: isMultiline });
      if (result.changed) cbRef.current?.(result.multiline);
    };
    resize();
    const observer = typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => { if (node.clientWidth !== measureRef.current.lastWidth) resize(); })
      : null;
    observer?.observe(node);
    window.addEventListener('resize', resize);
    return () => { observer?.disconnect(); window.removeEventListener('resize', resize); };
  }, [rawValue, isMultiline]);
  return (
    <div className="canvas-comment-input">
      <VoiceInlineTextEditor
        inputRef={inputRef} className="canvas-inline-voice-textarea"
        testId={testId ? `${testId}-input` : 'comment-composer-input'}
        rows={1} maxLength={2000} ariaLabel={label} placeholder={placeholder} disabled={busy}
        value={String(value ?? '')} finalText={voiceField.finalText} activeClause={voiceField.activeClause}
        insertOffset={voiceField.insertOffset} listening={voiceField.isListening}
        onPointerDown={voiceField.editorHandlers.onPointerDown}
        onCompositionStart={voiceField.editorHandlers.onCompositionStart}
        onCompositionEnd={voiceField.editorHandlers.onCompositionEnd}
        onCut={voiceField.editorHandlers.onCut}
        onPaste={(/** @type {any} */ event) => { voiceField.editorHandlers.onPaste(event); onPaste?.(event); }}
        onChange={(/** @type {any} */ event) => { voiceField.editorHandlers.onChange(event); }}
        onSelect={voiceField.editorHandlers.onSelect}
      />
    </div>
  );
}

/** @param {any} props */
function CommentComposerActions({
  onDirectSubmit, onSave, canSubmit, pending, targetAgent, hasWakeableAgent, canCreateSession,
  saveLabel, saveTooltip, directLabel,
}) {
  const directTooltip = targetAgent
    ? `交给 ${targetAgent.displayName || targetAgent.brandLabel}（Enter）`
    : (hasWakeableAgent ? '交给 AI（Enter）' : (canCreateSession ? '新建 AI 会话并发送（Enter）' : '暂未连接 AI，先存到修改单'));
  return (
    <div className="canvas-inline-composer-actions">
      {onDirectSubmit ? (
        <>
          <IconButton size="sm" variant="secondary" type="button" label={saveLabel} tooltip={saveTooltip}
            data-testid="comment-save-only" icon={<Glyph name="MessageSquarePlus" />} isDisabled={!canSubmit} onClick={onSave} />
          <IconButton size="sm" variant="primary" type="submit" label={directLabel} tooltip={directTooltip}
            data-testid="comment-direct-dispatch" data-target-agent-id={targetAgent?.agentId || undefined}
            data-target-agent-brand={targetAgent ? (targetAgent.brand || 'fallback') : undefined}
            icon={<AgentTargetIcon agent={targetAgent} size={14} fallback={<Glyph name="ArrowUp" />} />}
            isLoading={pending} isDisabled={!canSubmit} />
        </>
      ) : (
        <IconButton size="sm" variant="primary" type="submit" label={saveLabel} tooltip={`${saveLabel}（Enter）`}
          data-testid="comment-save-only" icon={<Glyph name="ArrowUp" />} isLoading={pending} isDisabled={!canSubmit} />
      )}
    </div>
  );
}

/**
 * 统一评论 / 回复 / 补评圆角输入条（22px 全圆角浅灰底、多行自适应、IME 防误发、原生内联实时语音）。
 */
export function CommentComposerBar(/** @type {any} */ {
  value = '', onChange, placeholder, label = '评论内容', hasAutoFocus = false, pending = false, disabled = false,
  canSubmit: canSubmitOverride, leading = null, trailing = null, onSubmit, onDirectSubmit, onDismiss, onPaste,
  agents = [], targetAgent = null, needsAgentPick = false, onSelectTargetAgent: _onSelectTargetAgent = null,
  hasWakeableAgent = true, canCreateSession = false, launchContext = null,
  saveLabel = '仅保存评论', saveTooltip = '仅保存评论（⌘/Ctrl+Enter）', directLabel = '交给 AI',
  className = '', formRef, testId, error = '', onMultilineChange = null, animateShape = true,
  voice = null, captureIdPrefix = '', voiceTargetKind = 'new', voiceReplyNoteId = null, voiceAnchor = null,
  voiceSceneTabId = null, voiceVisible = false, voiceLabel = '语音评论', voiceTestId = undefined,
}) {
  const internalFormRef = useRef(/** @type {any} */ (null));
  const setMergedFormRef = (/** @type {any} */ node) => {
    internalFormRef.current = node;
    if (typeof formRef === 'function') formRef(node);
    else if (formRef && typeof formRef === 'object') formRef.current = node;
  };
  const [wrappedMultiline, setWrappedMultiline] = useState(false);
  const [finalizingVoice, setFinalizingVoice] = useState(false);
  const submitLockRef = useRef(false);
  const voiceField = useInlineVoiceField({
    voice, captureIdPrefix, targetKind: voiceTargetKind, replyNoteId: voiceReplyNoteId,
    anchor: voiceAnchor, sceneTabId: voiceSceneTabId, text: String(value ?? ''), onChangeText: onChange,
  });
  const useInlineVoice = Boolean(voice?.inlineVoiceEnabled && captureIdPrefix);
  const rawValue = useInlineVoice ? String(voiceField.displayText ?? '') : String(value ?? '');
  const trimmed = rawValue.trim();
  const isMultiline = rawValue.length > 0 && (rawValue.includes('\n') || wrappedMultiline);
  useSurfaceShapeMotion(internalFormRef, { isMultiline, enabled: animateShape });
  const busy = pending || disabled || finalizingVoice;
  const needsVoiceFinalize = Boolean(useInlineVoice && (
    voiceField.isListening
    || voiceField.isFinalizingAsr
    || voiceField.isPolishing
    || (voiceField.isMyVoiceSession && voice?.live?.hasContent)
  ));
  const canSubmit = canSubmitOverride !== undefined
    ? (Boolean(canSubmitOverride) || voiceField.isListening || voiceField.hasContent) && !busy
    : (Boolean(trimmed) || voiceField.isListening || voiceField.hasContent) && trimmed.length <= 2000 && !busy;
  const resolvedPlaceholder = useInlineVoice && voiceField.isListening ? '正在听写…随时改字即暂停' : (placeholder ?? '添加评论…');
  const handleMultilineChange = (/** @type {any} */ next) => { setWrappedMultiline(prev => (prev === next ? prev : next)); onMultilineChange?.(next); };
  const submitWithFinalize = (/** @type {any} */ fn) => {
    if (submitLockRef.current || busy) return;
    if (needsVoiceFinalize) {
      submitLockRef.current = true;
      setFinalizingVoice(true);
      void voiceField.finalizeBeforeSubmit(rawValue)
        .then((/** @type {string} */ t) => { if (t) fn(t); })
        .finally(() => { submitLockRef.current = false; setFinalizingVoice(false); });
      return;
    }
    fn(trimmed);
  };
  const handleSave = (/** @type {any} */ event) => { event?.preventDefault?.(); if (canSubmit && onSubmit) submitWithFinalize(onSubmit); };
  const hasPicker = agents.some((/** @type {any} */ agent) => agent?.canWake) || Boolean(launchContext?.launchState?.available);
  const handleDirect = (/** @type {any} */ event) => {
    event?.preventDefault?.();
    if (canSubmit && onDirectSubmit && !(needsAgentPick && hasPicker)) submitWithFinalize(onDirectSubmit);
  };
  const showInlineMic = Boolean(useInlineVoice && voiceVisible && voice?.availability?.visible);

  const handleDismissWithVoice = () => {
    if (useInlineVoice && voice?.hasActiveInlineCapture?.() && !voiceField.isListening) {
      voice.cancelInlineCapture?.();
      voice.resetLiveDraft?.();
    } else if (useInlineVoice && voiceField.isListening) {
      const paused = voice?.pauseForManualEdit?.();
      if (typeof paused?.text === 'string') onChange?.(paused.text);
    }
    onDismiss?.();
  };

  return (
    <form ref={setMergedFormRef} className={['comment-composer-bar', className].filter(Boolean).join(' ')}
      data-testid={testId || undefined} data-multiline={isMultiline ? 'true' : undefined}
      onSubmit={onDirectSubmit ? handleDirect : handleSave} onClick={event => event.stopPropagation()}
      onKeyDown={event => {
        if (useInlineVoice) voiceField.editorHandlers.onKeyDown(event);
        handleCommentTextareaKeyDown(event, { canSubmit, onSubmit: handleSave, onDirectSubmit: onDirectSubmit ? handleDirect : undefined, canDirectSubmit: canSubmit && Boolean(onDirectSubmit), onDismiss: onDismiss ? handleDismissWithVoice : undefined });
      }}>
      {leading ? <div className="canvas-inline-composer-leading">{leading}</div> : null}
      <div className="canvas-inline-composer-field">
        {useInlineVoice ? (
          <CommentComposerInlineField value={value} label={label} placeholder={resolvedPlaceholder} busy={busy}
            hasAutoFocus={hasAutoFocus} isMultiline={isMultiline} testId={testId} voiceField={voiceField}
            onPaste={onPaste} onMultilineMeasure={handleMultilineChange} />
        ) : (
          <AnnotationInput label={label} placeholder={resolvedPlaceholder} value={value} multiline={isMultiline}
            hasAutoFocus={hasAutoFocus} isReadOnly={busy} onChange={(/** @type {any} */ next) => onChange?.(next)}
            onMultilineChange={handleMultilineChange} onPaste={onPaste} />
        )}
      </div>
      <div className="canvas-inline-composer-footer">
        {trailing}
        {useInlineVoice && (
          <VoiceInlineStatusAction
            isFinalizingAsr={voiceField.isFinalizingAsr}
            isPolishing={voiceField.isPolishing}
            canUndoPolish={voiceField.canUndoPolish}
            canRetry={voiceField.canRetry}
            onUndoPolish={() => voiceField.undoPolish()}
            onRetry={() => voiceField.retryLastCapture()}
          />
        )}
        {showInlineMic && (() => {
          const cleanVoiceId = voiceTargetKind === 'new' && captureIdPrefix.startsWith('comment:new:')
            ? captureIdPrefix.slice('comment:new:'.length).replace(/:$/, '')
            : '';
          const micActive = Boolean(voiceField.isListening || voiceField.isLegacyRecording);
          return (
            <IconButton size="sm" variant="ghost" label={voiceField.isListening ? '暂停语音输入' : (voiceField.isLegacyRecording ? '结束录音' : voiceLabel)}
              tooltip={voiceField.isListening ? '暂停语音输入（可随时改字续录）' : (voiceField.isLegacyRecording ? '结束录音' : voiceLabel)}
              data-testid={voiceTestId} data-recording={micActive ? 'true' : undefined}
              icon={<VoiceMicIcon active={micActive} size={16} levels={voice?.levels} telemetryStore={voice?.telemetryStore} />}
              isDisabled={busy} onClick={() => voiceField.toggleVoice(cleanVoiceId ? { id: cleanVoiceId } : undefined)} />
          );
        })()}
        <CommentComposerActions onDirectSubmit={onDirectSubmit} onSave={handleSave} canSubmit={canSubmit}
          pending={pending} targetAgent={targetAgent} hasWakeableAgent={hasWakeableAgent} canCreateSession={canCreateSession}
          saveLabel={saveLabel} saveTooltip={saveTooltip} directLabel={directLabel} />
      </div>
      {error && <Text type="caption" role="status" className="review-author-error">{error}</Text>}
    </form>
  );
}
