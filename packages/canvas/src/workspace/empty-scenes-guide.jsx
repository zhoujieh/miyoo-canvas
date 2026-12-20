import React, { useState } from 'react';
import { Button, HStack, LibraryEmptyState } from '../ui/controls';
import { Glyph } from '../ui/icons';

export const EMPTY_SCENES_AI_PROMPT = '请先查看当前画布项目状态（miyoo_get_state），帮我创建首批左侧导航场景（nav: true）并按业务模块添加对应的核心页面画板（miyoo_upsert_board）。';

/**
 * 左侧场景全部删空时的主画布空态引导（直接基于 @astryxdesign/core EmptyState）。
 * 公网只读模式下隐藏写操作与 AI 入口，仅保留静态提示。
 */
export function EmptyScenesGuide({
  canEditCanvas = false,
  hasConnectedAgent = false,
  onCreateScene,
  onNotify,
  onOpenAgent,
}) {
  const [copied, setCopied] = useState(false);

  async function handleCreateWithAi() {
    let didCopy = false;
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(EMPTY_SCENES_AI_PROMPT);
        didCopy = true;
      }
    } catch {
      didCopy = false;
    }
    if (didCopy) {
      setCopied(true);
      onNotify?.('已复制 AI 创建场景提示词');
    } else {
      onNotify?.('请复制提示词发给 AI：' + EMPTY_SCENES_AI_PROMPT);
    }
    if (hasConnectedAgent) {
      onOpenAgent?.();
    }
  }

  return (
    <div className="workspace-empty-scenes-guide" data-testid="empty-scenes-guide">
      <LibraryEmptyState
        icon={<Glyph name="LayoutGrid" size={28} />}
        title="还没有场景"
        description={canEditCanvas ? '创建第一个场景以组织画板与流程' : '当前项目暂无可查看的场景'}
        actions={canEditCanvas ? (
          <HStack gap={1} align="center" justify="center">
            <Button
              variant="secondary"
              data-testid="empty-scenes-ai-btn"
              onClick={() => { void handleCreateWithAi(); }}
            >
              {copied ? '已复制提示词' : '用 AI 创建'}
            </Button>
            <Button
              variant="primary"
              data-testid="empty-scenes-manual-btn"
              onClick={() => { void onCreateScene?.(); }}
            >
              手动新建场景
            </Button>
          </HStack>
        ) : undefined}
      />
    </div>
  );
}
