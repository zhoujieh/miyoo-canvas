// @ts-check
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  SideNavItem as RawSideNavItem,
  Tooltip as RawTooltip,
  canvasTheme,
} from '../ui/workspace-controls';
import { Glyph as RawGlyph } from '../ui/icons';
import { OverlayPortal as RawOverlayPortal, PanelShell as RawPanelShell } from '../ui/workspace-ui';
import { Presence as RawPresence } from '../ui/motion';
import { useEscapeDismiss } from '../ui/use-overlay-dismiss';
import { projectUrl } from '../canvas/project-path.mjs';
import { formatProjectDisplayTitle, resolveProjectTitleParts } from './project-list-model.mjs';

const SideNavItem = /** @type {import('react').ComponentType<any>} */ (RawSideNavItem);
const Tooltip = /** @type {import('react').ComponentType<any>} */ (RawTooltip);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);
const OverlayPortal = /** @type {import('react').ComponentType<any>} */ (RawOverlayPortal);
const PanelShell = /** @type {import('react').ComponentType<any>} */ (RawPanelShell);
const Presence = /** @type {import('react').ComponentType<any>} */ (RawPresence);

/**
 * 计算窄条场景浮层位置。
 * @param {HTMLElement | null} triggerEl
 */
function measureRailFlyoutPos(triggerEl) {
  if (!triggerEl || typeof triggerEl.getBoundingClientRect !== 'function') return null;
  const rect = triggerEl.getBoundingClientRect();
  const shellRect = triggerEl.closest?.('.workspace-left-shell')?.getBoundingClientRect?.();
  return {
    x: Math.round((shellRect ? shellRect.right : rect.right) + 8),
    y: Math.max(8, Math.round(rect.top - 4)),
  };
}

/** @param {any} props */
function renderRailSceneFlyout({ flyoutOpen, flyoutRef, flyoutPos, clearCloseTimer, scheduleClose, handleBlur, setFlyoutOpen, children }) {
  return (
    <Presence
      show={flyoutOpen}
      as="div"
      motion="menu-end"
      ref={flyoutRef}
      id="workspace-rail-scenes-flyout"
      className="workspace-rail-scenes-flyout"
      data-testid="rail-scenes-flyout"
      role="region"
      aria-label="场景菜单"
      style={/** @type {import('react').CSSProperties} */ ({ '--rail-flyout-x': `${flyoutPos.x}px`, '--rail-flyout-y': `${flyoutPos.y}px` })}
      onPointerEnter={clearCloseTimer}
      onPointerLeave={(/** @type {any} */ event) => {
        if (event.pointerType === 'mouse') scheduleClose();
      }}
      onBlur={handleBlur}
      onClick={(/** @type {any} */ event) => {
        if (/** @type {Element | null} */ (event.target)?.closest?.('.bm-item')) {
          clearCloseTimer();
          setFlyoutOpen(false);
        }
      }}
    >
      <PanelShell className="workspace-rail-scenes-surface">
        {children}
      </PanelShell>
    </Presence>
  );
}

/**
 * 48px 窄条收起态的「场景」图标触发器与悬停悬浮场景菜单
 * @param {{ activeSceneTitle?: string, isActive?: boolean, children: any }} props
 */
export function CollapsedSceneRail({ activeSceneTitle = '场景', isActive = true, children }) {
  const [flyoutOpen, setFlyoutOpen] = useState(false);
  const [flyoutPos, setFlyoutPos] = useState({ x: 56, y: 84 });
  /** @type {import('react').MutableRefObject<HTMLDivElement | null>} */
  const regionRef = useRef(null);
  /** @type {import('react').MutableRefObject<HTMLElement | null>} */
  const triggerRef = useRef(null);
  /** @type {import('react').MutableRefObject<HTMLDivElement | null>} */
  const flyoutRef = useRef(null);
  /** @type {import('react').MutableRefObject<ReturnType<typeof setTimeout> | null>} */
  const closeTimerRef = useRef(null);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current != null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const syncFlyoutPos = useCallback(() => {
    const pos = measureRailFlyoutPos(triggerRef.current);
    if (pos) setFlyoutPos(prev => (prev.x === pos.x && prev.y === pos.y ? prev : pos));
  }, []);

  const openFlyout = useCallback(() => {
    clearCloseTimer();
    syncFlyoutPos();
    setFlyoutOpen(true);
  }, [clearCloseTimer, syncFlyoutPos]);

  const scheduleClose = useCallback(() => {
    clearCloseTimer();
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setFlyoutOpen(false);
    }, 150);
  }, [clearCloseTimer]);

  useEffect(() => () => clearCloseTimer(), [clearCloseTimer]);

  useEffect(() => {
    if (!flyoutOpen || typeof window === 'undefined') return undefined;
    const onResize = () => syncFlyoutPos();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [flyoutOpen, syncFlyoutPos]);

  useEscapeDismiss(/** @type {any} */ ({
    active: flyoutOpen,
    capture: true,
    shouldIgnore: (/** @type {KeyboardEvent} */ event) => Boolean(event.defaultPrevented || document.querySelector('dialog[open], [popover]:popover-open')),
    onEscape: (/** @type {KeyboardEvent} */ event) => {
      event.preventDefault();
      clearCloseTimer();
      setFlyoutOpen(false);
      triggerRef.current?.focus?.();
    },
  }));

  const handleBlur = useCallback((/** @type {any} */ event) => {
    const next = event.relatedTarget;
    if (regionRef.current?.contains?.(next) || flyoutRef.current?.contains?.(next)) return;
    clearCloseTimer();
    setFlyoutOpen(false);
  }, [clearCloseTimer]);

  const isSelected = Boolean(isActive || flyoutOpen);
  const triggerButton = (
    <SideNavItem
      ref={triggerRef}
      className="workspace-rail-scene-trigger workspace-rail-scene-trigger--rail"
      data-testid="rail-scenes-trigger"
      data-active={isSelected ? 'true' : undefined}
      isSelected={isSelected}
      aria-expanded={flyoutOpen}
      aria-controls="workspace-rail-scenes-flyout"
      icon={<Glyph name="Layers" size={16} />}
      label="场景列表"
      onPointerEnter={(/** @type {any} */ event) => {
        if (event.pointerType === 'mouse' && event.buttons === 0) openFlyout();
      }}
      onFocus={openFlyout}
      onClick={() => {
        clearCloseTimer();
        if (flyoutOpen) setFlyoutOpen(false);
        else { syncFlyoutPos(); setFlyoutOpen(true); }
      }}
    />
  );

  return (
    <div
      ref={regionRef}
      className="workspace-rail-scene-region"
      onPointerLeave={event => {
        if (event.pointerType === 'mouse') scheduleClose();
      }}
      onBlur={handleBlur}
    >
      {flyoutOpen ? triggerButton : (
        <Tooltip content={`场景 · ${activeSceneTitle}`} placement="after" alignment="center" hasHoverIndication={false}>
          {triggerButton}
        </Tooltip>
      )}
      <OverlayPortal theme={canvasTheme} disabled={typeof document === 'undefined'}>
        {renderRailSceneFlyout({
          flyoutOpen, flyoutRef, flyoutPos, clearCloseTimer, scheduleClose, handleBlur, setFlyoutOpen, children,
        })}
      </OverlayPortal>
    </div>
  );
}

/**
 * 项目图标渲染：支持 url / asset / emoji，加载失败或无图标时自动回退干净的圆角首字徽标。
 * @param {{ title?: string, projectIcon?: any }} [props]
 */
export function ProjectIconBadge({ title = '', projectIcon = null } = {}) {
  const [failedSrc, setFailedSrc] = useState(/** @type {string | null} */ (null));
  const rawSrc = (projectIcon?.kind === 'url' || projectIcon?.kind === 'asset')
    ? (typeof projectIcon.url === 'string' && projectIcon.url.trim()
      ? projectIcon.url.trim()
      : (projectIcon.kind === 'asset' ? projectUrl('/api/project-icon') : null))
    : null;
  const showImage = Boolean(rawSrc && failedSrc !== rawSrc);

  if (showImage) {
    return (
      <img
        className="workspace-left-project-icon"
        data-testid="left-nav-project-icon"
        src={rawSrc}
        alt=""
        aria-hidden="true"
        referrerPolicy="no-referrer"
        decoding="async"
        onError={() => setFailedSrc(rawSrc)}
      />
    );
  }
  if (projectIcon?.kind === 'emoji' && typeof projectIcon.value === 'string' && projectIcon.value.trim()) {
    return (
      <span
        className="workspace-left-project-badge"
        data-kind="emoji"
        data-testid="left-nav-project-icon"
        aria-hidden="true"
      >
        {projectIcon.value.trim()}
      </span>
    );
  }
  const initial = typeof title === 'string' && title.trim() ? title.trim().slice(0, 1) : '?';
  return (
    <span
      className="workspace-left-project-badge"
      data-kind="initial"
      data-testid="left-nav-project-badge"
      aria-hidden="true"
    >
      {initial}
    </span>
  );
}

/**
 * 左侧栏左上角项目入口（整块图标+文字热区）：本地可点打开我的项目看板抽屉，公网评审保持静态不可点。
 * @param {{ title?: string, iteration?: string, projectIcon?: any, collapsed?: boolean, isPublicReview?: boolean, projectBoardOpen?: boolean, onOpenProjectBoard?: (() => void) | null }} props
 */
export function ProjectHeaderTrigger({
  title = '',
  iteration = '',
  projectIcon = null,
  collapsed = false,
  isPublicReview = false,
  projectBoardOpen = false,
  onOpenProjectBoard = null,
}) {
  const parts = resolveProjectTitleParts(title, iteration);
  const displayTitle = formatProjectDisplayTitle(title, iteration) || parts.name;
  const inner = (
    <>
      <div className="workspace-left-project-slot">
        <span className="workspace-left-project-anchor">
          <ProjectIconBadge title={parts.name || title} projectIcon={projectIcon} />
        </span>
      </div>
      <span className="workspace-left-header-titles" aria-hidden={collapsed || undefined}>
        <span className="workspace-left-header-title" title={displayTitle}>
          {parts.name}
        </span>
        {parts.iteration && (
          <span className="workspace-left-header-iteration" title={parts.iteration}>
            {parts.iteration}
          </span>
        )}
      </span>
    </>
  );
  if (isPublicReview) {
    return (
      <div
        className="workspace-left-project-trigger"
        data-collapsed={collapsed ? 'true' : undefined}
        title={displayTitle}
        aria-label={displayTitle}
      >
        {inner}
      </div>
    );
  }
  return (
    <Tooltip content="我的项目看板" placement={collapsed ? 'after' : 'below'} alignment="start" hasHoverIndication={false}>
      <button
        type="button"
        className="workspace-left-project-trigger"
        data-collapsed={collapsed ? 'true' : undefined}
        data-testid="left-nav-project-home-link"
        aria-label="打开我的项目看板"
        aria-haspopup="dialog"
        aria-expanded={projectBoardOpen}
        onClick={onOpenProjectBoard ?? undefined}
      >
        {inner}
      </button>
    </Tooltip>
  );
}
