// @ts-check
import React, { useEffect, useRef, useState } from 'react';
import {
  Divider as RawDivider,
  DropdownMenu as RawDropdownMenu,
  SideNav as RawSideNav,
  SideNavCollapseButton as RawSideNavCollapseButton,
  SideNavItem as RawSideNavItem,
  SideNavSection as RawSideNavSection,
  Tooltip as RawTooltip,
} from '../ui/workspace-controls';
import { Glyph as RawGlyph, MorphGlyph as RawMorphGlyph } from '../ui/icons';
import { MOTION_EASE, motion, useReducedMotion } from '../ui/motion';
import { LeftTopSlot } from './workspace-slots';
import { ThemeToggle } from './theme-toggle';
import {
  LEFT_DEFAULT_WIDTH,
  LEFT_RAIL_WIDTH,
  normalizeLeftBaseWidth,
  resolveLeftBounds,
} from './workspace-layout-model.mjs';
import { CollapsedSceneRail, ProjectHeaderTrigger, ProjectIconBadge } from './workspace-left-nav-parts';

/** @public */
export { ProjectIconBadge };

const Divider = /** @type {import('react').ComponentType<any>} */ (RawDivider);
const DropdownMenu = /** @type {import('react').ComponentType<any>} */ (RawDropdownMenu);
const SideNav = /** @type {import('react').ComponentType<any>} */ (RawSideNav);
const SideNavCollapseButton = /** @type {import('react').ComponentType<any>} */ (RawSideNavCollapseButton);
const SideNavItem = /** @type {import('react').ComponentType<any>} */ (RawSideNavItem);
const SideNavSection = /** @type {import('react').ComponentType<any>} */ (RawSideNavSection);
const Tooltip = /** @type {import('react').ComponentType<any>} */ (RawTooltip);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);
const MorphGlyph = /** @type {import('react').ComponentType<any>} */ (RawMorphGlyph);

/**
 * 构建左栏「+ 新建」统一菜单条目：上段为场景/分组创建，下段为右栏扩展面板类型（无下段时不加分割线）。
 * @param {{
 *   onCreateScene?: (() => any) | null,
 *   onCreateCategory?: (() => any) | null,
 *   onImportFigma?: (() => any) | null,
 *   paneItems?: any[],
 *   onOpenPane?: ((kind: string) => void) | null,
 * }} [options]
 */
export function buildLeftNewMenuItems({
  onCreateScene = null,
  onCreateCategory = null,
  onImportFigma = null,
  paneItems = [],
  onOpenPane = null,
} = {}) {
  const primary = [
    ...(onCreateScene ? [{ id: 'create-scene', label: '新建场景', icon: <Glyph name="Plus" />, onClick: onCreateScene }] : []),
    ...(onCreateCategory ? [{ id: 'create-category', label: '新建分组', icon: <Glyph name="Folder" />, onClick: onCreateCategory }] : []),
    ...(onImportFigma ? [{ id: 'import-figma', label: '导入 Figma 设计稿…', icon: <Glyph name="FileCode2" />, onClick: onImportFigma }] : []),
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
 * 左栏宽幅拖拽 Hook。
 * @param {number} fontScale
 * @param {((w: number) => void) | undefined} onWidthChange
 */
function useLeftNavResize(fontScale, onWidthChange) {
  const [resizing, setResizing] = useState(false);
  /** @type {import('react').MutableRefObject<{ startX: number, startWidth: number } | null>} */
  const dragRef = useRef(null);
  useEffect(() => {
    if (!resizing) return undefined;
    /** @param {PointerEvent} event */
    function onMove(event) {
      if (!dragRef.current) return;
      const bounds = resolveLeftBounds(fontScale);
      const next = Math.max(bounds.minWidth, Math.min(bounds.maxWidth, Math.round(dragRef.current.startWidth + (event.clientX - dragRef.current.startX))));
      onWidthChange?.(next);
    }
    function onUp() { dragRef.current = null; setResizing(false); }
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [resizing, fontScale, onWidthChange]);
  return { resizing, setResizing, dragRef };
}

/**
 * 左栏底部设置图标行（展开/收起时仅过渡位置不缩放图标，减敏模式下关闭位移动效）。
 * @param {any} props
 */
function LeftNavFooterIcons({
  collapsed,
  collapsibleConfig,
  isPublicReview,
  serviceLogin,
  globalSettings,
}) {
  const reducedMotion = Boolean(useReducedMotion());
  const layout = reducedMotion ? false : 'position';
  const transition = reducedMotion
    ? { duration: 0 }
    : { layout: { duration: 0.22, ease: MOTION_EASE.out } };
  const collapseLabel = collapsed ? '展开侧边栏' : '收起侧边栏';
  return (
    <div
      className="workspace-left-footer-icons"
      data-collapsed={collapsed || undefined}
      data-motion-reduced={reducedMotion ? 'true' : undefined}
      data-testid="left-nav-footer-icons"
    >
      <motion.div
        layout={layout}
        layoutDependency={collapsed}
        transition={transition}
        className="workspace-left-footer-collapse"
        data-motion-footer="collapse"
      >
        <Tooltip content={collapseLabel} placement={collapsed ? 'after' : 'above'} alignment="center" hasHoverIndication={false}>
          <SideNavCollapseButton collapsible={collapsibleConfig} label={collapseLabel} size="sm">
            <MorphGlyph kind="sidebar-collapse" name={collapsed ? 'ChevronsRight' : 'ChevronsLeft'} />
          </SideNavCollapseButton>
        </Tooltip>
      </motion.div>
      {!isPublicReview && (
        <div className="workspace-left-footer-group">
          <motion.div layout={layout} layoutDependency={collapsed} transition={transition} className="workspace-left-footer-item" data-motion-footer="theme">
            <ThemeToggle />
          </motion.div>
          {serviceLogin && (
            <motion.div layout={layout} layoutDependency={collapsed} transition={transition} className="workspace-left-footer-item" data-motion-footer="service-login">
              {serviceLogin}
            </motion.div>
          )}
          {globalSettings && (
            <motion.div layout={layout} layoutDependency={collapsed} transition={transition} className="workspace-left-footer-avatar" data-motion-footer="avatar">
              {globalSettings}
            </motion.div>
          )}
        </div>
      )}
    </div>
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
  onImportFigma = null,
  paneMenuItems = [],
  onOpenPane = null,
  leftTopSlotRegistry = null,
  serviceLogin = null,
  globalSettings = null,
  activeSceneTitle = '场景',
  sceneActive = true,
  children,
}) {
  const { resizing, setResizing, dragRef } = useLeftNavResize(fontScale, onWidthChange);
  const effectiveBaseWidth = baseWidth ?? normalizeLeftBaseWidth(width, fontScale);
  const leftBounds = resolveLeftBounds(fontScale);
  const renderedWidth = collapsed ? leftBounds.railWidth : Math.round(effectiveBaseWidth * leftBounds.fontScale);
  const leftWidthCssVar = collapsed
    ? `calc(${LEFT_RAIL_WIDTH}px * var(--ui-font-scale, 1))`
    : `calc(${effectiveBaseWidth}px * var(--ui-font-scale, 1))`;

  const newMenuItems = isPublicReview
    ? []
    : buildLeftNewMenuItems({
      onCreateScene,
      onCreateCategory,
      onImportFigma,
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

  const footerIconsNode = (
    <LeftNavFooterIcons
      collapsed={collapsed}
      collapsibleConfig={collapsibleConfig}
      isPublicReview={isPublicReview}
      serviceLogin={serviceLogin}
      globalSettings={globalSettings}
    />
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
          <CollapsedSceneRail activeSceneTitle={activeSceneTitle} isActive={sceneActive}>
            {children}
          </CollapsedSceneRail>
        ) : (
          <div className="workspace-left-scenes" data-testid="workspace-left-scenes">
            <div className="workspace-left-scenes-heading" data-testid="left-nav-scenes-heading">场景</div>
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
