// @ts-check
import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  computeAutoTextHeight,
  DEFAULT_FREE_TEXT_WIDTH,
  isFixedWidthText,
  oneLineTextHeight,
  renderedTextWidth,
} from './free-elements-model.mjs';
import {
  createMarkdownFragment,
  htmlToMarkdown,
  matchMarkdownShortcut,
  populateEditorDom,
  renderMarkdownReact,
  resolveClipboardText,
} from './free-text-markdown.mjs';
import { projectUrl } from '../lib/project-path.mjs';
import { ResizeHandles } from './resize-handles';

function isComposingKey(/** @type {any} */ event) {
  return Boolean(event.nativeEvent?.isComposing || event.keyCode === 229 || event.key === 'Process');
}

function placeCaretAtEnd(/** @type {any} */ el) {
  if (typeof window === 'undefined' || typeof document === 'undefined' || !el) return;
  const selection = window.getSelection?.();
  if (!selection) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  selection.removeAllRanges();
  selection.addRange(range);
}

function placeCaretInside(/** @type {any} */ node, atStart = true) {
  if (typeof window === 'undefined' || typeof document === 'undefined' || !node) return;
  const selection = window.getSelection?.();
  if (!selection) return;
  const range = document.createRange();
  range.selectNodeContents(node);
  range.collapse(atStart);
  selection.removeAllRanges();
  selection.addRange(range);
}

function findDirectBlock(/** @type {any} */ root, /** @type {any} */ node) {
  let cur = node?.nodeType === 1 ? node : node?.parentNode;
  while (cur && cur !== root && cur.parentNode !== root) {
    cur = cur.parentNode;
  }
  return cur && cur !== root ? cur : null;
}

function tryApplySpaceShortcut(/** @type {any} */ editor) {
  if (typeof window === 'undefined' || typeof document === 'undefined' || !editor) return false;
  const selection = window.getSelection?.();
  if (!selection?.rangeCount || !selection.isCollapsed) return false;
  const range = selection.getRangeAt(0);
  if (!editor.contains(range.startContainer)) return false;

  const container = range.startContainer;
  if (container.nodeType !== 3) return false;
  const rawBefore = (container.nodeValue ?? '').slice(0, range.startOffset);
  const shortcut = matchMarkdownShortcut(rawBefore);
  if (!shortcut) return false;

  const block = findDirectBlock(editor, container);
  const parentEl = container.parentNode?.nodeType === 1 ? /** @type {HTMLElement} */ (container.parentNode) : null;
  const insideLi = parentEl?.tagName === 'LI' ? parentEl : null;

  // 在已有 <li> 内输入 `[ ] ` / `[x] ` 转为任务列表项
  if (shortcut.kind === 'task' && insideLi) {
    const restText = (container.nodeValue ?? '').slice(range.startOffset);
    container.nodeValue = restText;
    insideLi.setAttribute('data-task', 'true');
    insideLi.setAttribute('data-checked', shortcut.checked ? 'true' : 'false');
    const existingCb = insideLi.querySelector(':scope > input.canvas-md-checkbox');
    if (existingCb) existingCb.remove();
    const cb = document.createElement('input');
    cb.setAttribute('type', 'checkbox');
    cb.className = 'canvas-md-checkbox';
    cb.checked = Boolean(shortcut.checked);
    if (shortcut.checked) cb.setAttribute('checked', '');
    insideLi.insertBefore(cb, insideLi.firstChild);
    const caretRange = document.createRange();
    caretRange.setStart(container, 0);
    caretRange.collapse(true);
    selection.removeAllRanges();
    selection.addRange(caretRange);
    return true;
  }

  // 仅当光标位于当前块开头（前缀无其他兄弟内容）时触发块级转换
  const prefixRange = document.createRange();
  if (block) prefixRange.setStart(block, 0);
  else prefixRange.setStart(editor, 0);
  prefixRange.setEnd(container, range.startOffset);
  if (prefixRange.toString() !== rawBefore) return false;

  // 收集当前块内前缀之后的剩余子节点
  const remainder = document.createRange();
  remainder.setStart(container, range.startOffset);
  if (block) remainder.setEndAfter(block.lastChild ?? container);
  else {
    const tail = container.nextSibling ?? container;
    remainder.setEndAfter(tail);
  }
  const restFrag = remainder.extractContents();

  let replacement;
  let caretTarget;
  if (shortcut.kind === 'heading') {
    replacement = document.createElement(`h${shortcut.level}`);
    replacement.appendChild(restFrag);
    caretTarget = replacement;
  } else if (shortcut.kind === 'bullet' || shortcut.kind === 'ordered' || shortcut.kind === 'task') {
    replacement = document.createElement(shortcut.kind === 'ordered' ? 'ol' : 'ul');
    const li = document.createElement('li');
    if (shortcut.kind === 'task') {
      li.setAttribute('data-task', 'true');
      li.setAttribute('data-checked', shortcut.checked ? 'true' : 'false');
      const cb = document.createElement('input');
      cb.setAttribute('type', 'checkbox');
      cb.className = 'canvas-md-checkbox';
      cb.checked = Boolean(shortcut.checked);
      if (shortcut.checked) cb.setAttribute('checked', '');
      li.appendChild(cb);
    }
    li.appendChild(restFrag);
    replacement.appendChild(li);
    caretTarget = li;
  } else if (shortcut.kind === 'blockquote') {
    replacement = document.createElement('blockquote');
    const p = document.createElement('p');
    p.appendChild(restFrag);
    replacement.appendChild(p);
    caretTarget = p;
  } else {
    return false;
  }

  if (caretTarget.childNodes.length === 0 || (shortcut.kind === 'task' && caretTarget.childNodes.length === 1)) {
    caretTarget.appendChild(document.createTextNode(''));
  }

  if (block && block.parentNode === editor) {
    editor.replaceChild(replacement, block);
  } else {
    container.parentNode?.replaceChild(replacement, container);
  }
  placeCaretInside(caretTarget, shortcut.kind !== 'task');
  return true;
}

export function ensureEmptyEditorParagraph(/** @type {any} */ editor, /** @type {any} */ doc = typeof document !== 'undefined' ? document : null) {
  if (!editor || !doc || editor.childNodes.length > 0) return null;
  const p = doc.createElement('p');
  p.appendChild(doc.createElement('br'));
  editor.appendChild(p);
  return p;
}

function isOnlyEmptyParagraph(/** @type {any} */ editor) {
  if (!editor || editor.childNodes.length !== 1) return false;
  const only = editor.firstChild;
  if (only?.nodeType !== 1 || only.tagName !== 'P') return false;
  const kids = [...(only.childNodes ?? [])].filter((/** @type {any} */ kid) => !(kid.nodeType === 3 && !kid.nodeValue));
  return kids.length === 0 || (kids.length === 1 && kids[0].nodeType === 1 && kids[0].tagName === 'BR');
}

export function insertMarkdownAtCaret(/** @type {any} */ editor, /** @type {any} */ text, /** @type {any} */ source, /** @type {any} */ doc = typeof document !== 'undefined' ? document : null, /** @type {any} */ win = typeof window !== 'undefined' ? window : null) {
  if (!win || !doc || !editor) return false;
  const frag = createMarkdownFragment(text, doc);
  if (!frag) return false;

  // 若仅为单段落无块级结构，解包为行内节点插入光标处，避免打断当前句子。
  let insertNode = frag;
  let unwrappedInline = false;
  if (source !== 'html' || frag.childNodes.length === 1) {
    if (frag.childNodes.length === 1 && frag.firstChild?.tagName === 'P') {
      const inlineFrag = doc.createDocumentFragment();
      while (frag.firstChild.firstChild) inlineFrag.appendChild(frag.firstChild.firstChild);
      insertNode = inlineFrag;
      unwrappedInline = true;
    }
  }

  const lastInserted = insertNode.lastChild;
  const selection = win.getSelection?.();
  if (isOnlyEmptyParagraph(editor)) {
    const emptyPara = editor.firstChild;
    if (unwrappedInline) {
      while (emptyPara.firstChild) emptyPara.removeChild(emptyPara.firstChild);
      emptyPara.appendChild(insertNode);
    } else {
      editor.removeChild(emptyPara);
      editor.appendChild(insertNode);
    }
  } else {
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    if (range && editor.contains(range.startContainer)) {
      range.deleteContents();
      range.insertNode(insertNode);
    } else {
      // 新建空文本立刻粘贴时若 selection 无有效 range 或不在 editor 内，兜底追加到末尾并放置光标。
      editor.appendChild(insertNode);
    }
  }
  if (selection && lastInserted) {
    const after = doc.createRange();
    after.setStartAfter(lastInserted);
    after.collapse(true);
    selection.removeAllRanges();
    selection.addRange(after);
  }
  return true;
}

/** @public */
export function measureEditorNaturalWidth(/** @type {any} */ node) {
  if (!node) return 0;
  const prevWidth = node.style.width;
  node.style.width = 'max-content';
  // 使用不受祖先 transform: scale(zoom) 影响的未缩放布局尺寸测宽，避免非 100% 缩放倍率错乱。
  const naturalW = node.scrollWidth || node.offsetWidth || 0;
  node.style.width = prevWidth;
  return naturalW;
}

export function measureEditorMetrics(/** @type {any} */ node, /** @type {any} */ { fixedWidth = false, elementWidth = 0, fontSize = 16 } = {}) {
  if (!node) return null;
  const prevWidth = node.style.width;
  const prevHeight = node.style.height;
  const minH = oneLineTextHeight(fontSize);
  let naturalW = 0;
  let naturalH = minH;
  let nextW = elementWidth;
  if (!fixedWidth) {
    node.style.width = 'max-content';
    node.style.height = 'auto';
    naturalW = node.scrollWidth || node.offsetWidth || 0;
    naturalH = computeAutoTextHeight(node.scrollHeight, { minH });
    nextW = renderedTextWidth(naturalW, DEFAULT_FREE_TEXT_WIDTH);
  }
  // 按目标渲染宽度同步测高，消除容器仍停留在旧宽度（如初始 48px）时折行测出虚高再弹回的抖动。
  node.style.width = `${nextW}px`;
  node.style.height = 'auto';
  let nextH = computeAutoTextHeight(node.scrollHeight, { minH });
  // 自动宽未触顶时若因 scrollWidth 亚像素舍入少 0.x px 导致非预期折行，补 1px 对齐展示态 Math.ceil 测宽。
  if (!fixedWidth && nextW < DEFAULT_FREE_TEXT_WIDTH && nextH > naturalH) {
    nextW = Math.min(DEFAULT_FREE_TEXT_WIDTH, nextW + 1);
    node.style.width = `${nextW}px`;
    nextH = computeAutoTextHeight(node.scrollHeight, { minH });
  }
  node.style.width = prevWidth;
  node.style.height = prevHeight;
  return { w: nextW, h: nextH };
}

export function shouldIgnoreEditorBlur(/** @type {any} */ editorEl, /** @type {any} */ event) {
  const next = event?.relatedTarget;
  if (!next) return false;
  if (editorEl?.contains?.(next)) return true;
  if (typeof next.closest === 'function') {
    if (next.closest('[data-testid="free-text-toolbar"], .canvas-free-text-toolbar')) return true;
    if (next.closest('[role="menu"], [role="menuitem"], [popover]')) return true;
  }
  return false;
}

export function dispatchFreeTextKeyDown(/** @type {any} */ event, /** @type {any} */ { onFinish, onFormat, onSpaceShortcut }) {
  if (isComposingKey(event)) return false;
  if (event.key === 'Escape' || (event.key === 'Enter' && (event.metaKey || event.ctrlKey))) {
    event.preventDefault();
    event.stopPropagation();
    // 按 Esc 保存当前输入内容（仅空白草稿由 onCommitElementText 清理），不清空已输入文字。
    onFinish?.(false);
    return true;
  }
  if ((event.metaKey || event.ctrlKey) && !event.altKey) {
    const lower = event.key.toLowerCase();
    if (lower === 'b' || lower === 'i') {
      event.preventDefault();
      event.stopPropagation();
      onFormat?.(lower === 'b' ? 'bold' : 'italic');
      return true;
    }
  }
  if (event.key === ' ' && !event.metaKey && !event.ctrlKey && !event.altKey) {
    if (onSpaceShortcut?.()) {
      event.preventDefault();
      event.stopPropagation();
      return true;
    }
  }
  return false;
}

export const FreeElementNode = memo(function FreeElementNode(/** @type {any} */ {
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
  const [editorHeight, setEditorHeight] = useState(element.h);
  const [editorWidth, setEditorWidth] = useState(element.w);
  const editorRef = useRef(/** @type {any} */ (null));
  const committedRef = useRef(false);
  const dirtyRef = useRef(false);
  const fontSize = Number.isFinite(element.fontSize) ? element.fontSize : 16;

  const syncEditorMetrics = useCallback(() => {
    const node = editorRef.current;
    if (!node || element.kind !== 'text') return;
    const metrics = measureEditorMetrics(node, {
      fixedWidth: isFixedWidthText(element),
      elementWidth: element.w,
      fontSize,
    });
    if (!metrics) return;
    setEditorWidth((/** @type {any} */ prev) => (prev === metrics.w ? prev : metrics.w));
    setEditorHeight((/** @type {any} */ prev) => (prev === metrics.h ? prev : metrics.h));
  }, [element, fontSize]);

  useLayoutEffect(() => {
    if (!editing || element.kind !== 'text') return;
    const node = editorRef.current;
    if (!node) return;
    committedRef.current = false;
    dirtyRef.current = false;
    populateEditorDom(node, element.text ?? '', document);
    const emptyPara = ensureEmptyEditorParagraph(node, document);
    node.focus();
    if (emptyPara) placeCaretInside(emptyPara, true);
    else placeCaretAtEnd(node);
    syncEditorMetrics();
    return () => {
      // 退出编辑态时清空手动注入的 DOM 子节点，配合 key 隔离双重防止残留重复内容。
      while (node.firstChild) node.removeChild(node.firstChild);
    };
  }, [editing, element.id, element.kind]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    if (!editing || element.kind !== 'text') return;
    syncEditorMetrics();
  }, [editing, element.kind, fontSize, element.w, element.fixedWidth, syncEditorMetrics]);

  useEffect(() => {
    if (!editing || element.kind !== 'text') return;
    const node = editorRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => syncEditorMetrics());
    observer.observe(node);
    return () => observer.disconnect();
  }, [editing, element.kind, syncEditorMetrics]);

  const renderedMarkdown = useMemo(() => {
    if (element.kind !== 'text' || editing) return null;
    return renderMarkdownReact(element.text ?? '', React);
  }, [editing, element.kind, element.text]);

  function finish(cancelled = false) {
    if (committedRef.current) return;
    committedRef.current = true;
    const node = editorRef.current;
    if (cancelled && !element.text) {
      onCancelEdit?.(id);
      return;
    }
    if (!dirtyRef.current && element.text) {
      // 双击进入未修改直接失焦：退出编辑但不触发无意义落盘与撤销栈记录。
      onCancelEdit?.(id);
      return;
    }
    const nextMarkdown = node ? htmlToMarkdown(node) : (element.text ?? '');
    onCommitText?.(id, nextMarkdown);
  }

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
        ...(editing && element.kind === 'text'
          ? { height: editorHeight, minHeight: oneLineTextHeight(fontSize) }
          : { minHeight: element.h, height: element.kind === 'text' ? 'auto' : element.h }),
        ...(element.kind === 'text' ? { fontSize: `${fontSize}px` } : {}),
        ...(element.color ? { color: element.color } : {}),
      }}
      onClick={(/** @type {any} */ event) => {
        if (editing) {
          event.stopPropagation();
          return;
        }
        const anchor = event.target?.closest?.('a');
        if (anchor && !(event.metaKey || event.ctrlKey)) {
          // 普通点击优先选区/拖拽/双击，仅 ⌘/Ctrl+点击打开链接。
          event.preventDefault();
        }
        event.stopPropagation();
        onSelect?.(id, true, { shiftKey: event.shiftKey });
      }}
      onDoubleClick={(/** @type {any} */ event) => {
        if (element.kind !== 'text') return;
        event.stopPropagation();
        onStartEdit?.(id);
      }}
    >
      {element.kind === 'text' ? (
        editing ? (
          <div
            key="editor"
            ref={editorRef}
            contentEditable
            suppressContentEditableWarning
            role="textbox"
            aria-multiline="true"
            className="canvas-free-text-editor canvas-free-text-body nodrag"
            data-testid="free-text-editor"
            aria-label="编辑画布文本"
            onInput={() => {
              dirtyRef.current = true;
              syncEditorMetrics();
            }}
            onCompositionEnd={() => {
              syncEditorMetrics();
            }}
            onChange={(/** @type {any} */ event) => {
              const target = event.target;
              if (target?.tagName === 'INPUT' && target.type === 'checkbox') {
                const li = target.closest?.('li');
                if (li) li.setAttribute('data-checked', target.checked ? 'true' : 'false');
                dirtyRef.current = true;
              }
            }}
            onPointerDown={(/** @type {any} */ event) => event.stopPropagation()}
            onPaste={(/** @type {any} */ event) => {
              const resolved = resolveClipboardText(event.clipboardData);
              if (!resolved) return;
              event.preventDefault();
              event.stopPropagation();
              if (insertMarkdownAtCaret(editorRef.current, resolved.text, resolved.source)) {
                dirtyRef.current = true;
                syncEditorMetrics();
              }
            }}
            onKeyDown={(/** @type {any} */ event) => {
              dispatchFreeTextKeyDown(event, {
                onFinish: finish,
                onFormat: (/** @type {any} */ command) => {
                  document.execCommand?.(command);
                  dirtyRef.current = true;
                  syncEditorMetrics();
                },
                onSpaceShortcut: () => {
                  if (!tryApplySpaceShortcut(editorRef.current)) return false;
                  dirtyRef.current = true;
                  syncEditorMetrics();
                  return true;
                },
              });
            }}
            onBlur={(/** @type {any} */ event) => {
              if (shouldIgnoreEditorBlur(editorRef.current, event)) return;
              finish(false);
            }}
          />
        ) : (
          <div key="display" className="canvas-free-text-body">{renderedMarkdown}</div>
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
        <ResizeHandles
          targetType="element"
          targetId={id}
          showCorners
          className="canvas-free-selection"
          ariaLabelPrefix="缩放"
          onHandlePointerDown={(/** @type {any} */ event, /** @type {any} */ handle) => {
            event.stopPropagation();
            onStartResize?.(event, element, handle);
          }}
          onHandleDoubleClick={(/** @type {any} */ event, /** @type {any} */ handle) => {
            event.stopPropagation();
            if ((handle === 'e' || handle === 'w') && element.kind === 'text' && isFixedWidthText(element)) {
              onResetTextAutoWidth?.(id);
            }
          }}
          onHandleClick={(/** @type {any} */ event) => event.stopPropagation()}
        />
      )}
    </div>
  );
});
