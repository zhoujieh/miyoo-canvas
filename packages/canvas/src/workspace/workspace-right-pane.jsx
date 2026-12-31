// @ts-check
import React, { useEffect, useRef, useState } from 'react';
import { DropdownMenu, IconButton as RawIconButton, Tab, TabList, Tooltip } from '../ui/workspace-controls';
import { Glyph as RawGlyph, MorphGlyph as RawMorphGlyph } from '../ui/icons';
import { RIGHT_DEFAULT_WIDTH, RIGHT_MAX_WIDTH, RIGHT_MIN_WIDTH } from './workspace-layout-model.mjs';

const IconButton = /** @type {import('react').ComponentType<any>} */ (RawIconButton);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);
const MorphGlyph = /** @type {import('react').ComponentType<any>} */ (RawMorphGlyph);

/**
 * 按当前活跃标签扩展声明的 `minWidth` / `maxWidth` 与视口可用上限计算右栏拖拽夹紧区间。
 * @param {{
 *   activeTab?: { kind?: string } | null,
 *   registry?: { get?: (kind: string) => { minWidth?: number, maxWidth?: number } | null } | null,
 *   viewportMaxWidth?: number,
 * }} [params]
 * @returns {{ minWidth: number, maxWidth: number }}
 */
export function resolveActiveRightPaneBounds({ activeTab = null, registry = null, viewportMaxWidth = RIGHT_MAX_WIDTH } = {}) {
  const def = activeTab?.kind ? (registry?.get?.(activeTab.kind) ?? null) : null;
  const declaredMin = typeof def?.minWidth === 'number' && Number.isFinite(def.minWidth) && def.minWidth > 0 ? Math.round(def.minWidth) : RIGHT_MIN_WIDTH;
  const declaredMax = typeof def?.maxWidth === 'number' && Number.isFinite(def.maxWidth) && def.maxWidth > 0 ? Math.round(def.maxWidth) : RIGHT_MAX_WIDTH;
  const viewportCap = Number.isFinite(viewportMaxWidth) && viewportMaxWidth > 0 ? Math.round(viewportMaxWidth) : RIGHT_MAX_WIDTH;
  const maxWidth = Math.max(200, Math.min(declaredMax, viewportCap));
  const minWidth = Math.min(declaredMin, maxWidth);
  return { minWidth, maxWidth };
}

/**
 * 上块右栏统一多标签弹性分屏容器
 * @param {{
 *   tabs?: any[],
 *   activeTabId?: string | null,
 *   fullscreen?: boolean,
 *   collapsed?: boolean,
 *   dormant?: boolean,
 *   width?: number,
 *   maxWidth?: number,
 *   registry?: any,
 *   addableItems?: any[],
 *   onActivateTab?: ((tabId: string) => void) | null,
 *   onCloseTab?: ((tabId: string) => void) | null,
 *   onOpenTab?: ((kind: string) => void) | null,
 *   onToggleCollapsed?: (() => void) | null,
 *   onToggleFullscreen?: (() => void) | null,
 *   onResizeWidth?: ((width: number) => void) | null,
 *   renderTabContent?: ((tab: any, state: { active: boolean, paneActive: boolean }) => any) | null,
 * }} props
 */
export function WorkspaceRightPane({
  tabs = [],
  activeTabId = null,
  fullscreen = false, collapsed = false, dormant = false,
  width = RIGHT_DEFAULT_WIDTH,
  maxWidth = RIGHT_MAX_WIDTH,
  registry = null,
  addableItems = [],
  onActivateTab,
  onCloseTab,
  onOpenTab,
  onToggleCollapsed,
  onToggleFullscreen,
  onResizeWidth,
  renderTabContent,
}) {
  const [resizing, setResizing] = useState(false);
  /** @type {import('react').MutableRefObject<{ startX: number, startWidth: number, minWidth: number, maxWidth: number } | null>} */
  const dragRef = useRef(null);
  const lastExpandedWidthRef = useRef(width > 0 ? width : RIGHT_DEFAULT_WIDTH);

  if (!collapsed && !fullscreen && width > 0) {
    lastExpandedWidthRef.current = width;
  }

  useEffect(() => {
    if (!resizing) return undefined;
    /** @param {PointerEvent} event */
    function onMove(event) {
      if (!dragRef.current) return;
      const delta = dragRef.current.startX - event.clientX;
      const minW = Math.min(dragRef.current.minWidth, dragRef.current.maxWidth);
      const next = Math.max(minW, Math.min(dragRef.current.maxWidth, Math.round(dragRef.current.startWidth + delta)));
      onResizeWidth?.(next);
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
  }, [resizing, onResizeWidth]);

  if (!Array.isArray(tabs) || tabs.length === 0) return null;

  const activeTab = tabs.find(tab => tab.id === activeTabId) ?? tabs[0];
  const { minWidth: effectiveMinWidth, maxWidth: effectiveMaxWidth } = resolveActiveRightPaneBounds({ activeTab, registry, viewportMaxWidth: maxWidth });
  const stableWidth = (!collapsed && width > 0)
    ? width
    : (lastExpandedWidthRef.current || RIGHT_DEFAULT_WIDTH);

  const plusItems = (Array.isArray(addableItems) ? addableItems : []).map(item => ({
    id: `right-add:${item.kind ?? item.id}`,
    label: item.label,
    icon: item.icon ? <Glyph name={item.icon} /> : <Glyph name="Plus" />,
    onClick: () => {
      if (typeof item.onSelect === 'function') item.onSelect();
      else onOpenTab?.(item.paneKind ?? item.kind);
    },
  }));

  return (
    <aside
      className="workspace-right-pane"
      aria-label="右侧分屏面板"
      data-fullscreen={fullscreen ? 'true' : undefined}
      data-collapsed={collapsed ? 'true' : undefined}
      data-resizing={resizing ? 'true' : undefined}
      data-testid="workspace-right-pane"
      aria-hidden={collapsed || dormant || undefined}
      inert={collapsed || dormant || undefined}
      style={/** @type {import('react').CSSProperties} */ ({ '--workspace-right-width': `${stableWidth}px` })}
    >
      {!fullscreen && (
        <div
          className="workspace-split-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="调整右侧分屏宽度"
          data-testid="workspace-split-resizer"
          onPointerDown={event => {
            if (event.button !== 0 || collapsed) return;
            event.preventDefault();
            dragRef.current = {
              startX: event.clientX,
              startWidth: stableWidth,
              minWidth: effectiveMinWidth,
              maxWidth: Math.max(200, effectiveMaxWidth),
            };
            setResizing(true);
          }}
        />
      )}
      <div className="workspace-right-clip">
      <div className="workspace-right-inner">
        <div className="workspace-right-header" data-testid="workspace-right-header">
        <div className="workspace-right-tabs-strip">
          <TabList
            value={activeTab.id}
            onChange={id => onActivateTab?.(id)}
            size="sm"
            role="tablist"
          >
            {tabs.map(tab => {
              const def = registry?.get?.(tab.kind) ?? null;
              const label = tab.title || def?.label || tab.kind;
              return (
                <Tab
                  key={tab.id}
                  value={tab.id}
                  label={label}
                  panelId={`right-pane-panel-${tab.id}`}
                  icon={def?.icon ? <Glyph name={def.icon} size={14} /> : undefined}
                  endContent={
                    <span
                      role="button"
                      tabIndex={-1}
                      className="workspace-right-tab-close"
                      aria-label={`关闭 ${label}`}
                      data-testid={`right-tab-close-${tab.id}`}
                      onClick={event => {
                        event.stopPropagation();
                        onCloseTab?.(tab.id);
                      }}
                    >
                      <Glyph name="X" size={12} />
                    </span>
                  }
                />
              );
            })}
          </TabList>
          {plusItems.length > 0 && (
            <DropdownMenu
              placement="below"
              alignment="start"
              presentation="popover"
              hasChevron={false}
              menuWidth={160}
              items={plusItems}
              renderTrigger={props => (
                <IconButton
                  {...props}
                  size="sm"
                  variant="ghost"
                  className="workspace-right-add-btn"
                  data-testid="right-pane-add-btn"
                  label="新建右侧标签"
                  icon={<Glyph name="Plus" />}
                />
              )}
            />
          )}
        </div>
        <div className="workspace-right-header-actions">
          {onToggleCollapsed && (
            <Tooltip content="收起分屏" placement="below" alignment="end" hasHoverIndication={false}>
              <IconButton
                size="sm"
                variant="ghost"
                className="workspace-right-collapse-btn"
                data-testid="right-pane-collapse-btn"
                label="收起分屏"
                icon={<Glyph name="ChevronsRight" />}
                onClick={() => onToggleCollapsed?.()}
              />
            </Tooltip>
          )}
          <Tooltip content={fullscreen ? '恢复分屏' : '铺满中右区'} placement="below" alignment="end" hasHoverIndication={false}>
            <IconButton
              size="sm"
              variant="ghost"
              className="workspace-right-fullscreen-btn"
              data-testid="right-pane-fullscreen-btn"
              label={fullscreen ? '恢复分屏' : '铺满中右区'}
              aria-pressed={fullscreen}
              icon={<MorphGlyph kind="pane-fullscreen" name={fullscreen ? 'Minimize2' : 'Maximize2'} />}
              onClick={() => onToggleFullscreen?.()}
            />
          </Tooltip>
        </div>
      </div>
      <div className="workspace-right-body">
        {tabs.map(tab => {
          const isActive = tab.id === activeTab.id;
          const paneActive = Boolean(isActive && !collapsed);
          const def = registry?.get?.(tab.kind) ?? null;
          return (
            <section
              key={tab.id}
              id={`right-pane-panel-${tab.id}`}
              role="tabpanel"
              className="workspace-right-tabpanel"
              data-tab-kind={tab.kind}
              data-testid={`right-tabpanel-${tab.id}`}
              hidden={!isActive}
            >
              {renderTabContent
                ? renderTabContent(tab, { active: isActive, paneActive })
                : (def?.render ? def.render({ tab, active: isActive, paneActive }) : null)}
            </section>
          );
        })}
      </div>
      </div>
      </div>
    </aside>
  );
}
