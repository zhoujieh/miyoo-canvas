import React, { useEffect, useRef, useState } from 'react';
import { Button, LibraryEmptyState } from '../ui/controls';
import { Glyph } from '../ui/icons';
import { copyTextWithFallback } from '../ui/state-view-model.mjs';

export const EMPTY_SCENES_AI_PROMPT = '请先查看当前画布项目状态（miyoo_get_state），帮我创建首批左侧导航场景（nav: true）并按业务模块添加对应的核心页面画板（miyoo_upsert_board）。';
export const EMPTY_SCENES_COPY_RESET_MS = 1800;

/**
 * 左侧场景为空时在场景菜单面板内部展示的紧凑空态引导（直接基于 @astryxdesign/core EmptyState）。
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
  const timerRef = useRef(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(timerRef.current);
      timerRef.current = null;
    };
  }, []);

  async function handleCreateWithAi() {
    const didCopy = await copyTextWithFallback(EMPTY_SCENES_AI_PROMPT);
    if (!mountedRef.current) return;
    if (didCopy) {
      setCopied(true);
      clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setCopied(false);
      }, EMPTY_SCENES_COPY_RESET_MS);
      onNotify?.('已复制 AI 创建场景提示词');
    } else {
      onNotify?.('请复制提示词发给 AI：' + EMPTY_SCENES_AI_PROMPT);
    }
    if (hasConnectedAgent) {
      onOpenAgent?.();
    }
  }

  return (
    <div className="workspace-scene-empty-guide" data-testid="empty-scenes-guide">
      <LibraryEmptyState
        isCompact
        icon={<Glyph name="LayoutGrid" size={24} />}
        title="还没有场景"
        description={canEditCanvas ? '创建第一个场景以组织画板与流程' : '当前项目暂无可查看的场景'}
        actions={canEditCanvas ? (
          <>
            <Button
              variant="primary"
              size="sm"
              label="手动新建场景"
              data-testid="empty-scenes-manual-btn"
              onClick={() => { void onCreateScene?.(); }}
            />
            <Button
              variant="secondary"
              size="sm"
              label={copied ? '已复制提示词' : '用 AI 创建'}
              data-testid="empty-scenes-ai-btn"
              onClick={() => { void handleCreateWithAi(); }}
            />
          </>
        ) : undefined}
      />
    </div>
  );
}
