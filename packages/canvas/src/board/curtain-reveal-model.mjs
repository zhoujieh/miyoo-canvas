// @ts-check
/**
 * 画板骨架切真页面「幕布式无白屏揭幕」与僵尸 building 中断恢复纯函数状态机。
 * - `placeholder / building` → `url` 切源瞬间保留骨架脉冲遮罩在顶层、底层静默挂载真实 iframe；
 * - 首次遇到 dev server 编译空窗（404/502/503/504 或上游暂不可达）在 600ms 后静默重试 1 次；
 * - 真实页面就绪后以 220ms 淡出揭幕真画面，杜绝白屏闪烁；
 * - 兼容 #226 僵尸 building 落盘的 `x-agent-status: 'interrupted'` 中断恢复态。
 */

import { isPlaceholderSurface } from './surface-drivers.mjs';

export const CURTAIN_RETRY_DELAY_MS = 600;
export const CURTAIN_REVEAL_DURATION_MS = 220;
export const CURTAIN_RETRYABLE_STATUSES = Object.freeze(new Set([404, 502, 503, 504]));

export const CURTAIN_PHASES = Object.freeze({
  SKELETON: 'skeleton',
  INTERRUPTED: 'interrupted',
  LOADING: 'curtain-loading',
  RETRYING: 'curtain-retrying',
  REVEALING: 'curtain-revealing',
  REVEALED: 'revealed',
});

export function isBoardInterrupted(/** @type {any} */ board) {
  return board?.['x-agent-status'] === 'interrupted';
}

export function isBoardPlaceholderBuilding(/** @type {any} */ board) {
  if (!board) return false;
  if (board['x-agent-status'] === 'interrupted') return false;
  if (board['x-agent-status'] === 'building') return true;
  return isPlaceholderSurface(board);
}

export function isRetryableCurtainFailure(/** @type {any} */ loadError = null) {
  if (!loadError) return true;
  const status = Number(loadError.status ?? loadError.httpStatus ?? loadError.statusCode);
  if (Number.isFinite(status) && CURTAIN_RETRYABLE_STATUSES.has(status)) return true;
  if (loadError.kind === 'upstream-down') return true;
  const text = `${loadError.summary ?? ''} ${loadError.message ?? ''} ${loadError.code ?? ''}`;
  return /\b(?:404|502|503|504|ECONNREFUSED|ECONNRESET|BAD_GATEWAY)\b/i.test(text);
}

export function createCurtainRevealState(/** @type {any} */ board = null) {
  const sourceKind = board?.source?.kind ?? 'placeholder';
  const agentStatus = board?.['x-agent-status'] ?? null;
  if (agentStatus === 'interrupted' && sourceKind !== 'url') {
    return {
      phase: CURTAIN_PHASES.INTERRUPTED,
      sourceKind,
      agentStatus,
      retryCount: 0,
      armedFromPlaceholder: true,
    };
  }
  if (agentStatus === 'building' || sourceKind === 'placeholder') {
    return {
      phase: CURTAIN_PHASES.SKELETON,
      sourceKind,
      agentStatus,
      retryCount: 0,
      armedFromPlaceholder: true,
    };
  }
  return {
    phase: CURTAIN_PHASES.REVEALED,
    sourceKind,
    agentStatus,
    retryCount: 0,
    armedFromPlaceholder: false,
  };
}

export function reduceCurtainReveal(/** @type {any} */ state, /** @type {any} */ event) {
  if (!state || !event || typeof event.type !== 'string') return state;

  switch (event.type) {
    case 'SYNC_BOARD': {
      const board = event.board ?? null;
      const nextKind = board?.source?.kind ?? 'placeholder';
      const nextStatus = board?.['x-agent-status'] ?? null;

      if (nextStatus === 'interrupted' && nextKind !== 'url') {
        if (state.phase === CURTAIN_PHASES.INTERRUPTED && state.sourceKind === nextKind && state.agentStatus === nextStatus) {
          return state;
        }
        return {
          phase: CURTAIN_PHASES.INTERRUPTED,
          sourceKind: nextKind,
          agentStatus: nextStatus,
          retryCount: 0,
          armedFromPlaceholder: true,
        };
      }

      if (nextStatus === 'building' || nextKind === 'placeholder') {
        if (state.phase === CURTAIN_PHASES.SKELETON && state.sourceKind === nextKind && state.agentStatus === nextStatus) {
          return state;
        }
        return {
          phase: CURTAIN_PHASES.SKELETON,
          sourceKind: nextKind,
          agentStatus: nextStatus,
          retryCount: 0,
          armedFromPlaceholder: true,
        };
      }

      const wasPlaceholderOrBuilding = state.phase === CURTAIN_PHASES.SKELETON
        || state.phase === CURTAIN_PHASES.INTERRUPTED
        || state.sourceKind === 'placeholder'
        || state.agentStatus === 'building';

      if (nextKind === 'url' && wasPlaceholderOrBuilding) {
        return {
          phase: CURTAIN_PHASES.LOADING,
          sourceKind: 'url',
          agentStatus: nextStatus,
          retryCount: 0,
          armedFromPlaceholder: true,
        };
      }

      if (state.sourceKind === nextKind && state.agentStatus === nextStatus) return state;
      return {
        ...state,
        sourceKind: nextKind,
        agentStatus: nextStatus,
      };
    }

    case 'FRAME_READY': {
      if (state.phase === CURTAIN_PHASES.LOADING || state.phase === CURTAIN_PHASES.RETRYING) {
        return { ...state, phase: CURTAIN_PHASES.REVEALING };
      }
      return state;
    }

    case 'FRAME_FAILED': {
      if (state.phase === CURTAIN_PHASES.LOADING) {
        if (state.retryCount < 1 && isRetryableCurtainFailure(event.loadError)) {
          return {
            ...state,
            phase: CURTAIN_PHASES.RETRYING,
            retryCount: state.retryCount + 1,
          };
        }
        return { ...state, phase: CURTAIN_PHASES.REVEALED, armedFromPlaceholder: false };
      }
      if (state.phase === CURTAIN_PHASES.RETRYING) {
        return { ...state, phase: CURTAIN_PHASES.REVEALED, armedFromPlaceholder: false };
      }
      return state;
    }

    case 'RETRY_TIMER_FIRED': {
      if (state.phase !== CURTAIN_PHASES.RETRYING) return state;
      return { ...state, phase: CURTAIN_PHASES.LOADING };
    }

    case 'REVEAL_COMPLETE': {
      if (state.phase !== CURTAIN_PHASES.REVEALING) return state;
      return { ...state, phase: CURTAIN_PHASES.REVEALED, armedFromPlaceholder: false };
    }

    case 'RESET':
      return createCurtainRevealState(event.board ?? null);

    default:
      return state;
  }
}

export function shouldShowCurtainOverlay(/** @type {any} */ phase) {
  return phase === CURTAIN_PHASES.SKELETON
    || phase === CURTAIN_PHASES.LOADING
    || phase === CURTAIN_PHASES.RETRYING
    || phase === CURTAIN_PHASES.REVEALING;
}

export function isCurtainHoldingLoad(/** @type {any} */ phase) {
  return phase === CURTAIN_PHASES.LOADING || phase === CURTAIN_PHASES.RETRYING;
}
