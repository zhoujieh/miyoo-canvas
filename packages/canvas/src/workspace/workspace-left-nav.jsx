// @ts-check
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Divider as RawDivider,
  DropdownMenu as RawDropdownMenu,
  IconButton as RawIconButton,
  SideNav as RawSideNav,
  SideNavCollapseButton as RawSideNavCollapseButton,
  SideNavItem as RawSideNavItem,
  SideNavSection as RawSideNavSection,
  Tooltip as RawTooltip,
  canvasTheme,
} from '../ui/controls';
import { Glyph as RawGlyph, MorphGlyph as RawMorphGlyph } from '../ui/icons';
import { OverlayPortal as RawOverlayPortal, PanelShell as RawPanelShell } from '../ui';
import { Presence as RawPresence } from '../ui/motion';
import { useEscapeDismiss } from '../ui/use-overlay-dismiss';
import { LeftTopSlot } from './workspace-slots';
import { ThemeToggle } from './theme-toggle';
import { projectUrl } from '../canvas/project-path.mjs';
import { formatProjectDisplayTitle, resolveProjectTitleParts } from './project-list-model.mjs';
import {
  LEFT_DEFAULT_WIDTH,
  LEFT_RAIL_WIDTH,
  normalizeLeftBaseWidth,
  resolveLeftBounds,
} from './workspace-layout-model.mjs';

const Divider = /** @type {import('react').ComponentType<any>} */ (RawDivider);
const DropdownMenu = /** @type {import('react').ComponentType<any>} */ (RawDropdownMenu);
const IconButton = /** @type {import('react').ComponentType<any>} */ (RawIconButton);
const SideNav = /** @type {import('react').ComponentType<any>} */ (RawSideNav);
const SideNavCollapseButton = /** @type {import('react').ComponentType<any>} */ (RawSideNavCollapseButton);
const SideNavItem = /** @type {import('react').ComponentType<any>} */ (RawSideNavItem);
const SideNavSection = /** @type {import('react').ComponentType<any>} */ (RawSideNavSection);
const Tooltip = /** @type {import('react').ComponentType<any>} */ (RawTooltip);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);
const MorphGlyph = /** @type {import('react').ComponentType<any>} */ (RawMorphGlyph);
const OverlayPortal = /** @type {import('react').ComponentType<any>} */ (RawOverlayPortal);
const PanelShell = /** @type {import('react').ComponentType<any>} */ (RawPanelShell);
const Presence = /** @type {import('react').ComponentType<any>} */ (RawPresence);

/**
 * 构建左栏「+ 新建」统一菜单条目：上段为场景/分组创建，下段为右栏扩展面板类型（无下段时不加分割线）。
 * @param {{
 *   onCreateScene?: (() => any) | null,
 *   onCreateCategory?: (() => any) | null,
 *   paneItems?: any[],
 *   onOpenPane?: ((kind: string) => void) | null,
 * }} [options]
 */
export function buildLeftNewMenuItems({
  onCreateScene = null,
  onCreateCategory = null,
  paneItems = [],
  onOpenPane = null,
} = {}) {
  const primary = [
    ...(onCreateScene ? [{ id: 'create-scene', label: '新建场景', icon: <Glyph name="Plus" />, onClick: onCreateScene }] : []),
    ...(onCreateCategory ? [{ id: 'create-category', label: '新建分组', icon: <Glyph name="Folder" />, onClick: onCreateCategory }] : []),
  ];
  const secondary = (Array.isArray(paneItems) ? paneItems : []).map(item => ({
    id: `open-pane:${item.kind ?? item.id}`,
    label: item.label,
    icon: item.icon ? <Glyph name={item.icon} /> : <Glyph name="Plus" />,
    onClick: () => {
      if (typeof item.onSelect === 'function') item.onSelect();
      else onOpenPane?.(item.paneKind ?? item.kind);
    },
  }));
  if (primary.length > 0 && secondary.length > 0) {
    return [...primary, { type: 'divider' }, ...secondary];
  }
  return [...primary, ...secondary];
}

/**
 * 48px 窄条收起态的「场景」图标触发器与悬停悬浮场景菜单
 * @param {{ activeSceneTitle?: string, children: any }} props
 */
function CollapsedSceneRail({ activeSceneTitle = '场景', children }) {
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
    const triggerEl = triggerRef.current;
    if (!triggerEl || typeof triggerEl.getBoundingClientRect !== 'function') return;
    const rect = triggerEl.getBoundingClientRect();
    const shellRect = triggerEl.closest?.('.workspace-left-shell')?.getBoundingClientRect?.();
    const x = Math.round((shellRect ? shellRect.right : rect.right) + 8);
    const y = Math.max(8, Math.round(rect.top - 4));
    setFlyoutPos(prev => (prev.x === x && prev.y === y ? prev : { x, y }));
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

  const flyoutNode = (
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

  const triggerButton = (
    <IconButton
      ref={triggerRef}
      size="sm"
      variant="ghost"
      className="workspace-rail-scene-trigger"
      data-testid="rail-scenes-trigger"
      label="场景列表"
      aria-expanded={flyoutOpen}
      aria-controls="workspace-rail-scenes-flyout"
      icon={<Glyph name="Layers" size={16} />}
      onPointerEnter={(/** @type {any} */ event) => {
        if (event.pointerType === 'mouse' && event.buttons === 0) openFlyout();
      }}
      onFocus={openFlyout}
      onClick={() => {
        clearCloseTimer();
        if (flyoutOpen) {
          setFlyoutOpen(false);
        } else {
          syncFlyoutPos();
          setFlyoutOpen(true);
        }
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
        {flyoutNode}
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
function ProjectHeaderTrigger({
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

/**
 * 上块左栏固定贴边导航
 * @param {any} props
 */
export function WorkspaceLeftNav({
  title,
  iteration = '',
  projectIcon = null,
  collapsed = false,
  width = LEFT_DEFAULT_WIDTH,
  fontScale = 1,
  baseWidth = null,
  onCollapsedChange,
  onWidthChange,
  onResetWidth = null,
  isPublicReview = false,
  projectBoardOpen = false,
  onOpenProjectBoard = null,
  onCreateScene = null,
  onCreateCategory = null,
  paneMenuItems = [],
  onOpenPane = null,
  leftTopSlotRegistry = null,
  serviceLogin = null,
  globalSettings = null,
  activeSceneTitle = '场景',
  children,
}) {
  const [resizing, setResizing] = useState(false);
  /** @type {import('react').MutableRefObject<{ startX: number, startWidth: number } | null>} */
  const dragRef = useRef(null);
  const effectiveBaseWidth = baseWidth ?? normalizeLeftBaseWidth(width, fontScale);
  const leftBounds = resolveLeftBounds(fontScale);
  const renderedWidth = collapsed ? leftBounds.railWidth : Math.round(effectiveBaseWidth * leftBounds.fontScale);
  const leftWidthCssVar = collapsed
    ? `calc(${LEFT_RAIL_WIDTH}px * var(--ui-font-scale, 1))`
    : `calc(${effectiveBaseWidth}px * var(--ui-font-scale, 1))`;

  useEffect(() => {
    if (!resizing) return undefined;
    /** @param {PointerEvent} event */
    function onMove(event) {
      if (!dragRef.current) return;
      const bounds = resolveLeftBounds(fontScale);
      const delta = event.clientX - dragRef.current.startX;
      const next = Math.max(bounds.minWidth, Math.min(bounds.maxWidth, Math.round(dragRef.current.startWidth + delta)));
      onWidthChange?.(next);
    }
    function onUp() {
      dragRef.current = null;
      setResizing(false);
    }
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [resizing, fontScale, onWidthChange]);

  const newMenuItems = isPublicReview
    ? []
    : buildLeftNewMenuItems({
      onCreateScene,
      onCreateCategory,
      paneItems: paneMenuItems,
      onOpenPane,
    });

  const collapsibleConfig = {
    isCollapsed: collapsed,
    onCollapsedChange: (/** @type {boolean} */ next) => onCollapsedChange?.(Boolean(next)),
    hasButton: false,
  };

  const headerNode = (
    <div
      className="workspace-left-header"
      data-collapsed={collapsed ? 'true' : undefined}
      data-testid="left-nav-header"
    >
      <ProjectHeaderTrigger
        title={title}
        iteration={iteration}
        projectIcon={projectIcon}
        collapsed={collapsed}
        isPublicReview={isPublicReview}
        projectBoardOpen={projectBoardOpen}
        onOpenProjectBoard={onOpenProjectBoard}
      />
    </div>
  );

  const topEntries = leftTopSlotRegistry?.entries?.() ?? [];
  const hasTopSlot = isPublicReview
    ? topEntries.some((/** @type {any} */ entry) => entry.showInPublicReview === true)
    : topEntries.length > 0;
  const quickActionsNode = (newMenuItems.length > 0 || hasTopSlot) ? (
    <>
      <SideNavSection title="快捷操作" isHeaderHidden>
        {newMenuItems.length > 0 && (
          <DropdownMenu
            placement={collapsed ? 'after' : 'below'}
            alignment="start"
            presentation="popover"
            hasChevron={false}
            menuWidth={168}
            items={newMenuItems}
            renderTrigger={(/** @type {any} */ props) => (
              <SideNavItem
                {...props}
                className={['workspace-left-new-btn', collapsed && 'workspace-left-new-btn--rail'].filter(Boolean).join(' ')}
                data-testid="left-nav-new-btn"
                icon={<Glyph name="Plus" size={16} />}
                label="新建"
              />
            )}
          />
        )}
        {hasTopSlot && <LeftTopSlot registry={leftTopSlotRegistry} collapsed={collapsed} isPublicReview={isPublicReview} />}
      </SideNavSection>
      <Divider className="workspace-left-quick-divider" />
    </>
  ) : null;

  const collapseLabel = collapsed ? '展开侧边栏' : '收起侧边栏';
  const footerIconsNode = (
    <div className="workspace-left-footer-icons" data-collapsed={collapsed || undefined} data-testid="left-nav-footer-icons">
      <div className="workspace-left-footer-collapse">
        <Tooltip content={collapseLabel} placement={collapsed ? 'after' : 'above'} alignment="center" hasHoverIndication={false}>
          <SideNavCollapseButton
            collapsible={collapsibleConfig}
            label={collapseLabel}
            size="sm"
          >
            <MorphGlyph kind="sidebar-collapse" name={collapsed ? 'ChevronsRight' : 'ChevronsLeft'} />
          </SideNavCollapseButton>
        </Tooltip>
      </div>
      {!isPublicReview && (
        <div className="workspace-left-footer-group">
          <ThemeToggle />
          {serviceLogin}
          {globalSettings && (
            <div className="workspace-left-footer-avatar">{globalSettings}</div>
          )}
        </div>
      )}
    </div>
  );

  return (
    <div
      className="workspace-left-shell"
      data-collapsed={collapsed ? 'true' : 'false'}
      data-resizing={resizing ? 'true' : undefined}
      data-public-review={isPublicReview ? 'true' : undefined}
      data-testid="workspace-left-nav"
      style={/** @type {import('react').CSSProperties} */ ({ '--workspace-left-width': leftWidthCssVar })}
    >
      <SideNav
        header={headerNode}
        footerIcons={footerIconsNode}
        collapsible={collapsibleConfig}
        style={{ width: '100%' }}
      >
        {quickActionsNode}
        {collapsed ? (
          <CollapsedSceneRail activeSceneTitle={activeSceneTitle}>
            {children}
          </CollapsedSceneRail>
        ) : (
          <div className="workspace-left-scenes" data-testid="workspace-left-scenes">
            {children}
          </div>
        )}
      </SideNav>
      {!collapsed && onWidthChange && (
        <div
          className="workspace-left-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="调整左侧导航宽度"
          onDoubleClick={event => {
            event.preventDefault();
            onResetWidth?.();
          }}
          onPointerDown={event => {
            if (event.button !== 0) return;
            event.preventDefault();
            const measured = event.currentTarget?.parentElement?.getBoundingClientRect?.().width ?? 0;
            dragRef.current = {
              startX: event.clientX,
              startWidth: Number.isFinite(measured) && measured > 0 ? measured : renderedWidth,
            };
            setResizing(true);
          }}
        />
      )}
    </div>
  );
}
