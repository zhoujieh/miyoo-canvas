// @ts-check
import React from 'react';
import { splitTextForInlineRender } from '../review/voice-companion-model.mjs';
import './voice-pill.css';

/**
 * 随行语音「音字同框」内联输入框（Capsule 与 Full Session Card 共用唯一受控原语）：
 * - 当存在未定稿半句（`activeClause`）时，底层镜像渲染「深色定稿 + 浅色草稿」双色文本，
 *   顶层原生 `<textarea>` 保持完全透明文字 + 真实光标，支持点击定位、退格修改、中文输入法与自动多行撑高；
 * - 无未定稿半句时自动退回普通原生 `<textarea>` 零开销渲染。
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
  onKeyDown,
  onKeyUp,
  onPointerDown,
  onClick,
  onPaste,
  onCut,
  onCompositionStart,
}) {
  const split = listening
    ? splitTextForInlineRender(finalText || value, activeClause, insertOffset)
    : { beforeText: value, draftText: '', afterText: '', combinedText: value, hasDraft: false };
  const displayValue = split.hasDraft ? split.combinedText : value;
  const showMirror = Boolean(listening && split.hasDraft);

  return (
    <div
      className="ui-voice-inline-editor"
      data-listening={listening ? 'true' : undefined}
      data-has-draft={showMirror ? 'true' : undefined}
    >
      {showMirror && (
        <div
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
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
        onPointerDown={onPointerDown}
        onClick={onClick}
        onPaste={onPaste}
        onCut={onCut}
        onCompositionStart={onCompositionStart}
      />
    </div>
  );
}
