// @ts-check
import React, { useMemo } from 'react';
import { Glyph } from '../ui/icons';
import { Text } from '../ui/controls';
import { buildFramePresetGroups, formatFrameDimensions } from './frame-preset-model.mjs';
import '../ui/side-pane.css';
import './frame-draw.css';

/**
 * 右侧新建 Frame 检查器（按 `A` 进入 `mode === 'frame'` 时渲染）
 * @param {{
 *   onSelectPreset?: ((preset: { id: string, label: string, w: number, h: number, category: string, device: string }) => void) | null,
 *   pending?: boolean,
 * }} props
 */
export function FramePresetInspector({ onSelectPreset = null, pending = false }) {
  const groups = useMemo(() => buildFramePresetGroups(), []);

  return (
    <div className="frame-inspector" data-testid="frame-preset-inspector">
      <p className="frame-inspector-hint">
        点击下方设备预设，或在画布空白处拖拽绘制 Frame
      </p>
      {groups.map(group => (
        <section key={group.id} className="side-pane-section" data-testid={`frame-preset-group-${group.id}`}>
          <div className="side-pane-section-head">
            <h4 className="side-pane-section-title frame-category-label">
              <Glyph name={group.icon} size={14} />
              <span>{group.label}</span>
            </h4>
          </div>
          <div className="side-pane-card ui-card frame-inspector-card" role="group" aria-label={group.label}>
            {group.presets.map(preset => (
              <button
                key={preset.id}
                type="button"
                className="frame-preset-row ui-pill"
                disabled={pending}
                data-testid={`frame-preset-${preset.id}`}
                onClick={() => onSelectPreset?.(preset)}
              >
                <Text className="frame-preset-name">{preset.label}</Text>
                <span className="frame-preset-size">{formatFrameDimensions(preset.w, preset.h)}</span>
              </button>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
