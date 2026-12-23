import React, { useLayoutEffect, useState } from 'react';
import { Glyph } from '../ui/icons';
import { DropdownMenu, IconButton, NumberInput } from '../ui/controls';
import {
  clampFontSize,
  FREE_FONT_SIZE_PRESETS,
  MAX_FREE_FONT_SIZE,
  MIN_FREE_FONT_SIZE,
} from './free-elements-model.mjs';

const TOOLBAR_HEIGHT = 36;
const TOOLBAR_WIDTH = 188;
const GAP = 8;

/**
 * 选中文本元素时浮在选中框上方的紧凑字号工具条：减/增步进 + 数值输入 + 常用预设。
 * 屏幕坐标定位（不随画布缩放），按元素 DOM 位置每帧跟随，空间不足时翻到下方。
 */
export function FreeTextToolbar({ area, id, fontSize, hasFixedWidth = false, onChange, onResetAutoWidth }) {
  const [box, setBox] = useState(null);
  const size = clampFontSize(fontSize);

  useLayoutEffect(() => {
    let frame = 0;
    const tick = () => {
      const host = area.current?.querySelector(`[data-element="${CSS.escape(id)}"]`);
      const plane = area.current;
      if (host && plane) {
        const r = host.getBoundingClientRect();
        const p = plane.getBoundingClientRect();
        const next = {
          left: Math.round(r.left - p.left),
          top: Math.round(r.top - p.top),
          bottom: Math.round(r.bottom - p.top),
          width: Math.round(p.width),
        };
        setBox(old => (old && old.left === next.left && old.top === next.top &&
          old.bottom === next.bottom && old.width === next.width ? old : next));
      }
      frame = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(frame);
  }, [area, id]);

  if (!box) return null;
  const toolbarWidth = hasFixedWidth ? TOOLBAR_WIDTH + 34 : TOOLBAR_WIDTH;
  const above = box.top - TOOLBAR_HEIGHT - GAP;
  const top = above >= GAP ? above : box.bottom + GAP;
  const left = Math.max(GAP, Math.min(box.left, box.width - toolbarWidth - GAP));
  const keepFocus = event => event.preventDefault();

  return <div className="canvas-free-text-toolbar" data-canvas-controls="" data-testid="free-text-toolbar"
    role="toolbar" aria-label="文字字号" style={{ left, top }}
    onPointerDown={event => event.stopPropagation()}>
    <IconButton size="sm" variant="ghost" label="减小字号" data-testid="free-text-size-down"
      isDisabled={size <= MIN_FREE_FONT_SIZE} onMouseDown={keepFocus}
      icon={<Glyph name="Minus" size={14} />} onClick={() => onChange(size - 1)} />
    <div className="canvas-free-text-size" data-testid="free-text-size-input">
      <NumberInput size="sm" label="字号" isLabelHidden value={size} min={MIN_FREE_FONT_SIZE} max={MAX_FREE_FONT_SIZE}
        step={1} hasNumberSteppers={false} onChange={value => onChange(value)} />
    </div>
    <IconButton size="sm" variant="ghost" label="增大字号" data-testid="free-text-size-up"
      isDisabled={size >= MAX_FREE_FONT_SIZE} onMouseDown={keepFocus}
      icon={<Glyph name="Plus" size={14} />} onClick={() => onChange(size + 1)} />
    <DropdownMenu hasChevron={false} placement="below" alignment="end" menuWidth={96}
      renderTrigger={props => <IconButton {...props} size="sm" variant="ghost" label="常用字号" data-testid="free-text-size-presets"
        icon={<Glyph name="ChevronDown" size={14} />} />}
      items={FREE_FONT_SIZE_PRESETS.map(preset => ({ id: String(preset), label: String(preset), onClick: () => onChange(preset) }))} />
    {hasFixedWidth && <IconButton size="sm" variant="ghost" label="恢复自动宽" data-testid="free-text-auto-width"
      onMouseDown={keepFocus} icon={<Glyph name="ArrowLeftRight" size={14} />}
      onClick={() => onResetAutoWidth?.()} />}
  </div>;
}
