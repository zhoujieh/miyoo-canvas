import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Glyph, preloadLucideIcons, useLucideIcons } from '../ui/icons';
import { Button, HStack, Popover, Text, TextInput, VStack } from '../ui/controls';
import { SceneWorkingRing } from '../agents/scene-working-ring';
import { buildFullSceneIconCatalog, filterSceneIcons } from './scene-nav-icons.mjs';

const INITIAL_ICON_BATCH = 96;
const ICON_BATCH_STEP = 72;
const SCROLL_PREFETCH_THRESHOLD = 280;

function stopRowEvent(event) {
  event.stopPropagation();
}

/**
 * 左侧场景菜单图标选择浮层（复用全局毛玻璃 Popover 材质，全量 Lucide 图标懒加载与滚动预加载）。
 * AI 工作态下保持 Popover 挂载不卸载，仅在按钮内将 16×16 图标子节点切换为工作态小圆环；
 * 指针悬停热区、键盘聚焦或打开选择器时切回原图标，仍可随时修改图标且浮层不闪退。
 */
export function SceneIconPicker({
  sceneId,
  sceneTitle,
  currentIcon,
  hasCustomIcon = false,
  disabled = false,
  working = false,
  workingColor = null,
  workingTitle = null,
  onSelect,
}) {
  const [open, setOpen] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [query, setQuery] = useState('');
  const [visibleCount, setVisibleCount] = useState(INITIAL_ICON_BATCH);
  const gridRef = useRef(null);
  const lucide = useLucideIcons();
  const showWorkingRing = Boolean(working && !open && !hovered && !focused);

  const fullCatalog = useMemo(() => buildFullSceneIconCatalog(lucide.names), [lucide.names]);
  const filtered = useMemo(() => filterSceneIcons(query, fullCatalog), [query, fullCatalog]);
  const visibleItems = useMemo(() => filtered.slice(0, visibleCount), [filtered, visibleCount]);

  useEffect(() => {
    setVisibleCount(INITIAL_ICON_BATCH);
    if (gridRef.current) gridRef.current.scrollTop = 0;
  }, [query, open]);

  useEffect(() => {
    if (open && !lucide.loaded) {
      void preloadLucideIcons().catch(() => {});
    }
  }, [open, lucide.loaded]);

  function handlePrefetch() {
    if (!disabled && !lucide.loaded) {
      void preloadLucideIcons().catch(() => {});
    }
  }

  function handleOpenChange(nextOpen) {
    setOpen(nextOpen);
    if (nextOpen) handlePrefetch();
    else setQuery('');
  }

  function handleGridScroll(event) {
    if (visibleCount >= filtered.length) return;
    const { scrollTop, scrollHeight, clientHeight } = event.currentTarget;
    if (scrollHeight - scrollTop - clientHeight <= SCROLL_PREFETCH_THRESHOLD) {
      setVisibleCount(count => Math.min(filtered.length, count + ICON_BATCH_STEP));
    }
  }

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
          <TextInput
            label="搜索图标"
            isLabelHidden
            size="sm"
            width="100%"
            placeholder="搜索图标（如：购物、订单、alarm）"
            startIcon={<Glyph name="Search" size={14} />}
            value={query}
            onChange={setQuery}
            hasAutoFocus
            data-testid="scene-icon-search"
          />
          {visibleItems.length > 0 ? (
            <div
              ref={gridRef}
              className="scene-icon-picker-grid"
              role="listbox"
              aria-label="图标库"
              onScroll={handleGridScroll}
            >
              {visibleItems.map(entry => {
                const selected = entry.name === currentIcon;
                const label = entry.label === entry.name ? entry.name : `${entry.label}（${entry.name}）`;
                return (
                  <button
                    key={entry.name}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    data-selected={selected || undefined}
                    data-icon-name={entry.name}
                    className="scene-icon-picker-item"
                    title={label}
                    aria-label={entry.label === entry.name ? entry.name : `${entry.label} ${entry.name}`}
                    onClick={() => pick(entry.name)}
                  >
                    <Glyph name={entry.name} size={16} />
                  </button>
                );
              })}
            </div>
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
        data-showing-ring={showWorkingRing ? 'true' : undefined}
        aria-label={working && workingTitle ? `更换「${sceneTitle}」图标（${workingTitle}）` : `更换「${sceneTitle}」图标`}
        title={working && !open && workingTitle ? workingTitle : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        onPointerEnter={() => { setHovered(true); handlePrefetch(); }}
        onPointerLeave={() => setHovered(false)}
        onFocus={() => { setFocused(true); handlePrefetch(); }}
        onBlur={() => setFocused(false)}
        onPointerDown={stopRowEvent}
        onMouseDown={stopRowEvent}
        onTouchStart={stopRowEvent}
        onClick={stopRowEvent}
        onDoubleClick={stopRowEvent}
      >
        {showWorkingRing
          ? <SceneWorkingRing size={16} color={workingColor} />
          : <Glyph name={currentIcon} size={16} />}
      </button>
    </Popover>
  );
}
