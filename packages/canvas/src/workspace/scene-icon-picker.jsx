import React, { useMemo, useState } from 'react';
import { Glyph } from '../ui/icons';
import { Button, HStack, Popover, Text, TextInput, VStack } from '../ui/controls';
import { filterSceneIcons } from './scene-nav-icons.mjs';

function stopRowEvent(event) {
  event.stopPropagation();
}

/**
 * 左侧场景菜单图标选择浮层（复用全局毛玻璃 Popover 材质，支持中英文关键词实时搜索与恢复默认）。
 */
export function SceneIconPicker({
  sceneId,
  sceneTitle,
  currentIcon,
  hasCustomIcon = false,
  disabled = false,
  onSelect,
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const filtered = useMemo(() => filterSceneIcons(query), [query]);

  function handleOpenChange(nextOpen) {
    setOpen(nextOpen);
    if (!nextOpen) setQuery('');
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
            placeholder="搜索图标（如：购物、订单、用户）"
            startIcon={<Glyph name="Search" size={14} />}
            value={query}
            onChange={setQuery}
            hasAutoFocus
            data-testid="scene-icon-search"
          />
          {filtered.length > 0 ? (
            <div className="scene-icon-picker-grid" role="listbox" aria-label="图标库">
              {filtered.map(entry => {
                const selected = entry.name === currentIcon;
                return (
                  <button
                    key={entry.name}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    data-selected={selected || undefined}
                    data-icon-name={entry.name}
                    className="scene-icon-picker-item"
                    title={`${entry.label}（${entry.name}）`}
                    aria-label={`${entry.label} ${entry.name}`}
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
        aria-label={`更换「${sceneTitle}」图标`}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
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
