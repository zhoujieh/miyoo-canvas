// @ts-check
import React, { useLayoutEffect, useRef } from 'react';
import { TextArea } from '../ui/controls';

export function isImeComposingKeyEvent(/** @type {any} */ event) {
  return Boolean(event?.nativeEvent?.isComposing || event?.isComposing || event?.keyCode === 229);
}

/**
 * 评论输入框统一按键处理：
 * - 中文输入法选词（isComposing / keyCode 229）期间绝不误触发提交；
 * - 当提供 onDirectSubmit 时：纯 Enter 直接交给 Agent，Cmd/Ctrl+Enter 仅保存评论，Shift+Enter 换行；
 * - 未提供 onDirectSubmit（如行内编辑/回复）时：纯 Enter 提交，Shift+Enter 换行；
 * - Escape 触发就地收起。
 */
export function handleCommentTextareaKeyDown(/** @type {any} */ event, /** @type {any} */ { onSubmit, onDirectSubmit, onDismiss, canSubmit = true, canDirectSubmit = true } = {}) {
  if (!event || isImeComposingKeyEvent(event)) return false;
  if (event.target?.tagName && event.target.tagName !== 'TEXTAREA') return false;

  if (event.key === 'Escape' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
    if (!onDismiss) return false;
    event.preventDefault?.();
    event.stopPropagation?.();
    onDismiss(event);
    return true;
  }

  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey) {
    if (!onDirectSubmit) return false;
    event.preventDefault?.();
    if (canSubmit && onSubmit) {
      onSubmit(event);
      return true;
    }
    return false;
  }

  if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
    event.preventDefault?.();
    if (onDirectSubmit) {
      if (canDirectSubmit && canSubmit) {
        onDirectSubmit(event);
        return true;
      }
      return false;
    }
    if (canSubmit && onSubmit) {
      onSubmit(event);
      return true;
    }
    return false;
  }
  return false;
}

export function measureAnnotationTextarea(/** @type {any} */ node, /** @type {any} */ value, /** @type {any} */ state, /** @type {any} */ { multiline: multilineProp = false } = {}) {
  const style = getComputedStyle(node);
  const line = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.5;
  const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
  const border = parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
  const scroll = node.scrollTop;
  const width = node.clientWidth;
  state.lastWidth = width;
  if (!state.lastMultiline && !multilineProp && width > 0) {
    state.singleLineWidth = width;
  }
  const singleLineHeight = Math.round(line + padding + border);
  const maxHeight = Math.round(line * 8 + padding + border);
  const text = String(value ?? '');
  if (text.length === 0) {
    const emptyStyleHeight = singleLineHeight + 'px';
    if (node.style.height !== emptyStyleHeight) node.style.height = emptyStyleHeight;
    if (node.style.overflowY !== 'hidden') node.style.overflowY = 'hidden';
    const changed = state.lastMultiline !== false;
    state.lastMultiline = false;
    return { height: singleLineHeight, multiline: false, changed };
  }
  node.style.height = '0px';
  const content = node.scrollHeight + border;
  const hasNewline = text.includes('\n');
  const isSingleLine = !hasNewline && content <= singleLineHeight + 2;
  const height = isSingleLine
    ? singleLineHeight
    : Math.max(singleLineHeight, Math.min(maxHeight, content));
  let multiline = false;
  if (hasNewline) {
    multiline = true;
  } else if (state.lastMultiline && state.singleLineWidth > 0) {
    const prevWidth = node.style.width;
    node.style.width = state.singleLineWidth + 'px';
    node.style.height = '0px';
    const narrowContent = node.scrollHeight + border;
    node.style.width = prevWidth;
    multiline = narrowContent > singleLineHeight + 2;
  } else {
    multiline = content > singleLineHeight + 2;
  }
  const roundedHeight = isSingleLine ? singleLineHeight : Math.ceil(height);
  const nextStyleHeight = roundedHeight + 'px';
  if (node.style.height !== nextStyleHeight) node.style.height = nextStyleHeight;
  const nextOverflowY = content > height + 1 ? 'auto' : 'hidden';
  if (node.style.overflowY !== nextOverflowY) node.style.overflowY = nextOverflowY;
  node.scrollTop = scroll;
  const changed = state.lastMultiline !== multiline;
  state.lastMultiline = multiline;
  return { height: roundedHeight, multiline, changed };
}

export function AnnotationInput(/** @type {any} */ { value, className, containerClassName, onMultilineChange, multiline: multilineProp, ...props }) {
  const input = useRef(/** @type {any} */ (null));
  const multilineCallbackRef = useRef(onMultilineChange);
  const measureStateRef = useRef({ lastMultiline: null, singleLineWidth: 0, lastWidth: 0 });
  multilineCallbackRef.current = onMultilineChange;
  useLayoutEffect(() => {
    if (props.hasAutoFocus) input.current?.focus({ preventScroll: true });
  }, [props.hasAutoFocus]);
  useLayoutEffect(() => {
    const node = input.current;
    if (!node) return undefined;
    function resize() {
      const result = measureAnnotationTextarea(node, value, measureStateRef.current, { multiline: Boolean(multilineProp) });
      if (result.changed) multilineCallbackRef.current?.(result.multiline);
    }
    resize();
    let observer = null;
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(() => {
        if (node.clientWidth !== measureStateRef.current.lastWidth) resize();
      });
      observer.observe(node);
    }
    window.addEventListener('resize', resize);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', resize);
    };
  }, [value, multilineProp]);
  const containerClasses = ['canvas-comment-input', containerClassName].filter(Boolean).join(' ');
  return <TextArea ref={input} {...props} value={value} rows={1} width="100%" isLabelHidden maxLength={2000}
    className={className} containerClassName={containerClasses} />;
}
