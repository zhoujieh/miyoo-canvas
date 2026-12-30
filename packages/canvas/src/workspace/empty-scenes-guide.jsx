// @ts-check
import React from 'react';
import { Button as RawButton, LibraryEmptyState } from '../ui/workspace-controls';
import { Glyph as RawGlyph } from '../ui/icons';

const Button = /** @type {import('react').ComponentType<any>} */ (RawButton);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);

/**
 * 左侧场景为空时在场景菜单面板内部展示的紧凑空态引导（直接基于 @astryxdesign/core EmptyState）。
 * AI 创建场景已统一由画布中央随行 MiYoo AI 入口承接，左侧仅保留简洁的手动新建场景按钮；公网只读模式隐藏写操作。
 * @param {{ canEditCanvas?: boolean, onCreateScene?: (() => any) | null }} props
 */
export function EmptyScenesGuide({
  canEditCanvas = false,
  onCreateScene,
}) {
  return (
    <div className="workspace-scene-empty-guide" data-testid="empty-scenes-guide">
      <LibraryEmptyState
        isCompact
        icon={<Glyph name="LayoutGrid" size={24} />}
        title="还没有场景"
        description={canEditCanvas ? '创建第一个场景，或在画布中央直接对 MiYoo AI 说出需求' : '当前项目暂无可查看的场景'}
        actions={canEditCanvas ? (
          <Button
            variant="primary"
            size="sm"
            label="手动新建场景"
            data-testid="empty-scenes-manual-btn"
            onClick={() => { void onCreateScene?.(); }}
          />
        ) : undefined}
      />
    </div>
  );
}
