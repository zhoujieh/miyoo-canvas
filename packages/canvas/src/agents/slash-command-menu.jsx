import React, {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { Glyph } from '../ui/icons';
import { animateMotionValue, motion, MOTION_DURATION, MOTION_EASE, MOTION_PRESETS, useMotionValue, useReducedMotion } from '../ui/motion';
import {
  applySlashSelection,
  clampActiveIndex,
  filterSlashItems,
  handleSlashKeyDown,
  parseSlashTrigger,
  prepareSlashCandidates,
  SLASH_ITEM_KINDS,
} from './slash-command-model.mjs';
import '../ui/slash-command-menu.css';

const EMPTY = Object.freeze([]);
const SLASH_HIGHLIGHT_SPRING = Object.freeze({ type: 'spring', stiffness: 580, damping: 42, mass: 0.45 });
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export { handleSlashKeyDown };

/**
 * 键盘方向键切换激活项时仅滚动命令列表自身，确保选中行（及首行分组头）始终完全落入可视区。
 * 优先走滚动内容坐标系（offsetTop / offsetHeight / clientHeight），零 getBoundingClientRect 强制回流且天然免疫入场缩放。
 */
export function scrollSlashActiveItemIntoView(listEl, activeIndex = 0) {
  if (!listEl) return false;
  if (activeIndex <= 0) {
    if (listEl.scrollTop !== 0) listEl.scrollTop = 0;
    return true;
  }
  const activeEl = listEl.querySelector?.('[data-active="true"]');
  if (!activeEl) return false;
  if (
    activeEl.offsetParent === listEl
    && Number.isFinite(activeEl.offsetTop)
    && Number.isFinite(activeEl.offsetHeight)
    && activeEl.offsetHeight > 0
    && Number.isFinite(listEl.clientHeight)
    && listEl.clientHeight > 0
  ) {
    const pad = 4;
    const itemTop = activeEl.offsetTop;
    const itemBottom = itemTop + activeEl.offsetHeight;
    if (itemTop < listEl.scrollTop + pad) {
      listEl.scrollTop = Math.max(0, itemTop - pad);
      return true;
    }
    if (itemBottom > listEl.scrollTop + listEl.clientHeight - pad) {
      listEl.scrollTop = itemBottom - listEl.clientHeight + pad;
      return true;
    }
    return false;
  }
  const listRect = listEl.getBoundingClientRect?.();
  const itemRect = activeEl.getBoundingClientRect?.();
  if (listRect && itemRect && listRect.height > 0 && itemRect.height > 0) {
    const scale = (Number.isFinite(listEl.clientHeight) && listEl.clientHeight > 0)
      ? (listRect.height / listEl.clientHeight)
      : 1;
    const pad = 4 * scale;
    if (itemRect.top < listRect.top + pad) {
      listEl.scrollTop -= (listRect.top + pad - itemRect.top) / scale;
      return true;
    }
    if (itemRect.bottom > listRect.bottom - pad) {
      listEl.scrollTop += (itemRect.bottom - (listRect.bottom - pad)) / scale;
      return true;
    }
    return false;
  }
  if (typeof activeEl.scrollIntoView === 'function') {
    activeEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    return true;
  }
  return false;
}

/**
 * 计算顶层 Portal `/` 斜杠菜单的视口固定定位（支持自动上下翻转防裁切与水平钳位）。
 */
export function computeSlashMenuPortalPosition(
  anchorRect,
  viewport = { width: 1280, height: 720 },
  { preferredPlacement = 'top', gap = 6, maxWidth = Infinity, minWidth = 240, viewportPadding = 12, flipThreshold = 240 } = {},
) {
  if (!anchorRect || !Number.isFinite(anchorRect.left) || !Number.isFinite(anchorRect.top)) return null;
  const vpW = Number.isFinite(viewport?.width) && viewport.width > 0 ? viewport.width : 1280;
  const vpH = Number.isFinite(viewport?.height) && viewport.height > 0 ? viewport.height : 720;
  const resolvedMax = Number.isFinite(maxWidth) && maxWidth > 0 ? maxWidth : Infinity;
  const anchorWidth = Number.isFinite(anchorRect.width) && anchorRect.width > 0 ? anchorRect.width : minWidth;
  const anchorBottom = Number.isFinite(anchorRect.bottom) ? anchorRect.bottom : anchorRect.top + (anchorRect.height || 0);
  const width = Math.round(Math.min(resolvedMax, Math.max(minWidth, anchorWidth), Math.max(160, vpW - viewportPadding * 2)));
  const spaceAbove = anchorRect.top - viewportPadding;
  const spaceBelow = vpH - anchorBottom - viewportPadding;
  let placement = preferredPlacement === 'bottom' ? 'bottom' : 'top';
  if (placement === 'top' && spaceAbove < flipThreshold && spaceBelow > spaceAbove) {
    placement = 'bottom';
  } else if (placement === 'bottom' && spaceBelow < flipThreshold && spaceAbove > spaceBelow) {
    placement = 'top';
  }
  const maxLeft = Math.max(viewportPadding, vpW - width - viewportPadding);
  const left = Math.round(Math.max(viewportPadding, Math.min(anchorRect.left, maxLeft)));
  const style = placement === 'bottom'
    ? { left: `${left}px`, top: `${Math.round(anchorBottom + gap)}px`, bottom: 'auto', width: `${width}px` }
    : { left: `${left}px`, top: 'auto', bottom: `${Math.round(Math.max(viewportPadding, vpH - anchorRect.top + gap))}px`, width: `${width}px` };
  return { placement, left, width, style };
}

function isItemSelected(selectedIds, item) {
  if (!selectedIds || !item) return false;
  const scopedKey = `${item.kind}:${item.id}`;
  if (selectedIds instanceof Set) {
    return selectedIds.has(item.id) || selectedIds.has(scopedKey);
  }
  if (Array.isArray(selectedIds)) {
    return selectedIds.includes(item.id) || selectedIds.includes(scopedKey);
  }
  return false;
}

const SlashCommandItemRow = memo(function SlashCommandItemRow({
  item,
  flatIndex,
  isActive,
  isSelected,
  onHover,
  onSelect,
}) {
  const isMcp = item.kind === SLASH_ITEM_KINDS.MCP;
  const iconName = isSelected ? 'Check' : (isMcp ? 'Package' : 'Zap');
  return (
    <button
      type="button"
      role="option"
      className="slash-command-item"
      aria-selected={isActive}
      data-active={isActive || undefined}
      data-selected={isSelected || undefined}
      data-slash-kind={item.kind}
      data-slash-item-id={item.id}
      onMouseDown={event => event.preventDefault()}
      onMouseMove={event => onHover(flatIndex, event.clientX, event.clientY)}
      onClick={() => onSelect(item)}
    >
      <span className="slash-command-item-icon" aria-hidden="true">
        <Glyph name={iconName} size={13} />
      </span>
      <span className="slash-command-item-meta">
        <span className="slash-command-item-title-row">
          <span className="slash-command-item-name">{item.name || item.id}</span>
        </span>
        {item.description && (
          <span className="slash-command-item-desc">{item.description}</span>
        )}
      </span>
    </button>
  );
});

/**
 * 共享 `/` 斜杠触发状态与列表检索 Hook（`CompanionCapsule` 与 `CompanionSessionCard` 复用）：
 * - 无 `/` 字符时跳过光标状态同步与触发解析，常规打字零额外重绘；
 * - 键盘上下移动完全收口在 `SlashCommandMenu` 内部，父级胶囊与完整会话卡零重渲染。
 */
export function useSlashCommandTrigger({
  text = '',
  skills = EMPTY,
  mcps = EMPTY,
  slashCandidates = null,
  inputRef = null,
  onChangeText = null,
  onSelectSlashItem = null,
  onOpenChange = null,
  enabled = true,
} = {}) {
  const [caret, setCaret] = useState(() => (typeof text === 'string' ? text.length : 0));
  const [dismissedSig, setDismissedSig] = useState('');
  const menuRef = useRef(null);
  const hasSlashChar = Boolean(enabled && typeof text === 'string' && text.includes('/'));

  if (!hasSlashChar && dismissedSig !== '') {
    setDismissedSig('');
  }

  const slashTrigger = useMemo(
    () => (hasSlashChar ? parseSlashTrigger(text, caret) : null),
    [hasSlashChar, text, caret],
  );
  const slashSig = slashTrigger ? `${slashTrigger.start}:${slashTrigger.query}` : '';
  const slashOpen = Boolean(slashTrigger && slashSig !== dismissedSig);

  const preparedCandidates = useMemo(
    () => (slashCandidates || (hasSlashChar ? prepareSlashCandidates({ skills, mcps }) : null)),
    [slashCandidates, hasSlashChar, skills, mcps],
  );
  const slashItems = useMemo(
    () => (slashOpen ? filterSlashItems({ skills, mcps, candidates: preparedCandidates, query: slashTrigger.query }) : EMPTY),
    [slashOpen, skills, mcps, preparedCandidates, slashTrigger?.query],
  );

  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const prevOpenRef = useRef(false);

  useIsomorphicLayoutEffect(() => {
    if (prevOpenRef.current !== slashOpen) {
      prevOpenRef.current = slashOpen;
      onOpenChangeRef.current?.(slashOpen);
    }
  }, [slashOpen]);

  useIsomorphicLayoutEffect(() => () => {
    if (prevOpenRef.current) {
      prevOpenRef.current = false;
      onOpenChangeRef.current?.(false);
    }
  }, []);

  const handleInputChange = useCallback((nextValue, nextCaret) => {
    if (typeof nextValue === 'string' && nextValue.includes('/')) {
      const resolvedCaret = Number.isFinite(nextCaret) ? nextCaret : nextValue.length;
      setCaret(prev => (prev === resolvedCaret ? prev : resolvedCaret));
    }
    setDismissedSig(prev => (prev === '' ? prev : ''));
  }, []);

  const handleInputSelect = useCallback(event => {
    if (!hasSlashChar) return;
    const nextCaret = event?.currentTarget?.selectionStart;
    if (Number.isFinite(nextCaret)) {
      setCaret(prev => (prev === nextCaret ? prev : nextCaret));
    }
  }, [hasSlashChar]);

  const closeSlashMenu = useCallback(() => {
    if (slashSig) setDismissedSig(slashSig);
  }, [slashSig]);

  const handleChooseSlashItem = useCallback(item => {
    if (!item) return;
    onSelectSlashItem?.(item);
    if (!slashTrigger) return;
    const { nextText, nextCaret } = applySlashSelection(text, slashTrigger, item);
    onChangeText?.(nextText);
    setCaret(nextCaret);
    setDismissedSig('');
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        const el = inputRef?.current;
        if (el) {
          el.focus?.({ preventScroll: true });
          el.setSelectionRange?.(nextCaret, nextCaret);
        }
      });
    }
  }, [onSelectSlashItem, slashTrigger, text, onChangeText, inputRef]);

  const handleKeyDown = useCallback(event => {
    if (!slashOpen) return false;
    const handled = menuRef.current
      ? menuRef.current.handleKeyDown(event)
      : handleSlashKeyDown(event, {
          items: slashItems,
          activeIndex: 0,
          onSelect: handleChooseSlashItem,
          onClose: closeSlashMenu,
        });
    if (handled) {
      event.stopPropagation?.();
      return true;
    }
    return false;
  }, [slashOpen, slashItems, handleChooseSlashItem, closeSlashMenu]);

  return {
    menuRef,
    slashOpen,
    slashSig,
    slashItems,
    query: slashTrigger?.query ?? '',
    handleInputChange,
    handleInputSelect,
    handleKeyDown,
    handleChooseSlashItem,
    closeSlashMenu,
  };
}

/**
 * `/` 斜杠命令浮层菜单，支持按 Skill / MCP 分组展示、选中态高亮与自托管高频键盘导航：
 * - 当未显式传入受控 `activeIndex` 时，内部自治维护 `activeIndex` 并通过 `ref` 暴露 `handleKeyDown`，
 *   连续长按 `ArrowUp` / `ArrowDown` 或鼠标悬停仅重绘受影响的两个菜单项，绝不触发父级胶囊/会话卡重渲染；
 * - 当传入 `anchorRef` 且运行于浏览器环境时，通过 `createPortal(..., document.body)` 脱离父层毛玻璃嵌套。
 */
/**
 * 统一绑定 `/` 斜杠命令菜单的关闭监听（对齐 `AgentPickerPopover`）：
 * - 菜单外部 `pointerdown` / `contextmenu`（含点击回到输入框本体）立即关闭，且绝不 `preventDefault` 吞掉聚焦；
 * - `focusin` 移出菜单与输入框、`window blur`（点击画板 iframe）、非菜单区 `wheel` 缩放/平移、`Escape` 均立即关闭。
 */
export function bindSlashMenuDismissListeners({
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null,
  menuRef = null,
  inputRef = null,
  onClose = null,
} = {}) {
  if (!doc || !win || typeof onClose !== 'function') return () => {};
  const inMenu = target => Boolean(target && menuRef?.current?.contains?.(target));
  const inInput = target => Boolean(target && inputRef?.current?.contains?.(target));
  const onOutsidePointer = event => {
    if (inMenu(event?.target)) return;
    onClose('outside');
  };
  const onFocusIn = event => {
    if (inMenu(event?.target) || inInput(event?.target)) return;
    onClose('outside');
  };
  const onWindowBlur = () => onClose('outside');
  const onWheel = event => {
    if (inMenu(event?.target)) return;
    onClose('outside');
  };
  const onKeyDown = event => {
    if (event?.key === 'Escape') {
      event.preventDefault?.();
      event.stopPropagation?.();
      onClose('escape');
    }
  };
  doc.addEventListener('pointerdown', onOutsidePointer, true);
  doc.addEventListener('contextmenu', onOutsidePointer, true);
  doc.addEventListener('focusin', onFocusIn, true);
  doc.addEventListener('keydown', onKeyDown, true);
  win.addEventListener('blur', onWindowBlur);
  win.addEventListener('wheel', onWheel, true);
  return () => {
    doc.removeEventListener('pointerdown', onOutsidePointer, true);
    doc.removeEventListener('contextmenu', onOutsidePointer, true);
    doc.removeEventListener('focusin', onFocusIn, true);
    doc.removeEventListener('keydown', onKeyDown, true);
    win.removeEventListener('blur', onWindowBlur);
    win.removeEventListener('wheel', onWheel, true);
  };
}

export const SlashCommandMenu = forwardRef(function SlashCommandMenu({
  items = EMPTY,
  activeIndex: controlledActiveIndex,
  selectedIds = EMPTY,
  onSelect = null,
  onHoverIndex = null,
  onClose = null,
  placement = 'top',
  query = '',
  resetKey = '',
  emptyLabel = '未找到匹配的 Skill 或 MCP',
  className = '',
  anchorRef = null,
  inputRef = null,
  portal = true,
}, ref) {
  const reduced = Boolean(useReducedMotion());
  const menuRootRef = useRef(null);
  const listRef = useRef(null);
  const lastPointerPosRef = useRef({ x: null, y: null });
  const keyboardNavRef = useRef(false);

  const isControlled = controlledActiveIndex !== undefined;
  const [internalActiveIndex, setInternalActiveIndex] = useState(0);
  const effectiveResetKey = resetKey || query;
  const prevResetKeyRef = useRef(effectiveResetKey);
  if (prevResetKeyRef.current !== effectiveResetKey) {
    prevResetKeyRef.current = effectiveResetKey;
    if (!isControlled && internalActiveIndex !== 0) {
      setInternalActiveIndex(0);
    }
  }

  const usePortal = Boolean(portal && anchorRef && typeof document !== 'undefined' && document.body);
  const highlightY = useMotionValue(0);
  const highlightH = useMotionValue(0);
  const highlightOpacity = useMotionValue(0);
  const highlightPositionedRef = useRef(false);
  const readAnchorPosition = useCallback(() => {
    if (!usePortal) return null;
    const el = anchorRef?.current;
    if (!el || typeof el.getBoundingClientRect !== 'function') return null;
    const rect = el.getBoundingClientRect();
    if (!rect || (rect.width <= 0 && rect.height <= 0)) return null;
    return computeSlashMenuPortalPosition(
      rect,
      { width: window.innerWidth, height: window.innerHeight },
      { preferredPlacement: placement },
    );
  }, [usePortal, anchorRef, placement]);
  const [portalPos, setPortalPos] = useState(() => readAnchorPosition());
  const skipInitialMeasureRef = useRef(portalPos !== null);

  const measureAnchor = useCallback(() => {
    const next = readAnchorPosition();
    if (!next) return;
    setPortalPos(prev => (
      prev
      && prev.placement === next.placement
      && prev.left === next.left
      && prev.width === next.width
      && prev.style.top === next.style.top
      && prev.style.bottom === next.style.bottom
        ? prev
        : next
    ));
  }, [readAnchorPosition]);

  useIsomorphicLayoutEffect(() => {
    if (!usePortal) {
      skipInitialMeasureRef.current = false;
      setPortalPos(null);
      return undefined;
    }
    if (skipInitialMeasureRef.current) {
      skipInitialMeasureRef.current = false;
    } else {
      measureAnchor();
    }
    const onSync = event => {
      if (event?.type === 'scroll' && listRef.current && (event.target === listRef.current || listRef.current.contains(event.target))) {
        return;
      }
      measureAnchor();
    };
    window.addEventListener('resize', onSync, { passive: true });
    window.addEventListener('scroll', onSync, { capture: true, passive: true });
    const el = anchorRef?.current;
    const ro = (typeof ResizeObserver === 'function' && el) ? new ResizeObserver(onSync) : null;
    if (ro && el) ro.observe(el);
    return () => {
      window.removeEventListener('resize', onSync);
      window.removeEventListener('scroll', onSync, { capture: true });
      ro?.disconnect();
    };
  }, [usePortal, anchorRef, measureAnchor]);

  const normalizedPlacement = portalPos?.placement ?? (placement === 'bottom' ? 'bottom' : 'top');
  const rawActiveIndex = isControlled ? controlledActiveIndex : internalActiveIndex;
  const safeActiveIndex = clampActiveIndex(rawActiveIndex, items.length);

  const liveRef = useRef({ items, safeActiveIndex, isControlled, onSelect, onHoverIndex, onClose });
  liveRef.current = { items, safeActiveIndex, isControlled, onSelect, onHoverIndex, onClose };

  const handleKeyboardMove = useCallback(nextIndex => {
    keyboardNavRef.current = true;
    if (!liveRef.current.isControlled) {
      setInternalActiveIndex(nextIndex);
    }
  }, []);

  useImperativeHandle(ref, () => ({
    handleKeyDown(event) {
      const cur = liveRef.current;
      return handleSlashKeyDown(event, {
        items: cur.items,
        activeIndex: cur.safeActiveIndex,
        onMove: handleKeyboardMove,
        onSelect: cur.onSelect,
        onClose: cur.onClose,
      });
    },
  }), [handleKeyboardMove]);

  const handleHoverItem = useCallback((flatIndex, clientX, clientY) => {
    const prev = lastPointerPosRef.current;
    if (prev.x === clientX && prev.y === clientY) return;
    const hadPrevPos = prev.x !== null && prev.y !== null;
    lastPointerPosRef.current = { x: clientX, y: clientY };
    // 键盘连续滚动时浏览器会在静止光标下合成首次 mousemove，仅在物理指针真实位移后才交回悬停控制权
    if (keyboardNavRef.current && !hadPrevPos) return;
    keyboardNavRef.current = false;
    const cur = liveRef.current;
    if (!cur.isControlled) {
      setInternalActiveIndex(prevIdx => (prevIdx === flatIndex ? prevIdx : flatIndex));
    }
    if (cur.safeActiveIndex !== flatIndex) {
      cur.onHoverIndex?.(flatIndex);
    }
  }, []);

  const handleSelectItem = useCallback(item => {
    liveRef.current.onSelect?.(item);
  }, []);

  useIsomorphicLayoutEffect(() => {
    const listEl = listRef.current;
    scrollSlashActiveItemIntoView(listEl, safeActiveIndex);
    const activeEl = listEl?.querySelector?.('[data-active="true"]');
    if (!listEl || !activeEl || activeEl.offsetParent !== listEl || !(activeEl.offsetHeight > 0)) {
      highlightOpacity.jump(0);
      highlightPositionedRef.current = false;
      return undefined;
    }
    listEl.dataset.hasPill = 'true';
    const nextTop = activeEl.offsetTop;
    const nextHeight = activeEl.offsetHeight;
    if (!highlightPositionedRef.current || reduced) {
      highlightPositionedRef.current = true;
      highlightY.jump(nextTop);
      highlightH.jump(nextHeight);
      highlightOpacity.jump(1);
      return undefined;
    }
    highlightH.jump(nextHeight);
    highlightOpacity.jump(1);
    const anim = animateMotionValue(highlightY, nextTop, SLASH_HIGHLIGHT_SPRING);
    return () => anim?.stop?.();
  }, [safeActiveIndex, items, reduced, highlightY, highlightH, highlightOpacity]);

  const groups = useMemo(() => {
    const sections = [];
    const byKind = new Map();
    items.forEach((item, flatIndex) => {
      const kind = item?.kind === SLASH_ITEM_KINDS.MCP ? SLASH_ITEM_KINDS.MCP : SLASH_ITEM_KINDS.SKILL;
      let section = byKind.get(kind);
      if (!section) {
        section = {
          kind,
          label: kind === SLASH_ITEM_KINDS.MCP ? 'MCP' : 'Skill',
          entries: [],
        };
        byKind.set(kind, section);
        sections.push(section);
      }
      section.entries.push({ item, flatIndex });
    });
    return sections;
  }, [items]);

  const preset = normalizedPlacement === 'top' ? MOTION_PRESETS.menuAbove : MOTION_PRESETS.menuBelow;
  // 毛玻璃首帧 opacity: 1 直出，避免 Chromium 在 opacity 过渡期间挂起 backdrop-filter
  const initialState = reduced ? { opacity: 1, ...preset.to } : { opacity: 1, ...preset.from };
  const animateState = { opacity: 1, ...preset.to };
  const exitState = reduced
    ? { opacity: 0, ...preset.to, transition: { duration: MOTION_DURATION.reduced } }
    : { opacity: 0, ...preset.from, transition: { duration: 0.08, ease: MOTION_EASE.in } };
  const transition = reduced
    ? { duration: MOTION_DURATION.reduced, ease: MOTION_EASE.out }
    : { duration: MOTION_DURATION.fast, ease: MOTION_EASE.out };

  useEffect(() => {
    if (!onClose) return undefined;
    return bindSlashMenuDismissListeners({
      menuRef: menuRootRef,
      inputRef,
      onClose: () => liveRef.current.onClose?.(),
    });
  }, [onClose, inputRef]);

  const menuNode = (
    <motion.div
      ref={menuRootRef}
      className={['slash-command-menu', 'ui-glass', usePortal ? 'slash-command-menu--portal' : '', className].filter(Boolean).join(' ')}
      data-testid="slash-command-menu"
      data-placement={normalizedPlacement}
      data-portal={usePortal ? 'true' : undefined}
      role="listbox"
      aria-label="斜杠命令：选择 Skill 或 MCP"
      style={usePortal ? (portalPos?.style ?? { left: '-9999px', top: '-9999px' }) : undefined}
      initial={initialState}
      animate={animateState}
      exit={exitState}
      transition={transition}
      onPointerDown={event => event.stopPropagation()}
      onKeyDown={event => handleSlashKeyDown(event, {
        items,
        activeIndex: safeActiveIndex,
        onMove: handleKeyboardMove,
        onSelect,
        onClose,
      })}
    >
      <div ref={listRef} className="slash-command-list">
        {items.length > 0 && (
          <motion.div
            className="slash-command-active-pill"
            data-testid="slash-command-active-pill"
            aria-hidden="true"
            style={{ y: highlightY, height: highlightH, opacity: highlightOpacity }}
          />
        )}
        {items.length > 0 ? groups.map(section => (
          <div key={section.kind} className="slash-command-group" role="group" aria-label={section.label}>
            <div className="slash-command-group-label">{section.label}</div>
            {section.entries.map(({ item, flatIndex }) => (
              <SlashCommandItemRow
                key={`${item.kind}:${item.id}`}
                item={item}
                flatIndex={flatIndex}
                isActive={flatIndex === safeActiveIndex}
                isSelected={isItemSelected(selectedIds, item)}
                onHover={handleHoverItem}
                onSelect={handleSelectItem}
              />
            ))}
          </div>
        )) : (
          <div className="slash-command-empty" data-testid="slash-command-empty">
            {query ? `${emptyLabel}（/${query}）` : emptyLabel}
          </div>
        )}
      </div>
      <div className="slash-command-footer" aria-hidden="true">
        <span>↑↓ 切换</span>
        <span>Enter 选择</span>
        <span>Esc 关闭</span>
      </div>
    </motion.div>
  );

  if (usePortal) {
    return createPortal(menuNode, document.body);
  }
  return menuNode;
});
