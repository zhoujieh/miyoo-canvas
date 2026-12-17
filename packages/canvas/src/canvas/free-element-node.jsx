import React, { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  computeAutoTextHeight,
  DEFAULT_FREE_TEXT_WIDTH,
  isFixedWidthText,
  measureFreeTextNatural,
  oneLineTextHeight,
  renderedTextWidth,
} from './free-elements-model.mjs';
import { projectUrl } from './project-path.mjs';

const cornerHandles = ['nw', 'ne', 'sw', 'se'];
const textHandles = ['nw', 'ne', 'sw', 'se', 'e', 'w'];

export const FreeElementNode = memo(function FreeElementNode({
  id,
  data: element,
  selected,
  editing,
  onSelect,
  onStartEdit,
  onCommitText,
  onCancelEdit,
  onStartResize,
  onResetTextAutoWidth,
}) {
  const [draft, setDraft] = useState(element.text ?? '');
  const [editorHeight, setEditorHeight] = useState(element.h);
  const [editorWidth, setEditorWidth] = useState(element.w);
  const textareaRef = useRef(null);
  const committedRef = useRef(false);

  useEffect(() => {
    if (editing) {
      setDraft(element.text ?? '');
      setEditorHeight(element.h);
      committedRef.current = false;
      const node = textareaRef.current;
      if (node) {
        node.focus();
        if (element.text) {
          node.setSelectionRange(node.value.length, node.value.length);
        }
      }
    }
  }, [editing, element.h, element.text]);

  // 编辑态：固定宽文本保持固定宽度换行；自动宽文本随草稿内容自然宽度增长直到默认最大宽度。
  useLayoutEffect(() => {
    if (!editing || element.kind !== 'text') return;
    if (isFixedWidthText(element)) {
      setEditorWidth(prev => (prev === element.w ? prev : element.w));
      return;
    }
    const size = Number.isFinite(element.fontSize) ? element.fontSize : 16;
    const nextW = renderedTextWidth(measureFreeTextNatural(draft, size), DEFAULT_FREE_TEXT_WIDTH);
    setEditorWidth(prev => (prev === nextW ? prev : nextW));
  }, [draft, editing, element]);

  useLayoutEffect(() => {
    if (!editing || element.kind !== 'text') return;
    const node = textareaRef.current;
    if (!node) return;
    node.style.height = 'auto';
    const nextH = computeAutoTextHeight(node.scrollHeight, { minH: oneLineTextHeight(element.fontSize) });
    node.style.height = `${nextH}px`;
    setEditorHeight(prev => (prev === nextH ? prev : nextH));
  }, [draft, editing, editorWidth, element.fontSize, element.kind, element.w]);

  function finish(cancelled = false) {
    if (committedRef.current) return;
    committedRef.current = true;
    if (cancelled && !element.text) {
      onCancelEdit?.(id);
      return;
    }
    onCommitText?.(id, draft);
  }

  const fontSize = Number.isFinite(element.fontSize) ? element.fontSize : 16;
  const handles = element.kind === 'text' ? textHandles : cornerHandles;

  return (
    <div
      data-element={id}
      data-element-kind={element.kind}
      data-element-selected={selected || undefined}
      data-element-editing={editing || undefined}
      data-element-move-handle={editing ? undefined : id}
      className="canvas-free-element"
      style={{
        width: editing && element.kind === 'text' ? editorWidth : element.w,
        height: editing && element.kind === 'text' ? editorHeight : element.h,
        ...(element.kind === 'text' ? { fontSize: `${fontSize}px` } : {}),
        ...(element.color ? { color: element.color } : {}),
      }}
      onClick={event => {
        if (editing) {
          event.stopPropagation();
          return;
        }
        event.stopPropagation();
        onSelect?.(id, true, { shiftKey: event.shiftKey });
      }}
      onDoubleClick={event => {
        if (element.kind !== 'text') return;
        event.stopPropagation();
        onStartEdit?.(id);
      }}
    >
      {element.kind === 'text' ? (
        editing ? (
          <textarea
            ref={textareaRef}
            className="canvas-free-text-editor nodrag"
            data-testid="free-text-editor"
            aria-label="编辑画布文本"
            rows={1}
            value={draft}
            onChange={event => setDraft(event.target.value)}
            onPointerDown={event => event.stopPropagation()}
            onKeyDown={event => {
              if (event.nativeEvent?.isComposing || event.keyCode === 229 || event.key === 'Process') return;
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                finish(false);
              } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                event.stopPropagation();
                finish(false);
              }
            }}
            onBlur={() => finish(false)}
          />
        ) : (
          <div className="canvas-free-text-body">{element.text}</div>
        )
      ) : (
        <img
          className="canvas-free-image"
          src={projectUrl(element.src)}
          alt={element.alt || '画布图片'}
          draggable={false}
        />
      )}

      {selected && !editing && (
        <div className="canvas-free-selection" aria-hidden="true">
          {handles.map(handle => (
            <button
              key={handle}
              type="button"
              tabIndex={-1}
              className={`canvas-free-handle canvas-free-handle--${handle} nodrag`}
              data-element-resize-handle={handle}
              data-element-id={id}
              aria-label={`缩放 ${handle}`}
              onPointerDown={event => {
                event.stopPropagation();
                onStartResize?.(event, element, handle);
              }}
              onDoubleClick={event => {
                event.stopPropagation();
                if ((handle === 'e' || handle === 'w') && element.kind === 'text' && isFixedWidthText(element)) {
                  onResetTextAutoWidth?.(id);
                }
              }}
              onClick={event => event.stopPropagation()}
            />
          ))}
        </div>
      )}
    </div>
  );
});
