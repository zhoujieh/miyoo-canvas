// @ts-check
import React from 'react';
import { Button as RawButton } from '../ui/controls';
import { Glyph as RawGlyph } from '../ui/icons';
import { COMPONENT_LIBRARY_PROMPTS } from './component-library-model.mjs';

const Button = /** @type {import('react').ComponentType<any>} */ (RawButton);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);

/**
 * 组件库空态引导：扁平留白风格，提供 2 个快捷指令直接走底部 PaneCompanionDock 发给 Agent。
 * @param {{
 *   isPublicReview?: boolean,
 *   canCollaborateAgent?: boolean,
 *   hasDock?: boolean,
 *   onQuickPrompt?: ((prompt: string) => void) | null,
 * }} props
 */
export function ComponentLibraryEmpty({
  isPublicReview = false,
  canCollaborateAgent = false,
  hasDock = false,
  onQuickPrompt = null,
}) {
  const showActions = !isPublicReview && canCollaborateAgent && typeof onQuickPrompt === 'function';
  return (
    <div
      className={['comp-lib-empty', !hasDock && 'comp-lib-empty--no-dock'].filter(Boolean).join(' ')}
      data-testid="component-library-empty"
    >
      <div className="comp-lib-empty-stage">
        <div className="comp-lib-empty-icon" aria-hidden="true">
          <Glyph name="Component" size={20} />
        </div>
        <h3 className="comp-lib-empty-title">暂无组件库</h3>
        <p className="comp-lib-empty-desc">
          {isPublicReview
            ? '暂未发布组件库'
            : '可直接同步或绑定项目组件库'}
        </p>
        {showActions && (
          <div className="comp-lib-empty-actions">
            <Button
              size="sm"
              variant="primary"
              data-testid="comp-lib-empty-sync-btn"
              label="同步组件库"
              icon={<Glyph name="Sparkles" size={14} />}
              onClick={() => onQuickPrompt?.(COMPONENT_LIBRARY_PROMPTS.syncLatest)}
            />
            <Button
              size="sm"
              variant="secondary"
              data-testid="comp-lib-empty-bind-btn"
              label="绑定源码仓"
              icon={<Glyph name="FolderOpen" size={14} />}
              onClick={() => onQuickPrompt?.(COMPONENT_LIBRARY_PROMPTS.bindRepo)}
            />
          </div>
        )}
      </div>
    </div>
  );
}
