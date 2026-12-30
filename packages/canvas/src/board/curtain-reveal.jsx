// @ts-check
import React, { useEffect, useReducer, useRef } from 'react';
import { Button, Text } from '../ui/workspace-controls';
import { Glyph } from '../ui/icons';
import { MOTION_DURATION, MOTION_EASE, motion, useReducedMotion } from '../ui/motion';
import { AgentBoardSkeleton } from '../agents/agent-presence';
import {
  CURTAIN_PHASES,
  CURTAIN_REVEAL_DURATION_MS,
  CURTAIN_RETRY_DELAY_MS,
  createCurtainRevealState,
  reduceCurtainReveal,
  shouldShowCurtainOverlay,
} from './curtain-reveal-model.mjs';

/**
 * 驱动单个画板的幕布式揭幕生命周期（placeholder → url 静默挂载、首次 502/404 600ms 重试 1 次、220ms 淡出揭幕）。
 */
export function useCurtainReveal(/** @type {any} */ { board, frameStatus = null, loadError = null, onSilentRetry = null }) {
  const reduced = Boolean(useReducedMotion());
  const [state, dispatch] = useReducer(reduceCurtainReveal, board, createCurtainRevealState);
  const retryCbRef = useRef(onSilentRetry);
  retryCbRef.current = onSilentRetry;

  const boardRef = useRef(board);
  boardRef.current = board;
  const sourceKind = board?.source?.kind ?? 'placeholder';
  const agentStatus = board?.['x-agent-status'] ?? null;

  useEffect(() => {
    dispatch({ type: 'SYNC_BOARD', board: boardRef.current });
  }, [board?.id, sourceKind, agentStatus]);

  useEffect(() => {
    if (frameStatus === 'ready') {
      dispatch({ type: 'FRAME_READY' });
    } else if (frameStatus === 'failed') {
      dispatch({ type: 'FRAME_FAILED', loadError });
    }
  }, [frameStatus, loadError]);

  useEffect(() => {
    if (state.phase !== CURTAIN_PHASES.RETRYING) return undefined;
    const timer = setTimeout(() => {
      retryCbRef.current?.();
      dispatch({ type: 'RETRY_TIMER_FIRED' });
    }, CURTAIN_RETRY_DELAY_MS);
    return () => clearTimeout(timer);
  }, [state.phase]);

  useEffect(() => {
    if (state.phase !== CURTAIN_PHASES.REVEALING) return undefined;
    const delay = reduced ? Math.round(MOTION_DURATION.reduced * 1000) : CURTAIN_REVEAL_DURATION_MS;
    const timer = setTimeout(() => {
      dispatch({ type: 'REVEAL_COMPLETE' });
    }, delay);
    return () => clearTimeout(timer);
  }, [state.phase, reduced]);

  return state;
}

/**
 * 覆盖在真实 iframe 顶层的骨架脉冲幕布：加载期保持完全不透明，真页就绪后 220ms 平滑淡出揭幕。
 */
export function BoardCurtainOverlay(/** @type {any} */ { phase }) {
  const reduced = Boolean(useReducedMotion());
  if (!shouldShowCurtainOverlay(phase)) return null;
  const revealing = phase === CURTAIN_PHASES.REVEALING;
  const duration = reduced ? MOTION_DURATION.reduced : CURTAIN_REVEAL_DURATION_MS / 1000;
  return (
    <motion.div
      className="board-curtain-overlay"
      data-testid="board-curtain-overlay"
      data-curtain-phase={phase}
      aria-hidden={revealing || undefined}
      initial={false}
      animate={{ opacity: revealing ? 0 : 1 }}
      transition={{ duration, ease: /** @type {any} */ (MOTION_EASE.out) }}
    >
      <AgentBoardSkeleton />
    </motion.div>
  );
}

/**
 * 僵尸 building 中断恢复态轻提示层（对接 #226 `x-agent-status: 'interrupted'`）：
 * 不再永久转圈，提供一键「继续生成」唤醒当前场景热会话补完。
 */
export function BoardInterruptedOverlay(/** @type {any} */ { board, isPublicReview = false, resuming = false, onResume = null }) {
  const meta = board?.['x-agent-interrupted'] ?? null;
  const canResume = !isPublicReview && typeof onResume === 'function' && meta?.resumable !== false;
  const AnyGlyph = /** @type {any} */ (Glyph);
  const AnyText = /** @type {any} */ (Text);
  const AnyButton = /** @type {any} */ (Button);
  return (
    <section
      className="board-interrupted-overlay"
      data-testid="board-interrupted-overlay"
      role="status"
      aria-label={`${board?.title || '画板'} 生成已中断`}
    >
      <span className="board-interrupted-icon" aria-hidden="true">
        <AnyGlyph name="RotateCcw" size={18} />
      </span>
      <AnyText weight="semibold" size="sm">生成已中断</AnyText>
      <AnyText type="caption" color="secondary" className="board-interrupted-desc">
        上次会话提前结束，画板尚未完成点亮
      </AnyText>
      {canResume && (
        <AnyButton
          size="sm"
          variant="primary"
          className="nodrag"
          data-testid="board-resume-building"
          isLoading={resuming}
          onPointerDown={(/** @type {any} */ event) => event.stopPropagation()}
          onClick={(/** @type {any} */ event) => {
            event.stopPropagation();
            void onResume(board);
          }}
        >
          继续生成
        </AnyButton>
      )}
    </section>
  );
}
