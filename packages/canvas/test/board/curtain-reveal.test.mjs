import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  CURTAIN_PHASES,
  CURTAIN_REVEAL_DURATION_MS,
  CURTAIN_RETRY_DELAY_MS,
  createCurtainRevealState,
  isBoardInterrupted,
  isBoardPlaceholderBuilding,
  isCurtainHoldingLoad,
  isRetryableCurtainFailure,
  reduceCurtainReveal,
  shouldShowCurtainOverlay,
} from '../../src/board/curtain-reveal-model.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

test('[业务] curtain-reveal-model：placeholder → url 保持幕布覆盖，真页就绪后进入 220ms 淡出揭幕', () => {
  const placeholderBoard = {
    id: 'b-checkout',
    title: '结算页',
    source: { kind: 'placeholder', reason: 'AI 生成中' },
    'x-agent-status': 'building',
  };
  assert.equal(isBoardPlaceholderBuilding(placeholderBoard), true);
  assert.equal(isBoardInterrupted(placeholderBoard), false);

  let state = createCurtainRevealState(placeholderBoard);
  assert.equal(state.phase, CURTAIN_PHASES.SKELETON);
  assert.equal(shouldShowCurtainOverlay(state.phase), true);

  // 切为真实 url，幕布继续覆盖在顶层、底层静默挂载真实 iframe
  const liveBoard = {
    id: 'b-checkout',
    title: '结算页',
    source: { kind: 'url', service: 'web', path: '/checkout' },
    'x-agent-status': 'ready',
  };
  state = reduceCurtainReveal(state, { type: 'SYNC_BOARD', board: liveBoard });
  assert.equal(state.phase, CURTAIN_PHASES.LOADING);
  assert.equal(isCurtainHoldingLoad(state.phase), true);
  assert.equal(shouldShowCurtainOverlay(state.phase), true);

  // 内桥就绪或 onLoad 后触发 220ms 淡出揭幕
  state = reduceCurtainReveal(state, { type: 'FRAME_READY' });
  assert.equal(state.phase, CURTAIN_PHASES.REVEALING);
  assert.equal(CURTAIN_REVEAL_DURATION_MS, 220);
  assert.equal(shouldShowCurtainOverlay(state.phase), true);

  // 220ms 淡出结束，幕布卸载露出真画面
  state = reduceCurtainReveal(state, { type: 'REVEAL_COMPLETE' });
  assert.equal(state.phase, CURTAIN_PHASES.REVEALED);
  assert.equal(shouldShowCurtainOverlay(state.phase), false);
});

test('[业务] curtain-reveal-model：首次编译空窗 502/404 在 600ms 后静默重试 1 次，二次失败才透出错误态', () => {
  assert.equal(CURTAIN_RETRY_DELAY_MS, 600);
  assert.equal(isRetryableCurtainFailure({ status: 502 }), true);
  assert.equal(isRetryableCurtainFailure({ status: 404 }), true);
  assert.equal(isRetryableCurtainFailure({ kind: 'upstream-down' }), true);
  assert.equal(isRetryableCurtainFailure({ status: 403, summary: 'Forbidden' }), false);

  let state = createCurtainRevealState({
    id: 'b-home',
    source: { kind: 'placeholder' },
    'x-agent-status': 'building',
  });
  state = reduceCurtainReveal(state, {
    type: 'SYNC_BOARD',
    board: { id: 'b-home', source: { kind: 'url', path: '/' }, 'x-agent-status': 'ready' },
  });
  assert.equal(state.phase, CURTAIN_PHASES.LOADING);

  // 首次 502 编译空窗 → 进入 600ms 静默等待重试，不暴露错误页
  state = reduceCurtainReveal(state, { type: 'FRAME_FAILED', loadError: { status: 502 } });
  assert.equal(state.phase, CURTAIN_PHASES.RETRYING);
  assert.equal(state.retryCount, 1);
  assert.equal(isCurtainHoldingLoad(state.phase), true);

  // 600ms 计时触发静默重试，回到 curtain-loading
  state = reduceCurtainReveal(state, { type: 'RETRY_TIMER_FIRED' });
  assert.equal(state.phase, CURTAIN_PHASES.LOADING);

  // 重试仍失败 → 退出幕布以展示正常失败诊断卡片
  state = reduceCurtainReveal(state, { type: 'FRAME_FAILED', loadError: { status: 502 } });
  assert.equal(state.phase, CURTAIN_PHASES.REVEALED);
  assert.equal(shouldShowCurtainOverlay(state.phase), false);
});

test('[业务] curtain-reveal-model：僵尸 building 中断态（interrupted）支持轻提示与一键继续生成恢复', async () => {
  const interruptedBoard = {
    id: 'b-zombie',
    title: '商品详情',
    source: { kind: 'placeholder', reason: '占位' },
    'x-agent-status': 'interrupted',
    'x-agent-interrupted': { resumable: true, reason: 'session_ended', agentId: 'orca-claude' },
  };
  assert.equal(isBoardInterrupted(interruptedBoard), true);
  assert.equal(isBoardPlaceholderBuilding(interruptedBoard), false);

  let state = createCurtainRevealState(interruptedBoard);
  assert.equal(state.phase, CURTAIN_PHASES.INTERRUPTED);
  assert.equal(shouldShowCurtainOverlay(state.phase), false);

  // 点击继续生成后，AI 重新将画板置为 building 骨架，随后点亮 url 走无白屏幕布揭幕
  state = reduceCurtainReveal(state, {
    type: 'SYNC_BOARD',
    board: { ...interruptedBoard, 'x-agent-status': 'building' },
  });
  assert.equal(state.phase, CURTAIN_PHASES.SKELETON);

  const { BoardCurtainOverlay, BoardInterruptedOverlay } = await loadBundledModule('src/board/curtain-reveal.jsx');
  const interruptedHtml = renderToStaticMarkup(React.createElement(BoardInterruptedOverlay, {
    board: interruptedBoard,
    isPublicReview: false,
    onResume: () => {},
  }));
  assert.match(interruptedHtml, /data-testid="board-interrupted-overlay"/);
  assert.match(interruptedHtml, /生成已中断/);
  assert.match(interruptedHtml, /data-testid="board-resume-building"/);
  assert.match(interruptedHtml, /继续生成/);

  // 公网评审模式不展示本地「继续生成」唤醒按钮
  const publicInterruptedHtml = renderToStaticMarkup(React.createElement(BoardInterruptedOverlay, {
    board: interruptedBoard,
    isPublicReview: true,
    onResume: () => {},
  }));
  assert.doesNotMatch(publicInterruptedHtml, /data-testid="board-resume-building"/);

  const curtainHtml = renderToStaticMarkup(React.createElement(BoardCurtainOverlay, {
    phase: CURTAIN_PHASES.LOADING,
  }));
  assert.match(curtainHtml, /data-testid="board-curtain-overlay"/);
  assert.match(curtainHtml, /data-curtain-phase="curtain-loading"/);
  assert.match(curtainHtml, /agent-board-skeleton/);
});
