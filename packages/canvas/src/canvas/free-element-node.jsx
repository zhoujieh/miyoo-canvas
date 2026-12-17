import React, { memo, useEffect, useRef, useState } from 'react';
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
}) {
  const [draft, setDraft] = useState(element.text ?? '');
  const textareaRef = useRef(null);
  const committedRef = useRef(false);

  useEffect(() => {
    if (editing) {
      setDraft(element.text ?? '');
      committedRef.current = false;
      const node = textareaRef.current;
      if (node) {
        node.focus();
        if (element.text) {
          node.setSelectionRange(node.value.length, node.value.length);
        }
      }
    }
  }, [editing, element.text]);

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
        width: element.w,
        height: element.h,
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
            value={draft}
            placeholder="输入文字…"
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
              onClick={event => event.stopPropagation()}
            />
          ))}
        </div>
      )}
    </div>
  );
});
