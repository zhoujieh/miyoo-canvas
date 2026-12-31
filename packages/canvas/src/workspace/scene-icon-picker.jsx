// @ts-check
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { disposeQuietly } from '@miyoo/schema/errors';
import { Glyph as RawGlyph, preloadLucideIcons, useLucideIcons } from '../ui/icons';
import { SlidingHighlightPill, useListSlidingHighlight } from '../ui/sliding-highlight';
import { Button as RawButton, HStack, Popover as RawPopover, SearchInput as RawSearchInput, Text as RawText, VStack } from '../ui/workspace-controls';
import { buildFullSceneIconCatalog, filterSceneIcons } from './scene-nav-icons.mjs';

const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);
const Button = /** @type {import('react').ComponentType<any>} */ (RawButton);
const Popover = /** @type {import('react').ComponentType<any>} */ (RawPopover);
const SearchInput = /** @type {import('react').ComponentType<any>} */ (RawSearchInput);
const Text = /** @type {import('react').ComponentType<any>} */ (RawText);

const INITIAL_ICON_BATCH = 96;
const ICON_BATCH_STEP = 72;
const SCROLL_PREFETCH_THRESHOLD = 280;

/** @param {{ gridRef: any, visibleItems: any[], currentIcon: string, open: boolean, disabled: boolean, onScroll: any, onPick: (name: string) => void }} props */
function SceneIconGrid({ gridRef, visibleItems, currentIcon, open, disabled, onScroll, onPick }) {
  const iconHighlight = useListSlidingHighlight({ itemSelector: '.scene-icon-picker-item', enabled: open && !disabled });
  return (
    <div
      ref={(/** @type {HTMLDivElement | null} */ node) => { gridRef.current = node; iconHighlight.containerRef.current = node; }}
      {...iconHighlight.containerProps} data-sliding-pill-owner="self"
      className="scene-icon-picker-grid ui-popover-pill-host" role="listbox" aria-label="图标库" onScroll={onScroll}
    >
      <SlidingHighlightPill pillProps={iconHighlight.pillProps} className="ui-sliding-hover-pill--compact" />
      {visibleItems.map(entry => {
        const selected = entry.name === currentIcon;
        const label = entry.label === entry.name ? entry.name : `${entry.label}（${entry.name}）`;
        return (
          <button key={entry.name} type="button" role="option" aria-selected={selected}
            data-selected={selected || undefined} data-icon-name={entry.name}
            className="scene-icon-picker-item" title={label}
            aria-label={entry.label === entry.name ? entry.name : `${entry.label} ${entry.name}`}
            onClick={() => onPick(entry.name)}>
            <Glyph name={entry.name} size={16} />
          </button>
        );
      })}
    </div>
  );
}

/** @param {any} event */
function stopRowEvent(event) {
  event.stopPropagation();
}

/**
 * 左侧场景菜单图标选择浮层（复用全局毛玻璃 Popover 材质，全量 Lucide 图标懒加载与滚动预加载）。
 * AI 工作态下原位保留左侧场景图标不替换（工作态指示由行右侧 `.bm-item-status` 承载），且保持 Popover 挂载不闪退。
 * @param {{
 *   sceneId: string,
 *   sceneTitle: string,
 *   currentIcon: string,
 *   hasCustomIcon?: boolean,
 *   disabled?: boolean,
 *   working?: boolean,
 *   workingColor?: string | null,
 *   workingTitle?: string | null,
 *   onSelect?: ((iconName: string | null) => void) | null,
 * }} props
 */
export function SceneIconPicker({
  sceneId,
  sceneTitle,
  currentIcon,
  hasCustomIcon = false,
  disabled = false,
  working = false,
  workingColor: _workingColor = null,
  workingTitle = null,
  onSelect,
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [visibleCount, setVisibleCount] = useState(INITIAL_ICON_BATCH);
  /** @type {import('react').MutableRefObject<HTMLDivElement | null>} */
  const gridRef = useRef(null);
  const lucide = useLucideIcons();

  const fullCatalog = useMemo(() => buildFullSceneIconCatalog(lucide.names), [lucide.names]);
  const filtered = useMemo(() => filterSceneIcons(query, fullCatalog), [query, fullCatalog]);
  const visibleItems = useMemo(() => filtered.slice(0, visibleCount), [filtered, visibleCount]);

  useEffect(() => {
    setVisibleCount(INITIAL_ICON_BATCH);
    if (gridRef.current) gridRef.current.scrollTop = 0;
  }, [query, open]);

  useEffect(() => {
    if (open && !lucide.loaded) {
      void disposeQuietly(preloadLucideIcons());
    }
  }, [open, lucide.loaded]);

  function handlePrefetch() {
    if (!disabled && !lucide.loaded) {
      void disposeQuietly(preloadLucideIcons());
    }
  }

  /** @param {boolean} nextOpen */
  function handleOpenChange(nextOpen) {
    setOpen(nextOpen);
    if (nextOpen) handlePrefetch();
    else setQuery('');
  }

  /** @param {any} event */
  function handleGridScroll(event) {
    if (visibleCount >= filtered.length) return;
    const { scrollTop, scrollHeight, clientHeight } = event.currentTarget;
    if (scrollHeight - scrollTop - clientHeight <= SCROLL_PREFETCH_THRESHOLD) {
      setVisibleCount(count => Math.min(filtered.length, count + ICON_BATCH_STEP));
    }
  }

  /** @param {string | null} iconName */
  function pick(iconName) {
    setOpen(false);
    setQuery('');
    onSelect?.(iconName);
  }

  return (
    <Popover
      label={`选择「${sceneTitle}」图标`}
      placement="end"
      alignment="start"
      width={264}
      padding={2}
      isOpen={open}
      isEnabled={!disabled}
      onOpenChange={handleOpenChange}
      content={open && (
        <VStack
          gap={2}
          className="scene-icon-picker"
          data-testid="scene-icon-picker-popover"
          onPointerDown={stopRowEvent}
          onClick={stopRowEvent}
          onDoubleClick={stopRowEvent}
        >
          <SearchInput
            shape="rounded" size="sm" width="100%"
            label="搜索图标" isLabelHidden
            placeholder="搜索图标（如：购物、订单、alarm）"
            value={query} onChange={setQuery}
            hasAutoFocus hasClear
            data-testid="scene-icon-search"
          />
          {visibleItems.length > 0 ? (
            <SceneIconGrid gridRef={gridRef} visibleItems={visibleItems} currentIcon={currentIcon}
              open={open} disabled={disabled} onScroll={handleGridScroll} onPick={pick} />
          ) : (
            <Text type="caption" color="tertiary" className="scene-icon-picker-empty">未找到匹配图标</Text>
          )}
          {hasCustomIcon && (
            <HStack justify="end" className="scene-icon-picker-footer">
              <Button
                size="sm"
                variant="ghost"
                label="恢复默认"
                data-testid="scene-icon-reset"
                onClick={() => pick(null)}
              />
            </HStack>
          )}
        </VStack>
      )}
    >
      <button
        type="button"
        className="scene-nav-icon-trigger"
        data-testid={`scene-icon-trigger-${sceneId}`}
        data-open={open || undefined}
        data-working={working ? 'true' : undefined}
        aria-label={working && workingTitle ? `更换「${sceneTitle}」图标（${workingTitle}）` : `更换「${sceneTitle}」图标`}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        onPointerEnter={handlePrefetch}
        onFocus={handlePrefetch}
        onPointerDown={stopRowEvent}
        onMouseDown={stopRowEvent}
        onTouchStart={stopRowEvent}
        onClick={stopRowEvent}
        onDoubleClick={stopRowEvent}
      >
        <Glyph name={currentIcon} size={16} />
      </button>
    </Popover>
  );
}
