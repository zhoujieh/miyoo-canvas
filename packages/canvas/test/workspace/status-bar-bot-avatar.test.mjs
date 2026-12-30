import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { mountHook } from '../helpers/react-hook-harness.mjs';

test('[组件] 状态栏 Bot 头像解析补齐项目 slug 前缀，Claude 保持品牌图标，且头像加载失败平滑回退首字母', async () => {
  const { ConnectionStatus, resolveAgentAvatarSrc } = await loadBundledModule('src/workspace/status-bar-connection.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const botId = '36ca9738-6d26-4889-b010-55084598b9a2';
  const expectedUrl = `/shop265/api/agents/bots/avatar?host=orca&id=${encodeURIComponent(botId)}`;

  assert.equal(
    resolveAgentAvatarSrc({ agentId: `bot:orca:${botId}`, name: 'WEGO' }, '/shop265/'),
    expectedUrl,
    '服务端未带 avatarUrl 时仍按 bot:orca:<id> 推导并补齐 /shop265 前缀',
  );
  assert.equal(
    resolveAgentAvatarSrc({
      agentId: `bot:orca:${botId}`,
      name: 'WEGO',
      avatarUrl: `/api/agents/bots/avatar?host=orca&id=${encodeURIComponent(botId)}`,
    }, '/shop265/'),
    expectedUrl,
    '服务端带相对 /api/... avatarUrl 时自动补齐 /shop265 前缀',
  );
  assert.equal(
    resolveAgentAvatarSrc({
      agentId: 'custom-1',
      kind: 'bot',
      botId,
      name: 'WEGO',
    }, '/shop265/'),
    expectedUrl,
    'kind=bot 且带 botId 时也自动推导并补齐 /shop265 前缀',
  );

  const claudeSrc = resolveAgentAvatarSrc({ agentId: 'claude-1', agentType: 'claude-code', name: 'Claude' }, '/shop265/');
  assert.match(claudeSrc, /^data:image\//, 'claude-code 仍保持 Claude 品牌图标');

  const botHook = mountHook(ConnectionStatus, [{
    connected: true,
    hasAgents: true,
    agents: [{
      agentId: `bot:orca:${botId}`,
      name: 'WEGO',
      avatarUrl: expectedUrl,
      status: 'idle',
    }],
    activeCount: 0,
  }]);
  const initialPopover = botHook.result.type(botHook.result.props);
  const initialTriggerMarkup = renderToStaticMarkup(initialPopover.props.children);
  const htmlExpectedUrl = expectedUrl.replaceAll('&', '&amp;');
  assert.match(initialTriggerMarkup, new RegExp(`src="${htmlExpectedUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));

  const findImg = node => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      for (const c of node) {
        const hit = findImg(c);
        if (hit) return hit;
      }
      return null;
    }
    if (node.type === 'img') return node;
    return findImg(node.props?.children);
  };
  const stackImg = findImg(initialPopover.props.children);
  assert.ok(stackImg && typeof stackImg.props.onError === 'function', '堆叠头像 img 应挂载 onError 兜底');
  stackImg.props.onError();
  botHook.render();
  const failedPopover = botHook.result.type(botHook.result.props);
  const failedTriggerMarkup = renderToStaticMarkup(failedPopover.props.children);
  assert.doesNotMatch(failedTriggerMarkup, /<img\b/, '头像加载失败后应移除裂图 img');
  assert.match(failedTriggerMarkup, /workspace-status-avatar-fallback">W<\/span>/, '头像加载失败后应平滑回退首字母圆圈');
  const failedContentMarkup = renderToStaticMarkup(failedPopover.props.content);
  assert.doesNotMatch(failedContentMarkup, /<img\b/, '弹窗列表中对应失败头像也同步降级为首字母');
  botHook.unmount();
});
