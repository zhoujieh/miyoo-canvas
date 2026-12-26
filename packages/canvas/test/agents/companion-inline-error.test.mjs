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
