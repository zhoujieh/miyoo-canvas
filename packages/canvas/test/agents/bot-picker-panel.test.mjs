import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  BOT_PICKER_PREF_KEY,
  buildSelectBotPayload,
  loadSelectedBotPreference,
  normalizeBotDescriptors,
  normalizeFetchBotsResult,
  resolveBotScopeKey,
  resolveBotStatusMeta,
  resolveSelectedBotId,
  resolveServerBotId,
  sanitizeBotAvatarUrl,
  saveSelectedBotPreference,
} from '../../src/agents/agent-launch-model.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

function memoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); },
  };
}

const SAMPLE_BOTS = [
  {
    id: 'bot-design',
    host: 'custom-hub',
    name: '设计助手',
    avatarUrl: '/api/bots/avatar?id=bot-design',
    description: '负责视觉与交互评审',
    status: 'online',
    targetAddress: 'hub://bots/design',
  },
  {
    id: 'bot-qa',
    host: 'generic-runner',
    name: 'QA Bot',
    avatarUrl: '',
    description: '回归检查与边界提示',
    status: 'busy',
    targetAddress: 'runner://bots/qa',
  },
  {
    id: 'bot-unsafe',
    host: 'generic-runner',
    name: 'Fallback Bot',
    avatarUrl: 'javascript:alert(1)',
    description: '头像地址非法时退回首字母',
    status: 'offline',
    targetAddress: 'runner://bots/fallback',
  },
];

const BASE_LAUNCH_STATE = {
  available: true,
  defaultAgentId: 'codex',
  agents: [
    { id: 'codex', name: 'Codex', isDefault: true },
    { id: 'claude', name: 'Claude', isDefault: false },
  ],
  modelsByAgent: {
    codex: [{ id: 'gpt-5', label: 'GPT-5', isDefault: true, efforts: [{ value: 'high', label: 'High' }] }],
  },
  modelsLoadingByAgent: {},
  modelsErrorByAgent: {},
  launching: false,
  ensureModels: async () => [],
  launchSession: async () => ({ ok: true }),
};

test('[纯函数] #233 BotDescriptor 规整、头像地址安全校验、状态映射与按项目/场景偏好持久化', () => {
  assert.equal(sanitizeBotAvatarUrl('/api/bots/avatar?id=1', '/'), '/api/bots/avatar?id=1');
  assert.equal(sanitizeBotAvatarUrl('/api/agents/bots/avatar?id=1', '/my-proj/'), '/my-proj/api/agents/bots/avatar?id=1');
  assert.equal(sanitizeBotAvatarUrl('/my-proj/api/agents/bots/avatar?id=1', '/my-proj/'), '/my-proj/api/agents/bots/avatar?id=1');
  assert.equal(sanitizeBotAvatarUrl('https://example.com/bot.png'), 'https://example.com/bot.png');
  assert.equal(sanitizeBotAvatarUrl('data:image/png;base64,iVBORw0KGgo='), 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(sanitizeBotAvatarUrl('//evil.example/a.png'), null);
  assert.equal(sanitizeBotAvatarUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeBotAvatarUrl('data:image/svg+xml;base64,PHN2Zz4='), null);
  assert.equal(sanitizeBotAvatarUrl('   '), null);

  assert.deepEqual(resolveBotStatusMeta('available'), { status: 'available', variant: 'success', label: '在线' });
  assert.deepEqual(resolveBotStatusMeta('online'), { status: 'online', variant: 'success', label: '在线' });
  assert.deepEqual(resolveBotStatusMeta('busy'), { status: 'busy', variant: 'accent', label: '忙碌' });
  assert.deepEqual(resolveBotStatusMeta('away'), { status: 'away', variant: 'warning', label: '离开' });
  assert.deepEqual(resolveBotStatusMeta('error'), { status: 'error', variant: 'error', label: '异常' });
  assert.deepEqual(resolveBotStatusMeta('unknown-state'), { status: 'offline', variant: 'neutral', label: '未知' });

  const normalized = normalizeBotDescriptors([
    ...SAMPLE_BOTS,
    SAMPLE_BOTS[0],
    { id: '  ', name: 'Ignored' },
    null,
  ], { pathname: '/demo-slug/' });
  assert.equal(normalized.length, 3, '应过滤空 id / 非对象并按 id 去重');
  assert.equal(normalized[0].avatarUrl, '/demo-slug/api/bots/avatar?id=bot-design');
  assert.equal(normalized[0].initial, '设');
  assert.equal(normalized[0].raw, SAMPLE_BOTS[0]);
  assert.equal(normalized[1].avatarUrl, null);
  assert.equal(normalized[1].initial, 'Q');
  assert.equal(normalized[2].avatarUrl, null, '非法协议头像地址必须被过滤以退回首字母');
  assert.equal(normalized[2].initial, 'F');

  const store = memoryStorage();
  const scopeA = resolveBotScopeKey('proj-1', 'grp-home');
  const scopeB = resolveBotScopeKey('proj-1', ':overview');
  assert.equal(scopeA, 'proj-1::grp-home');
  assert.equal(scopeB, 'proj-1:::project');

  saveSelectedBotPreference(store, scopeA, 'bot-qa');
  saveSelectedBotPreference(store, scopeB, 'bot-design');
  assert.equal(loadSelectedBotPreference(store, scopeA), 'bot-qa');
  assert.equal(loadSelectedBotPreference(store, scopeB), 'bot-design');
  assert.equal(resolveSelectedBotId(normalized, 'bot-unsafe', 'bot-qa', 'bot-design'), 'bot-unsafe', '受控 selectedBotId 优先级最高');
  assert.equal(resolveSelectedBotId(normalized, null, 'bot-qa', 'bot-design'), 'bot-qa', '未传受控值时回退到场景记忆');
  assert.equal(resolveSelectedBotId(normalized, null, null, 'bot-design'), 'bot-design', '本地无记忆时回退到服务端默认 Bot');
  assert.equal(resolveSelectedBotId(normalized, 'missing', 'missing', 'missing'), null);

  const fetched = normalizeFetchBotsResult({
    ok: true,
    bots: SAMPLE_BOTS,
    selectedBot: { botId: 'bot-design' },
    sceneBots: { 'grp-pay': { botId: 'bot-qa' } },
  });
  assert.equal(resolveServerBotId({ ...fetched, groupId: 'grp-pay' }), 'bot-qa');
  assert.equal(resolveServerBotId({ ...fetched, groupId: 'grp-other' }), 'bot-design');
  assert.deepEqual(normalizeFetchBotsResult({ ok: false, bots: SAMPLE_BOTS }), { bots: [], selectedBot: null, sceneBots: null });
  assert.deepEqual(buildSelectBotPayload(normalized[0], 'grp-pay'), {
    host: 'custom-hub',
    botId: 'bot-design',
    targetAddress: 'hub://bots/design',
    groupId: 'grp-pay',
  });

  store.setItem(BOT_PICKER_PREF_KEY, '{broken');
  assert.equal(loadSelectedBotPreference(store, scopeA), null);
});

test('[SSR] #233 有可用 Bot 时左侧栏最顶部固定 Bot 入口并默认激活，右侧渲染头像/首字母兜底/简介/状态点/选中态', async () => {
  const { AgentPickerPanel } = await loadBundledModule('src/agents/agent-picker-popover.jsx', { shimReactDom: true });

  const html = renderToStaticMarkup(React.createElement(AgentPickerPanel, {
    view: 'create',
    launchState: BASE_LAUNCH_STATE,
    agents: [{ agentId: 's-1', name: 'Codex', canWake: true }],
    bots: SAMPLE_BOTS,
    selectedBotId: 'bot-design',
    confirmLabel: '新建会话',
    onConfirmLaunch: async () => ({ ok: true }),
    onViewChange: () => {},
  }));

  const botTabIdx = html.indexOf('data-testid="agent-picker-bot-tab"');
  const backIdx = html.indexOf('data-testid="agent-picker-switch-sessions"');
  const providerIdx = html.indexOf('data-testid="agent-launch-provider"');
  assert.ok(botTabIdx > 0, '应渲染固定 Bot 入口');
  assert.ok(backIdx > botTabIdx, 'Bot 入口必须位于左侧栏最顶部（返回会话按钮之上）');
  assert.ok(providerIdx > backIdx, '编码 Agent 图标应位于 Bot 入口与返回按钮下方');
  assert.match(html, /data-testid="agent-picker-bot-tab"[^>]*data-selected="true"/);
  assert.match(html, /aria-selected="true"[^>]*aria-label="Bot"|aria-label="Bot"[^>]*aria-selected="true"/);

  assert.match(html, /data-testid="agent-bot-list"/);
  assert.match(html, /data-bot-id="bot-design"[^>]*data-selected="true"/);
  assert.match(html, /src="\/api\/bots\/avatar\?id=bot-design"/);
  assert.match(html, /负责视觉与交互评审/);
  assert.match(html, /class="agent-picker-bot-avatar-initial">Q</);
  assert.match(html, /class="agent-picker-bot-avatar-initial">F</);
  assert.doesNotMatch(html, /javascript:alert/);
  assert.match(html, /aria-label="在线"/);
  assert.match(html, /aria-label="忙碌"/);
  assert.match(html, /aria-label="离线"/);
  assert.doesNotMatch(html, /data-testid="agent-launch-effort"/, 'Bot 列表激活态下隐藏编码推理滑块');
  assert.doesNotMatch(html, /data-testid="agent-launch-submit"/, 'Bot 列表激活态下隐藏新建编码会话按钮');

  // 无本机编码 CLI（launchState 为空）但存在 Bot 时仍正常渲染两栏 Bot 列表
  const botOnlyHtml = renderToStaticMarkup(React.createElement(AgentPickerPanel, {
    view: 'create',
    launchState: null,
    bots: [SAMPLE_BOTS[1]],
  }));
  assert.match(botOnlyHtml, /agent-picker-split/);
  assert.match(botOnlyHtml, /data-testid="agent-bot-list"/);
  assert.match(botOnlyHtml, /QA Bot/);
  assert.doesNotMatch(botOnlyHtml, /data-testid="agent-picker-unavailable"/);

  // 通过 catalog.bots / sceneBots / selectedBot 注入与 status: 'available' 应无缝对接 #232
  const catalogBotsHtml = renderToStaticMarkup(React.createElement(AgentPickerPanel, {
    view: 'create',
    launchState: BASE_LAUNCH_STATE,
    currentGroupId: 'grp-pay',
    catalog: {
      bots: [
        { ...SAMPLE_BOTS[0], status: 'available' },
        SAMPLE_BOTS[1],
      ],
      selectedBot: { botId: 'bot-design' },
      sceneBots: { 'grp-pay': { botId: 'bot-qa' } },
    },
  }));
  assert.match(catalogBotsHtml, /data-testid="agent-picker-bot-tab"/);
  assert.match(catalogBotsHtml, /data-bot-id="bot-design"[^>]*data-bot-status="available"/);
  assert.match(catalogBotsHtml, /data-bot-id="bot-qa"[^>]*data-selected="true"/);
  assert.match(catalogBotsHtml, /aria-label="在线"/);

  // 显式打开 sessions 视图时不强行劫持到 Bot 列表
  const explicitSessionsHtml = renderToStaticMarkup(React.createElement(AgentPickerPanel, {
    view: 'sessions',
    launchState: BASE_LAUNCH_STATE,
    agents: [{ agentId: 's-1', name: 'Codex', canWake: true }],
    bots: SAMPLE_BOTS,
    onViewChange: () => {},
  }));
  assert.match(explicitSessionsHtml, /data-testid="agent-session-list"/);
  assert.doesNotMatch(explicitSessionsHtml, /data-testid="agent-bot-list"/);

  // 从 sessions 点击「新建会话」（fromSessions=true）时保留顶部 Bot 入口但默认激活编码 Agent 视图
  const fromSessionsHtml = renderToStaticMarkup(React.createElement(AgentPickerPanel, {
    view: 'create',
    fromSessions: true,
    launchState: BASE_LAUNCH_STATE,
    agents: [{ agentId: 's-1', name: 'Codex', canWake: true }],
    bots: SAMPLE_BOTS,
    onViewChange: () => {},
  }));
  assert.match(fromSessionsHtml, /data-testid="agent-picker-bot-tab"/);
  assert.doesNotMatch(fromSessionsHtml, /data-testid="agent-picker-bot-tab"[^>]*data-selected="true"/);
  assert.match(fromSessionsHtml, /data-testid="agent-launch-models"/);

  // 通过 storage 记住当前项目/场景上次选中的 Bot
  const store = memoryStorage();
  saveSelectedBotPreference(store, resolveBotScopeKey('proj-x', 'grp-pay'), 'bot-qa');
  const rememberedHtml = renderToStaticMarkup(React.createElement(AgentPickerPanel, {
    view: 'create',
    launchState: BASE_LAUNCH_STATE,
    bots: SAMPLE_BOTS,
    projectId: 'proj-x',
    currentGroupId: 'grp-pay',
    storage: store,
  }));
  assert.match(rememberedHtml, /data-bot-id="bot-qa"[^>]*data-selected="true"/);
});

test('[SSR] #233 无可用 Bot 或宿主不支持时完全隐藏顶部 Bot 入口并保持既有视图行为不变', async () => {
  const { AgentPickerPanel } = await loadBundledModule('src/agents/agent-picker-popover.jsx', { shimReactDom: true });

  const emptyBotsHtml = renderToStaticMarkup(React.createElement(AgentPickerPanel, {
    view: 'create',
    launchState: BASE_LAUNCH_STATE,
    bots: [],
    storage: memoryStorage(),
  }));
  assert.doesNotMatch(emptyBotsHtml, /agent-picker-bot-tab|agent-bot-list|agent-picker-bot-rail-top/);
  assert.match(emptyBotsHtml, /data-testid="agent-launch-models"/);
  assert.match(emptyBotsHtml, /data-provider-id="codex"[^>]*data-selected="true"/);

  const unsupportedHtml = renderToStaticMarkup(React.createElement(AgentPickerPanel, {
    view: 'create',
    launchState: BASE_LAUNCH_STATE,
    adapter: { id: 'custom-host' },
    storage: memoryStorage(),
  }));
  assert.doesNotMatch(unsupportedHtml, /agent-picker-bot-tab|agent-bot-list|agent-picker-bot-rail-top/);
  assert.match(unsupportedHtml, /data-testid="agent-launch-models"/);

  const emptyCatalogAndNoCliHtml = renderToStaticMarkup(React.createElement(AgentPickerPanel, {
    view: 'create',
    launchState: null,
    catalog: { bots: [] },
    storage: memoryStorage(),
  }));
  assert.doesNotMatch(emptyCatalogAndNoCliHtml, /agent-picker-bot-tab|agent-bot-list/);
  assert.match(emptyCatalogAndNoCliHtml, /data-testid="agent-picker-unavailable"/);
});
