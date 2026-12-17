import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  AGENT_LAUNCH_PREF_KEY,
  formatEffortLabel,
  loadAgentLaunchPreference,
  normalizeLaunchGroupTarget,
  resolveInstalledAgentVisual,
  resolveSelectedLaunchAgent,
  resolveSelectedLaunchEffort,
  resolveSelectedLaunchModel,
  saveAgentLaunchPreference,
} from '../src/agents/agent-launch-model.mjs';
import { mergeConnectedAndPresence } from '../src/agents/agent-target.mjs';
import { loadBundledModule } from './esbuild-test-helper.mjs';

function memoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); },
  };
}

test('#101 agent-launch-model 偏好持久化、动态选中解析、思考深度中文映射与隐藏规则', () => {
  const store = memoryStorage();
  assert.deepEqual(loadAgentLaunchPreference(store), { agentId: null, modelId: null, effort: null, byAgent: {} });

  saveAgentLaunchPreference(store, { agentId: 'claude', modelId: 'claude-opus-5-5', effort: 'xhigh' });
  saveAgentLaunchPreference(store, { agentId: 'antigravity', modelId: 'gemini-4-neon', effort: 'high' });
  const pref = loadAgentLaunchPreference(store);
  assert.equal(pref.agentId, 'antigravity');
  assert.equal(pref.modelId, 'gemini-4-neon');
  assert.equal(pref.effort, 'high');
  assert.equal(pref.byAgent.claude.modelId, 'claude-opus-5-5');
  assert.equal(pref.byAgent.claude.effort, 'xhigh');

  // 损坏 JSON 优雅兜底
  store.setItem(AGENT_LAUNCH_PREF_KEY, '{broken');
  assert.equal(loadAgentLaunchPreference(store).agentId, null);

  const installed = [
    { id: 'claude', name: 'Claude', isDefault: false },
    { id: 'antigravity', name: 'Antigravity', isDefault: true },
    { id: 'hermes', name: 'Hermes', isDefault: false },
  ];
  assert.equal(resolveSelectedLaunchAgent(installed, pref, 'claude').id, 'antigravity');
  assert.equal(resolveSelectedLaunchAgent(installed, null, null).id, 'antigravity');
  assert.equal(resolveSelectedLaunchAgent(installed, { agentId: 'missing' }, 'claude').id, 'claude');

  const models = [
    { id: 'gemini-4-neon', label: 'Gemini 4 Neon', isDefault: false, efforts: [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }] },
    { id: 'fast-plain', label: 'Fast Plain', isDefault: true, efforts: [] },
  ];
  assert.equal(resolveSelectedLaunchModel(models, pref, 'antigravity').id, 'gemini-4-neon');
  assert.equal(resolveSelectedLaunchModel(models, null, 'antigravity').id, 'fast-plain');

  assert.equal(resolveSelectedLaunchEffort(models[0], pref, 'antigravity'), 'high');
  assert.equal(resolveSelectedLaunchEffort(models[1], pref, 'antigravity'), null, '不支持思考深度时应返回 null 以隐藏滑块');

  assert.equal(formatEffortLabel({ value: 'low', label: 'Low' }), '低');
  assert.equal(formatEffortLabel({ value: 'medium', label: 'Medium' }), '中');
  assert.equal(formatEffortLabel({ value: 'high', label: 'High' }), '高');
  assert.equal(formatEffortLabel({ value: 'xhigh', label: 'Extra' }), '极高');

  assert.equal(resolveInstalledAgentVisual(installed[0]).brand, 'claude');
  assert.equal(resolveInstalledAgentVisual(installed[1]).brand, 'antigravity');
  assert.equal(resolveInstalledAgentVisual(installed[2]).brand, null);
  assert.equal(resolveInstalledAgentVisual(installed[2]).initial, 'H');

  assert.deepEqual(normalizeLaunchGroupTarget(':overview', '总览'), { groupId: null, groupTitle: null, displayLabel: '项目默认' });
  assert.deepEqual(normalizeLaunchGroupTarget('grp-pay', '支付流程'), { groupId: 'grp-pay', groupTitle: '支付流程', displayLabel: '支付流程' });

  // mergeConnectedAndPresence 保留 launching 占位态，MCP 上线后平滑切换
  const launchingMerged = mergeConnectedAndPresence(
    [{ agentId: 'orca-abc', name: 'Antigravity', canWake: true, launching: true, working: true, action: 'thinking' }],
    [],
  );
  assert.equal(launchingMerged[0].launching, true);
  assert.equal(launchingMerged[0].working, true);
});

test('#101 AgentLaunchDialog 与右侧工具栏/发送菜单新建入口渲染验证', async () => {
  const dialogMod = await loadBundledModule('src/agents/agent-launch-dialog.jsx', { shimReactDom: true });
  const pillMod = await loadBundledModule('src/agents/agent-status-pill.jsx', { shimReactDom: true });
  const mgrMod = await loadBundledModule('src/agents/agent-session-manager.jsx', { shimReactDom: true });

  assert.equal(mgrMod.connectionModeLabel({ launching: true, action: 'starting' }), '启动中');
  assert.equal(mgrMod.connectionModeLabel({ launching: true, action: 'thinking' }), '思考中');

  const store = memoryStorage();
  saveAgentLaunchPreference(store, { agentId: 'antigravity', modelId: 'gemini-4-neon', effort: 'high' });

  // 1. 左侧品牌图标 + 右侧动态模型 + 底部思考深度滑块
  const baseLaunchState = {
    available: true,
    defaultAgentId: 'antigravity',
    agents: [
      { id: 'antigravity', name: 'Antigravity', isDefault: true },
      { id: 'claude', name: 'Claude', isDefault: false },
      { id: 'codex', name: 'Codex', isDefault: false },
    ],
    modelsByAgent: {
      antigravity: [
        {
          id: 'gemini-4-neon',
          label: 'Gemini 4 Neon',
          isDefault: false,
          efforts: [
            { value: 'low', label: 'Low' },
            { value: 'medium', label: 'Medium' },
            { value: 'high', label: 'High' },
            { value: 'xhigh', label: 'Extra' },
          ],
        },
      ],
    },
    modelsLoadingByAgent: {},
    modelsErrorByAgent: {},
    launching: false,
    ensureModels: async () => [],
    launchSession: async () => ({ ok: true }),
  };

  // SSR 阶段验证组件可正常渲染无异常（含主题与 Astryx 组件），并验证关键结构标记
  const dialogHtml = renderToStaticMarkup(React.createElement(dialogMod.AgentLaunchDialog, {
    isOpen: true,
    onClose: () => {},
    launchState: baseLaunchState,
    pendingDispatch: { itemIds: ['comment:1'], groupId: 'grp-checkout', groupTitle: '结账流程', dispatchChanges: true },
    currentGroupId: 'grp-checkout',
    currentGroupTitle: '结账流程',
    storage: store,
  }));
  assert.match(dialogHtml, /新建会话并交给 Agent/);
  assert.match(dialogHtml, /结账流程/);
  assert.match(dialogHtml, /data-provider-id="antigravity"[^>]*data-selected="true"/);
  assert.match(dialogHtml, /data-provider-id="claude"/);
  assert.match(dialogHtml, /data-provider-id="codex"/);
  assert.match(dialogHtml, /data-model-id="gemini-4-neon"[^>]*data-selected="true"/);
  assert.match(dialogHtml, /data-testid="agent-launch-effort"/);
  assert.match(dialogHtml, />低</);
  assert.match(dialogHtml, />中</);
  assert.match(dialogHtml, />高</);
  assert.match(dialogHtml, />极高</);
  assert.match(dialogHtml, /新建并发送/);

  // 1b. 所选模型不支持思考深度时自动隐藏底部滑块
  const noEffortStore = memoryStorage();
  saveAgentLaunchPreference(noEffortStore, { agentId: 'claude', modelId: 'plain-model', effort: null });
  const noEffortHtml = renderToStaticMarkup(React.createElement(dialogMod.AgentLaunchDialog, {
    isOpen: true,
    onClose: () => {},
    launchState: {
      ...baseLaunchState,
      modelsByAgent: {
        claude: [{ id: 'plain-model', label: 'Plain Model', isDefault: true, efforts: [] }],
      },
    },
    currentGroupId: ':overview',
    currentGroupTitle: '总览',
    storage: noEffortStore,
  }));
  assert.match(noEffortHtml, /新建 Agent 会话/);
  assert.match(noEffortHtml, /项目默认/);
  assert.match(noEffortHtml, /Plain Model/);
  assert.doesNotMatch(noEffortHtml, /data-testid="agent-launch-effort"/);

  // 1c. 模型首次拉取未命中缓存时仅右侧显示轻量加载态，不阻塞弹窗打开
  const loadingHtml = renderToStaticMarkup(React.createElement(dialogMod.AgentLaunchDialog, {
    isOpen: true,
    onClose: () => {},
    launchState: {
      ...baseLaunchState,
      modelsByAgent: {},
      modelsLoadingByAgent: { antigravity: true },
    },
    storage: store,
  }));
  assert.match(loadingHtml, /data-testid="agent-launch-models-loading"/);
  assert.match(loadingHtml, /正在读取模型目录/);

  // 2. 右侧工具栏 AgentHoverTrigger 在提供 onCreateSession 时支持渲染入口（与非 Orca 降级解耦）
  const hoverSource = await import('node:fs/promises').then(fs => fs.readFile(new URL('../src/agents/agent-status-pill.jsx', import.meta.url), 'utf8'));
  assert.match(hoverSource, /data-testid="agent-create-session-trigger"/);
  assert.match(hoverSource, /data-testid="agent-send-create-session"/);
  assert.match(hoverSource, /新建会话…/);
  assert.equal(typeof pillMod.AgentHoverTrigger, 'function');
  assert.equal(typeof pillMod.AgentSendPicker, 'function');
});
