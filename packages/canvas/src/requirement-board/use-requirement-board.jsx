// @ts-check
import { useCallback, useEffect, useState } from 'react';
import { createEmptyMetricsDoc } from '@miyoo/schema/requirement-board';
import { sseTopicHub } from '../canvas/canvas-data';
import { requestJsonResponse } from '../lib/request-json.mjs';
import {
  hasRequirementBoardContent,
  readRequirementBoardHidden,
  writeRequirementBoardHidden,
} from './requirement-board-model.mjs';

/**
 * 需求看板状态与实时同步 Hook：
 * - 拉取 GET /api/requirement-board；
 * - 监听 SSE `requirement-board` 事件键自动无感刷新；
 * - 本地模式按项目记忆用户是否隐藏左栏入口，支持右键隐藏与「+ 新建」菜单恢复。
 * @param {{
 *   projectSlug?: string,
 *   storage?: Storage | null,
 *   eventKey?: number,
 *   isPublicReview?: boolean,
 *   topicHub?: any,
 * }} [options]
 */
export function useRequirementBoard({
  projectSlug = 'default',
  storage = null,
  eventKey = 0,
  topicHub = sseTopicHub,
} = {}) {
  const [board, setBoard] = useState(/** @type {any} */ (null));
  const [metrics, setMetrics] = useState(/** @type {() => any} */ (createEmptyMetricsDoc));
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [hidden, setHiddenState] = useState(() => readRequirementBoardHidden(storage, projectSlug));

  useEffect(() => {
    setHiddenState(readRequirementBoardHidden(storage, projectSlug));
  }, [storage, projectSlug]);

  const refresh = useCallback(async () => {
    try {
      const { ok, payload } = await requestJsonResponse('/api/requirement-board');
      if (!ok) {
        setError(payload?.message || '读取需求看板失败');
        return;
      }
      setBoard(payload?.board ?? null);
      setMetrics(payload?.metrics ?? createEmptyMetricsDoc());
      setError('');
    } catch {
      setError('无法连接需求看板接口');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh, eventKey, projectSlug]);

  useEffect(() => {
    if (!topicHub?.subscribe) return undefined;
    return topicHub.subscribe('requirement-board', () => {
      void refresh();
    });
  }, [topicHub, refresh]);

  const setHidden = useCallback((/** @type {boolean} */ nextHidden) => {
    const value = Boolean(nextHidden);
    setHiddenState(value);
    writeRequirementBoardHidden(storage, projectSlug, value);
  }, [storage, projectSlug]);

  const hasContent = hasRequirementBoardContent(board, metrics);

  return {
    board,
    metrics,
    loading,
    error,
    hidden,
    hasContent,
    refresh,
    setHidden,
  };
}
