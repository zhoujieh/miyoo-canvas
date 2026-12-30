import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { createCompanionStreamStore } from '../../src/agents/companion-stream-store.mjs';

test('[业务] companion-inline-error：会话卡就地错误提示带重试/刷新页面/关闭按钮，且已验收条目不再显示在改动列表', async () => {
  const { CompanionSessionCard } = await loadBundledModule('src/agents/companion-session-card.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const store = createCompanionStreamStore();
  store.upsertSceneTurns('scene-err', [{
    turnId: 'turn-1',
    status: 'replied',
    replyExcerpt: '已完成修改',
    createdAt: '2026-12-25T10:00:00.000Z',
  }]);

  const html = renderToStaticMarkup(React.createElement(CompanionSessionCard, {
    sceneId: 'scene-err',
    store,
    focusItems: [
      { id: 'it-verified', status: 'verified', turnId: 'turn-1' },
      { id: 'it-done', status: 'done', turnId: 'turn-1' },
    ],
    changeItems: [
      { id: 'it-verified', status: 'verified', turnId: 'turn-1' },
      { id: 'it-done', status: 'done', turnId: 'turn-1' },
    ],
    onSendFollowUp: () => {},
    onVerifyItem: () => true,
    submitError: '可信画布页面令牌已过期，请重试或刷新页面',
    submitErrorCode: 'PAGE_TOKEN_INVALID',
    onRetrySubmit: () => {},
    onClearSubmitError: () => {},
  }));

  assert.match(html, /data-testid="companion-inline-error"/);
  assert.match(html, /data-testid="companion-inline-error-retry"/);
  assert.match(html, /data-testid="companion-inline-error-refresh"/);
  assert.match(html, /data-testid="companion-inline-error-dismiss"/);
  assert.doesNotMatch(html, /data-change-item-id="it-verified"/, '已验收条目不得再残留于会话卡');
  assert.match(html, /data-change-item-id="it-done"/);
});

test('[业务] companion-session-card：气泡展开定位严格优先验收条并避开底部追问框，非待验收态保持中性', async () => {
  const {
    computeScrollTopForTarget,
    resolveCompanionFocusScrollTarget,
  } = await loadBundledModule('src/agents/companion-session-card-model.mjs');
  const { ChangeItemActionRow } = await loadBundledModule('src/agents/companion-inline-error.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  // 1) 优先级：具体待验收条 > 轮次待验收条 > 任意改动条 > 整轮块
  const verifyRow = { id: 'verify-row' };
  const turnVerifyRow = { id: 'turn-verify-row' };
  const anyRow = { id: 'any-row' };
  const turnBlock = { id: 'turn-block' };
  const makeContainer = (map) => ({ querySelector: sel => map[sel] ?? null });

  assert.deepEqual(
    resolveCompanionFocusScrollTarget(
      makeContainer({
        '[data-change-item-id="item-1"][data-status="done"], [data-change-item-id="item-1"][data-status="replied"]': verifyRow,
        '#turn-t1 .csc-change-row[data-status="done"], #turn-t1 .csc-change-row[data-status="replied"]': turnVerifyRow,
        '#turn-t1': turnBlock,
      }),
      { focusTurnId: 't1', focusItemIds: ['item-1'] },
    ),
    { element: verifyRow, kind: 'verify-row' },
  );
  assert.deepEqual(
    resolveCompanionFocusScrollTarget(
      makeContainer({
        '#turn-t1 .csc-change-row[data-status="done"], #turn-t1 .csc-change-row[data-status="replied"]': turnVerifyRow,
        '#turn-t1': turnBlock,
      }),
      { focusTurnId: 't1', focusItemIds: ['item-missing'] },
    ),
    { element: turnVerifyRow, kind: 'verify-row' },
  );
  assert.deepEqual(
    resolveCompanionFocusScrollTarget(
      makeContainer({
        '[data-change-item-id="item-2"]': anyRow,
        '#turn-t2': turnBlock,
      }),
      { focusTurnId: 't2', focusItemIds: ['item-2'] },
    ),
    { element: anyRow, kind: 'change-row' },
  );
  assert.deepEqual(
    resolveCompanionFocusScrollTarget(
      makeContainer({ '#turn-t3': turnBlock }),
      { focusTurnId: 't3', focusItemIds: [] },
    ),
    { element: turnBlock, kind: 'turn' },
  );
  assert.equal(resolveCompanionFocusScrollTarget(makeContainer({}), { focusTurnId: 'missing', focusItemIds: ['missing'] }), null);

  // 2) getBoundingClientRect() 差值定位，并扣除底部 .csc-footer 高度避免被追问框遮挡
  const scrollContainer = {
    scrollTop: 100,
    scrollHeight: 2000,
    clientHeight: 500,
    getBoundingClientRect: () => ({ top: 40, height: 500 }),
    querySelector: sel => (sel === '.csc-footer' ? { getBoundingClientRect: () => ({ height: 100 }) } : null),
  };
  const targetEl = { getBoundingClientRect: () => ({ top: 840, height: 44 }) };
  // targetTopInContent = 100 + (840 - 40) = 900
  // visibleHeight = 500 - 100 = 400, idealOffset = (400 - 44) / 2 = 178 -> scrollTop = 722
  assert.equal(computeScrollTopForTarget(scrollContainer, targetEl), 722);

  // 3) 待验收态带 warning，非待验收态（pending/notified/orphaned）保持 neutral
  const doneHtml = renderToStaticMarkup(React.createElement(ChangeItemActionRow, {
    item: { id: 'it-done', status: 'done' },
    onVerifyItem: () => true,
  }));
  assert.match(doneHtml, /data-tone="warning"/);
  const repliedHtml = renderToStaticMarkup(React.createElement(ChangeItemActionRow, {
    item: { id: 'it-replied', status: 'replied' },
    onVerifyItem: () => true,
  }));
  assert.match(repliedHtml, /data-tone="warning"/);
  const pendingHtml = renderToStaticMarkup(React.createElement(ChangeItemActionRow, {
    item: { id: 'it-pending', status: 'pending' },
    onVerifyItem: () => true,
    onDismissItem: () => true,
  }));
  assert.match(pendingHtml, /data-tone="neutral"/);
  const orphanHtml = renderToStaticMarkup(React.createElement(ChangeItemActionRow, {
    item: { id: 'it-orphan', status: 'unknown' },
    onDismissItem: () => true,
  }));
  assert.match(orphanHtml, /data-tone="neutral"/);
});

test('[业务] companion-session-card：preloadCompanionSessionCard 幂等复用并配合 shouldWaitForPinPrewarm 门控首次 hover 展开', async () => {
  const entryViews = await loadBundledModule('src/agents/companion-entry-views.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  assert.equal(typeof entryViews.preloadCompanionSessionCard, 'function');
  assert.equal(typeof entryViews.isCompanionSessionCardLoaded, 'function');
  assert.equal(entryViews.isCompanionSessionCardLoaded(), false);
  const firstPreload = entryViews.preloadCompanionSessionCard();
  const secondPreload = entryViews.preloadCompanionSessionCard();
  assert.equal(firstPreload, secondPreload, '并发预热应复用同一个 Promise');
  await firstPreload;
  assert.equal(entryViews.isCompanionSessionCardLoaded(), true);

  const { shouldWaitForPinPrewarm } = await loadBundledModule('src/agents/use-companion-workspace-pins.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  assert.equal(shouldWaitForPinPrewarm({ openSessionCard: false, hasPrewarmPromise: true, cardLoaded: false, existingTurns: [] }), false);
  assert.equal(shouldWaitForPinPrewarm({ openSessionCard: true, hasPrewarmPromise: false, cardLoaded: false, existingTurns: [] }), false);
  assert.equal(shouldWaitForPinPrewarm({ openSessionCard: true, hasPrewarmPromise: true, cardLoaded: false, existingTurns: [{ turnId: 't1' }] }), true);
  assert.equal(shouldWaitForPinPrewarm({ openSessionCard: true, hasPrewarmPromise: true, cardLoaded: true, existingTurns: [] }), true);
  assert.equal(shouldWaitForPinPrewarm({ openSessionCard: true, hasPrewarmPromise: true, cardLoaded: true, existingTurns: [{ turnId: 't1' }], pin: { turnId: 't2' } }), true);
  assert.equal(shouldWaitForPinPrewarm({ openSessionCard: true, hasPrewarmPromise: true, cardLoaded: true, existingTurns: [{ turnId: 't1', anchorId: 'a1' }], pin: { turnId: 't1', anchorId: 'a2' } }), true);
  assert.equal(shouldWaitForPinPrewarm({ openSessionCard: true, hasPrewarmPromise: true, cardLoaded: true, existingTurns: [{ turnId: 't1', anchorId: 'a1' }], pin: { turnId: 't1', anchorId: 'a1' } }), false);
});

test('[业务] ChangeItemActionRow 与 dismissCompanionItem：acked prompt 显示「终止并清除」，走 forceDismissItems 且失败显式透出错误', async () => {
  const {
    ChangeItemActionRow,
    dismissCompanionItem,
  } = await loadBundledModule('src/agents/companion-inline-error.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  // 1) acked / notified 态渲染「终止并清除」，pending 态渲染「清除」
  const ackedHtml = renderToStaticMarkup(React.createElement(ChangeItemActionRow, {
    item: { id: 'prompt:acked-1', kind: 'prompt', status: 'acked', unifiedState: 'processing' },
    onDismissItem: () => true,
  }));
  assert.match(ackedHtml, /data-testid="companion-dismiss-item"/);
  assert.match(ackedHtml, /终止并清除/);

  const pendingHtml = renderToStaticMarkup(React.createElement(ChangeItemActionRow, {
    item: { id: 'prompt:pending-1', kind: 'prompt', status: 'pending' },
    onDismissItem: () => true,
  }));
  assert.match(pendingHtml, /data-testid="companion-dismiss-item"/);
  assert.doesNotMatch(pendingHtml, /终止并清除/);
  assert.match(pendingHtml, /清除/);

  // 2) acked prompt 成功路径：调用 forceDismissItems 而不调用 onFallbackVerify，并自动收起气泡
  let fallbackCalled = 0;
  let forceDismissCalls = [];
  let pinDismissed = 0;
  const okRes = await dismissCompanionItem(
    { id: 'prompt:acked-1', kind: 'prompt', status: 'acked', activeBatchId: 'batch-1' },
    {
      changeSheet: {
        forceDismissItems: async (ids) => { forceDismissCalls.push(ids); return true; },
        getLastError: () => '',
      },
      shouldDismissAfterVerify: () => true,
      onDismissPin: () => { pinDismissed += 1; },
      onFallbackVerify: async () => { fallbackCalled += 1; return true; },
    },
  );
  assert.equal(okRes, true);
  assert.deepEqual(forceDismissCalls, [['prompt:acked-1']]);
  assert.equal(fallbackCalled, 0);
  assert.equal(pinDismissed, 1);

  // 3) acked prompt 失败路径：返回 false、不收起气泡、且通过 showTransientStatus 显式透出错误
  let transientMessages = [];
  let pinDismissedOnFail = 0;
  const failRes = await dismissCompanionItem(
    { id: 'prompt:acked-2', kind: 'prompt', status: 'acked', activeBatchId: 'batch-2' },
    {
      changeSheet: {
        forceDismissItems: async () => false,
        getLastError: () => 'ETAG_CONFLICT: 文件已变更',
      },
      shouldDismissAfterVerify: () => true,
      onDismissPin: () => { pinDismissedOnFail += 1; },
      onFallbackVerify: async () => { fallbackCalled += 1; return true; },
      showTransientStatus: (msg) => { transientMessages.push(msg); },
      getLastError: () => 'ETAG_CONFLICT: 文件已变更',
    },
  );
  assert.equal(failRes, false);
  assert.equal(fallbackCalled, 0);
  assert.equal(pinDismissedOnFail, 0);
  assert.deepEqual(transientMessages, ['ETAG_CONFLICT: 文件已变更']);
});
