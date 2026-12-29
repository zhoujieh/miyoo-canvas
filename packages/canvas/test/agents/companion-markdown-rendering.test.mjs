import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { createCompanionStreamStore } from '../../src/agents/companion-stream-store.mjs';

test('[业务] companion-session-card (#330)：多行 Markdown 渲染真实列表/加粗/行内代码，助手不套多余气泡且用户 metadata 挂在气泡上', async () => {
  const { resolveTurnPresentation, extractAssistantMessageText } = await loadBundledModule('src/agents/companion-session-card-model.mjs', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { CompanionSessionTurnsView } = await loadBundledModule('src/agents/companion-session-card-views.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const mdText = '已收口如下：\n\n- **保留换行**：支持 `code`\n- 第二条列表项';
  const turnWithMd = {
    turnId: 'turn_md_view',
    status: 'replied',
    replyExcerpt: '已收口如下： - 保留换行：支持 code - 第二条列表项',
    messages: [
      { id: 'u1', role: 'user', kind: 'message', text: '请整理成列表' },
      { id: 'a1', role: 'assistant', kind: 'message', text: mdText },
      { id: 't1', role: 'assistant', kind: 'tool_call', name: 'read_file', text: 'file.mjs' },
    ],
    createdAt: '2026-12-29T00:00:00.000Z',
  };

  assert.equal(extractAssistantMessageText(turnWithMd), mdText);
  const pres = resolveTurnPresentation(turnWithMd, null);
  assert.equal(pres.assistantText, mdText, '终态优先取 turn.messages 完整多行正文');

  const legacyTurn = {
    turnId: 'turn_legacy',
    status: 'replied',
    replyExcerpt: '旧数据单行回退',
    messages: [{ id: 'u1', role: 'user', kind: 'message', text: '老问题' }],
  };
  assert.equal(resolveTurnPresentation(legacyTurn, null).assistantText, '旧数据单行回退', '无 assistant message 时平滑回退 replyExcerpt');

  const html = renderToStaticMarkup(React.createElement(CompanionSessionTurnsView, {
    turns: [turnWithMd],
    sceneId: 'scene-md',
    focusTurnId: null,
    streamingByTurn: {},
    itemsByTurnId: new Map(),
    initialStreamingTurnIds: new Set(),
    fallbackFocusItems: [],
    visibleAsks: [],
    store: createCompanionStreamStore(),
  }));

  assert.match(html, /<ul[^>]*>[\s\S]*?<li[^>]*>[\s\S]*?<strong[^>]*>保留换行<\/strong>[\s\S]*?<code[^>]*>code<\/code>[\s\S]*?<\/li>/, '多行 Markdown 须渲染真实 ul/li/strong/code');
  assert.match(html, /class="csc-assistant-body" data-bubble-tone="assistant"/, '助手正文须直接放在 csc-assistant-body 中而非多层 ghost bubble');
  assert.doesNotMatch(html, /data-bubble-tone="assistant"[^>]*>[\s\S]*astryx-chat-message-bubble/, '助手正文不得套多余 ChatMessageBubble');
  assert.match(html, /data-bubble-tone="user"/);
});
