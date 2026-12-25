import React from 'react';
import { Slider } from '../ui/controls';
import { Segmented } from '../ui';
import './surface-chrome.css';

export const VISUAL_DIFF_MODES = Object.freeze(['after', 'before', 'overlay']);

const VISUAL_DIFF_OPTIONS = Object.freeze([
  Object.freeze({ value: 'before', label: '改前' }),
  Object.freeze({ value: 'overlay', label: '叠影' }),
  Object.freeze({ value: 'after', label: '改后' }),
]);

/**
 * 归一化视觉对比叠影不透明度（钳位至 `[0, 1]`，默认 `0.5`）。
 */
export function normalizeVisualDiffOpacity(value, fallback = 0.5) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(1, Math.round(num * 100) / 100));
}

/**
 * 构造改前/改后视觉对比初始状态。
 */
export function createVisualDiffState({ mode = 'after', opacity = 0.5 } = {}) {
  const normalizedMode = VISUAL_DIFF_MODES.includes(mode) ? mode : 'after';
  return {
    mode: normalizedMode,
    opacity: normalizeVisualDiffOpacity(opacity),
  };
}

/**
 * 循环切换视觉对比模式：`after -> before -> overlay -> after`。
 */
export function cycleVisualDiffMode(current) {
  const idx = VISUAL_DIFF_MODES.indexOf(current);
  return VISUAL_DIFF_MODES[(idx + 1) % VISUAL_DIFF_MODES.length];
}

/**
 * 解析改前快照图层的实际不透明度。
 */
export function resolveVisualDiffBeforeOpacity(mode, opacity = 0.5) {
  if (mode === 'before') return 1;
  if (mode === 'overlay') return normalizeVisualDiffOpacity(opacity);
  return 0;
}

/**
 * 改前快照叠影层（当 `mode === 'after'` 时零 DOM 开销直接跳过）。
 */
export function VisualDiffOverlay({ beforeSrc, mode = 'after', opacity = 0.5, title = '画板' }) {
  const resolvedOpacity = resolveVisualDiffBeforeOpacity(mode, opacity);
  if (!beforeSrc || resolvedOpacity <= 0) return null;
  return (
    <img
      className="device-visual-diff-before"
      data-testid="visual-diff-before-layer"
      data-diff-mode={mode}
      src={beforeSrc}
      alt={`${title}改前快照`}
      draggable={false}
      referrerPolicy="no-referrer"
      style={{ opacity: resolvedOpacity }}
    />
  );
}

/**
 * 待验收画板「改前快照 vs 改后画面」一键对比切换与叠影不透明度控件。
 */
export function VisualDiffToggle({
  mode = 'after',
  opacity = 0.5,
  disabled = false,
  onModeChange = null,
  onOpacityChange = null,
}) {
  const normalizedMode = VISUAL_DIFF_MODES.includes(mode) ? mode : 'after';
  const normalizedOpacity = normalizeVisualDiffOpacity(opacity);
  const percent = Math.round(normalizedOpacity * 100);

  return (
    <div
      className="device-visual-diff-bar nodrag"
      data-testid="visual-diff-toggle"
      data-diff-mode={normalizedMode}
    >
      <Segmented
        label="改前改后对比"
        value={normalizedMode}
        isDisabled={disabled}
        options={VISUAL_DIFF_OPTIONS}
        onChange={next => {
          if (VISUAL_DIFF_MODES.includes(next)) onModeChange?.(next);
        }}
      />
      {normalizedMode === 'overlay' && (
        <div className="device-visual-diff-slider" data-testid="visual-diff-opacity-control">
          <Slider
            label="叠影不透明度"
            isLabelHidden
            min={0}
            max={100}
            value={percent}
            valueDisplay="none"
            isDisabled={disabled}
            onChange={nextPercent => onOpacityChange?.(normalizeVisualDiffOpacity(nextPercent / 100))}
          />
        </div>
      )}
    </div>
  );
}
