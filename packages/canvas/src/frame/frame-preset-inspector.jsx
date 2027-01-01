// @ts-check
import React, { useMemo } from 'react';
import { SlidingHighlightList } from '../ui/sliding-highlight';
import { buildFramePresetGroups, formatFrameDimensions } from './frame-preset-model.mjs';
import './frame-draw.css';

/**
 * 右侧新建 Frame 预设列表（按 `A` 进入 `mode === 'frame'` 时渲染，扁平双层列表无卡片套壳）
 * @param {{
 *   onSelectPreset?: ((preset: { id: string, label: string, w: number, h: number, category: string, device: string }) => void) | null,
 *   pending?: boolean,
 * }} props
 */
export function FramePresetInspector({ onSelectPreset = null, pending = false }) {
  const groups = useMemo(() => buildFramePresetGroups(), []);

  return (
    <SlidingHighlightList
      itemSelector=".frame-preset-row"
      pillClassName="ui-sliding-hover-pill--panel"
      className="frame-inspector"
      data-testid="frame-preset-inspector"
    >
      {groups.map(group => (
        <section key={group.id} className="frame-preset-group" data-testid={`frame-preset-group-${group.id}`} aria-label={group.label}>
          <h4 className="frame-preset-group-title">{group.label}</h4>
          <div className="frame-preset-rows" role="group" aria-label={group.label}>
            {group.presets.map(preset => (
              <button
                key={preset.id}
                type="button"
                className="frame-preset-row"
                disabled={pending}
                data-testid={`frame-preset-${preset.id}`}
                onClick={() => onSelectPreset?.(preset)}
              >
                <span className="frame-preset-name">{preset.label}</span>
                <span className="frame-preset-size">{formatFrameDimensions(preset.w, preset.h)}</span>
              </button>
            ))}
          </div>
        </section>
      ))}
    </SlidingHighlightList>
  );
}
