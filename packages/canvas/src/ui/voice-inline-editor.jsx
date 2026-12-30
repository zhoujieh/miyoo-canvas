// @ts-check
import React, { useLayoutEffect, useRef } from 'react';
import { splitTextForInlineRender } from '../review/voice-companion-model.mjs';
import './voice-pill.css';

/**
 * 内联语音无框克制微状态（整理中 / 还原原话 / 重转）：
 * - 零边框、无线条、零高度抖动，仅在复核/整理、自动改词可撤回或失败可重转时轻量显现。
 */
export function VoiceInlineStatusAction(/** @type {any} */ {
  isFinalizingAsr = false,
  isPolishing = false,
  canUndoPolish = false,
  canRetry = false,
  onUndoPolish = null,
  onRetry = null,
}) {
  if (isFinalizingAsr || isPolishing) {
    return (
      <span className="ui-voice-inline-status" data-testid="voice-inline-status" aria-live="polite">
        整理中
      </span>
    );
  }
  if (canUndoPolish && typeof onUndoPolish === 'function') {
    return (
      <button
        type="button"
        className="ui-voice-inline-undo-btn"
        data-testid="voice-inline-undo-polish"
        onMouseDown={(/** @type {any} */ e) => e.preventDefault()}
        onClick={(/** @type {any} */ e) => {
          e.stopPropagation();
          onUndoPolish();
        }}
      >
        还原原话
      </button>
    );
  }
  if (canRetry && typeof onRetry === 'function') {
    return (
      <button
        type="button"
        className="ui-voice-inline-undo-btn"
        data-testid="voice-inline-retry"
        onMouseDown={(/** @type {any} */ e) => e.preventDefault()}
        onClick={(/** @type {any} */ e) => {
          e.stopPropagation();
          void onRetry();
        }}
      >
        重转
      </button>
    );
  }
  return null;
}

/**
 * 随行语音「音字同框」内联输入框（全站 6 框共用唯一受控原语）：
 * - 当存在未定稿半句（`activeClause`）时，底层镜像渲染「深色定稿 + 浅色草稿」双色文本，
 *   顶层原生 `<textarea>` 保持完全透明文字 + 真实光标，并实时同步纵向 `scrollTop`；
 * - 中段续录（`afterText` 非空）时经 `useLayoutEffect` 将光标钉在 `beforeText.length + draftText.length`，防止跳尾。
 */
export function VoiceInlineTextEditor(/** @type {any} */ {
  inputRef,
  className = '',
  testId = 'companion-capsule-input',
  value = '',
  finalText = '',
  activeClause = '',
  insertOffset = null,
  listening = false,
  placeholder = '',
  ariaLabel = '告诉 MiYoo AI 想要做什么',
  disabled = false,
  maxLength = 4000,
  rows = 1,
  onFocus,
  onBlur,
  onChange,
  onSelect,
  onScroll,
  onKeyDown,
  onKeyUp,
  onPointerDown,
  onClick,
  onPaste,
  onCut,
  onCompositionStart,
  onCompositionEnd,
}) {
  const mirrorRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const split = listening
    ? splitTextForInlineRender(finalText || value, activeClause, insertOffset)
    : { beforeText: value, draftText: '', afterText: '', combinedText: value, hasDraft: false };
  const displayValue = split.hasDraft ? split.combinedText : value;
  const showMirror = Boolean(listening && split.hasDraft);
  const pinnedCaretPos = split.beforeText.length + split.draftText.length;

  // 中段续录时把原生 textarea 光标钉位到 `beforeText + draftText` 末尾，并同步镜像滚动偏移
  useLayoutEffect(() => {
    const el = inputRef?.current;
    if (!el) return;
    if (showMirror && mirrorRef.current) {
      mirrorRef.current.scrollTop = el.scrollTop || 0;
      mirrorRef.current.scrollLeft = el.scrollLeft || 0;
    }
    if (listening && split.hasDraft && split.afterText && typeof el.setSelectionRange === 'function') {
      const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
      if (!activeEl || activeEl === el) {
        try { el.setSelectionRange(pinnedCaretPos, pinnedCaretPos); } catch { /* 非可聚焦态忽略 */ }
      }
    }
  }, [inputRef, listening, showMirror, split.hasDraft, split.afterText, pinnedCaretPos, displayValue]);

  const handleScroll = (/** @type {any} */ event) => {
    if (mirrorRef.current && event?.currentTarget) {
      mirrorRef.current.scrollTop = event.currentTarget.scrollTop;
      mirrorRef.current.scrollLeft = event.currentTarget.scrollLeft;
    }
    onScroll?.(event);
  };

  return (
    <div
      className="ui-voice-inline-editor"
      data-listening={listening ? 'true' : undefined}
      data-has-draft={showMirror ? 'true' : undefined}
    >
      {showMirror && (
        <div
          ref={mirrorRef}
          className={['ui-voice-inline-mirror', className].filter(Boolean).join(' ')}
          data-testid="companion-voice-inline-mirror"
          aria-hidden="true"
        >
          <span className="ui-voice-text-final" data-testid="companion-voice-text-final">
            {split.beforeText}
          </span>
          <span className="ui-voice-text-draft" data-testid="companion-voice-text-draft">
            {split.draftText}
          </span>
          {split.afterText ? (
            <span className="ui-voice-text-final">{split.afterText}</span>
          ) : null}
          {/* 尾随零宽空格保证换行符结尾时镜像层与 textarea 高度严格一致 */}
          {'\u200b'}
        </div>
      )}
      <textarea
        ref={inputRef}
        className={[className, showMirror ? 'ui-voice-inline-textarea--mirror' : ''].filter(Boolean).join(' ')}
        data-testid={testId}
        data-voice-listening={listening ? 'true' : undefined}
        rows={rows}
        maxLength={maxLength}
        aria-label={ariaLabel}
        placeholder={placeholder}
        disabled={disabled}
        value={displayValue}
        onFocus={onFocus}
        onBlur={onBlur}
        onChange={onChange}
        onSelect={onSelect}
        onScroll={handleScroll}
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
        onPointerDown={onPointerDown}
        onClick={onClick}
        onPaste={onPaste}
        onCut={onCut}
        onCompositionStart={onCompositionStart}
        onCompositionEnd={onCompositionEnd}
      />
    </div>
  );
}
