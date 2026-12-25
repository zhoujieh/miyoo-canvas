import React, { useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { MiYooProvider, canvasTheme } from '../ui/controls';
import { Glyph } from '../ui/icons';
import { motion, MOTION_DURATION, MOTION_EASE, MOTION_PRESETS, useReducedMotion } from '../ui/motion';
import { themeStore } from '../workspace/theme.mjs';
import { clampActiveIndex, handleSlashKeyDown, SLASH_ITEM_KINDS } from './slash-command-model.mjs';
import '../ui/slash-command-menu.css';

const EMPTY = Object.freeze([]);
const NOOP_SUBSCRIBE = () => () => {};
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export { handleSlashKeyDown };

/**
 * 计算顶层 Portal `/` 斜杠菜单的视口固定定位（支持自动上下翻转防裁切与水平钳位）。
 */
export function computeSlashMenuPortalPosition(
  anchorRect,
  viewport = { width: 1280, height: 720 },
  { preferredPlacement = 'top', gap = 6, maxWidth = 320, minWidth = 240, viewportPadding = 12, flipThreshold = 240 } = {},
) {
  if (!anchorRect || !Number.isFinite(anchorRect.left) || !Number.isFinite(anchorRect.top)) return null;
  const vpW = Number.isFinite(viewport?.width) && viewport.width > 0 ? viewport.width : 1280;
  const vpH = Number.isFinite(viewport?.height) && viewport.height > 0 ? viewport.height : 720;
  const anchorWidth = Number.isFinite(anchorRect.width) && anchorRect.width > 0 ? anchorRect.width : maxWidth;
  const anchorBottom = Number.isFinite(anchorRect.bottom) ? anchorRect.bottom : anchorRect.top + (anchorRect.height || 0);
  const width = Math.round(Math.min(maxWidth, Math.max(minWidth, anchorWidth), Math.max(160, vpW - viewportPadding * 2)));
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

/**
 * 受控 `/` 斜杠命令浮层菜单，支持按 Skill / MCP 分组展示、选中态高亮与键盘导航。
 * 当传入 `anchorRef` 且运行于浏览器环境时，自动通过 `createPortal(..., document.body)` 脱离父层毛玻璃嵌套，
 * 确保浅/深双主题下 `backdrop-filter` 真实生效并随视口滚动/缩放同步位置。
 */
export function SlashCommandMenu({
  items = EMPTY,
  activeIndex = 0,
  selectedIds = EMPTY,
  onSelect = null,
  onHoverIndex = null,
  onClose = null,
  placement = 'top',
  query = '',
  emptyLabel = '未找到匹配的 Skill 或 MCP',
  className = '',
  anchorRef = null,
  portal = true,
}) {
  const reduced = Boolean(useReducedMotion());
  const themeSnapshot = useSyncExternalStore(
    themeStore ? themeStore.subscribe : NOOP_SUBSCRIBE,
    themeStore ? themeStore.getSnapshot : () => ({ mode: 'light' }),
    () => ({ mode: 'light' }),
  );
  const themeMode = themeSnapshot?.mode === 'dark' ? 'dark' : 'light';
  const usePortal = Boolean(portal && anchorRef && typeof document !== 'undefined' && document.body);
  const [portalPos, setPortalPos] = useState(null);

  const measureAnchor = useCallback(() => {
    if (!usePortal) return;
    const el = anchorRef?.current;
    if (!el || typeof el.getBoundingClientRect !== 'function') return;
    const rect = el.getBoundingClientRect();
    if (!rect || (rect.width <= 0 && rect.height <= 0)) return;
    const next = computeSlashMenuPortalPosition(
      rect,
      { width: window.innerWidth, height: window.innerHeight },
      { preferredPlacement: placement },
    );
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
  }, [usePortal, anchorRef, placement]);

  useIsomorphicLayoutEffect(() => {
    if (!usePortal) {
      setPortalPos(null);
      return undefined;
    }
    measureAnchor();
    const onSync = () => measureAnchor();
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
  const safeActiveIndex = clampActiveIndex(activeIndex, items.length);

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
  const exitState = reduced ? { opacity: 0, ...preset.to } : { opacity: 0, ...preset.from };
  const transition = reduced
    ? { duration: MOTION_DURATION.reduced, ease: MOTION_EASE.out }
    : { duration: MOTION_DURATION.fast, ease: MOTION_EASE.out };

  const menuNode = (
    <motion.div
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
        onSelect,
        onClose,
      })}
    >
      <div className="slash-command-list">
        {items.length > 0 ? groups.map(section => (
          <div key={section.kind} className="slash-command-group" role="group" aria-label={section.label}>
            <div className="slash-command-group-label">{section.label}</div>
            {section.entries.map(({ item, flatIndex }) => {
              const isActive = flatIndex === safeActiveIndex;
              const isSelected = isItemSelected(selectedIds, item);
              const isMcp = item.kind === SLASH_ITEM_KINDS.MCP;
              const iconName = isSelected ? 'Check' : (isMcp ? 'Package' : 'Zap');
              return (
                <button
                  key={`${item.kind}:${item.id}`}
                  type="button"
                  role="option"
                  className="slash-command-item"
                  aria-selected={isActive}
                  data-active={isActive || undefined}
                  data-selected={isSelected || undefined}
                  data-slash-kind={item.kind}
                  data-slash-item-id={item.id}
                  onMouseDown={event => event.preventDefault()}
                  onMouseEnter={() => onHoverIndex?.(flatIndex)}
                  onClick={() => onSelect?.(item)}
                >
                  <span className="slash-command-item-icon" aria-hidden="true">
                    <Glyph name={iconName} size={13} />
                  </span>
                  <span className="slash-command-item-meta">
                    <span className="slash-command-item-title-row">
                      <span className="slash-command-item-name">{item.name || item.id}</span>
                      <span className="slash-command-item-badge">{item.typeLabel || (isMcp ? 'MCP' : 'Skill')}</span>
                    </span>
                    {item.description && (
                      <span className="slash-command-item-desc">{item.description}</span>
                    )}
                  </span>
                </button>
              );
            })}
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
    return createPortal(
      <MiYooProvider theme={canvasTheme} mode={themeMode}>{menuNode}</MiYooProvider>,
      document.body,
    );
  }
  return menuNode;
}
