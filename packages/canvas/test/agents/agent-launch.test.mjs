import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  AGENT_LAUNCH_PREF_KEY,
  filterLaunchableAgents,
  formatEffortLabel,
  loadAgentLaunchPreference,
  normalizeLaunchGroupTarget,
  resolveInstalledAgentVisual,
  resolveSelectedLaunchAgent,
  resolveSelectedLaunchEffort,
  resolveSelectedLaunchModel,
  saveAgentLaunchPreference,
} from '../../src/agents/agent-launch-model.mjs';
import { mergeConnectedAndPresence } from '../../src/agents/agent-target.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

function memoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); },
  };
}

test('[持久化] #101 agent-launch-model 偏好持久化、动态选中解析、思考深度中文映射与隐藏规则', () => {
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

  const filteredAgents = filterLaunchableAgents([
    { id: 'claude', name: 'Claude', isDefault: false },
    { id: 'claude-agent-teams', name: 'Claude Agent Teams', isDefault: true },
    { id: 'hermes', name: 'Hermes', unsupported: true },
    { id: 'codex', name: 'Codex', isDefault: false },
  ]);
  assert.deepEqual(filteredAgents.map(a => a.id), ['claude', 'codex']);
  assert.equal(
    resolveSelectedLaunchAgent(
      [
        { id: 'claude-agent-teams', name: 'Claude Agent Teams', isDefault: true },
        { id: 'codex', name: 'Codex', isDefault: false },
      ],
      { agentId: 'claude-agent-teams' },
      'claude-agent-teams',
    ).id,
    'codex',
  );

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

test('#133 统一轻量悬浮面板 AgentPickerPanel、Adapter 抽象、视口定位与右侧工具栏纯 Agent 入口验证', async () => {
  const pickerMod = await loadBundledModule('src/agents/agent-picker-popover.jsx', { shimReactDom: true });
  const toolbarEntryMod = await loadBundledModule('src/agents/agent-toolbar-entry.jsx', { shimReactDom: true });
  const sendPickerMod = await loadBundledModule('src/agents/agent-send-picker.jsx', { shimReactDom: true });
  const adapterMod = await loadBundledModule('src/agents/agent-catalog-adapter.mjs');
  const mgrMod = await loadBundledModule('src/agents/agent-session-manager.jsx', { shimReactDom: true });
  const launchModelMod = await loadBundledModule('src/agents/agent-launch-model.mjs');

  assert.equal(mgrMod.connectionModeLabel({ launching: true, action: 'starting' }), '启动中');
  assert.equal(mgrMod.connectionModeLabel({ launching: true, action: 'thinking' }), '思考中');

  // 0. Provider/Adapter 抽象可替换 fetch 实现
  const mockAdapter = adapterMod.createOrcaAgentCatalogAdapter({
    fetchImpl: async url => ({
      ok: true,
      async json() {
        if (url.includes('orca-catalog')) {
          return { ok: true, available: true, defaultAgentId: 'antigravity', agents: [{ id: 'antigravity', name: 'Antigravity' }] };
        }
        if (url.includes('orca-models')) {
          return { ok: true, models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: [{ value: 'high', label: 'High' }] }] };
        }
        return { ok: true, agent: { agentId: 'orca-new' }, dispatched: true };
      },
    }),
    resolveUrl: p => p,
    getHeaders: h => h,
  });
  const cat = await mockAdapter.fetchCatalog();
  assert.equal(cat.available, true);
  assert.equal(cat.agents[0].id, 'antigravity');
  const mods = await mockAdapter.fetchModels('antigravity');
  assert.equal(mods.ok, true);
  assert.equal(mods.models[0].id, 'gemini-4-neon');

  // 0b. 视口防裁切定位计算（上方空间不足自动翻转到下方，右侧工具栏贴左展开且不越界）
  const flipped = launchModelMod.computeAnchoredPopoverStyle(
    { left: 900, right: 932, top: 20, bottom: 52, width: 32, height: 32 },
    { placement: 'above', alignment: 'end', popoverWidth: 280, popoverHeight: 240, viewportWidth: 1280, viewportHeight: 800 },
  );
  assert.equal(flipped.resolvedPlacement, 'below');
  assert.equal(flipped.style.top, '60px');

  const toolbarPos = launchModelMod.computeAnchoredPopoverStyle(
    { left: 1232, right: 1264, top: 120, bottom: 152, width: 32, height: 32 },
    { placement: 'left', alignment: 'start', popoverWidth: 280, popoverHeight: 240, viewportWidth: 1280, viewportHeight: 800 },
  );
  assert.equal(toolbarPos.resolvedPlacement, 'left');
  assert.equal(toolbarPos.style.left, '944px');

  const store = memoryStorage();
  saveAgentLaunchPreference(store, { agentId: 'antigravity', modelId: 'gemini-4-neon', effort: 'high' });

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

  // 1. 极简两栏：左侧本机 Agent 图标栏 + 右侧模型列表 + 底部单行弹性推理滑杆 + 默认不渲染扩展槽
  const sliderMod = await loadBundledModule('src/agents/effort-elastic-slider.jsx', { shimReactDom: true });
  const rect = { left: 100, right: 200, width: 100 };
  assert.equal(sliderMod.resolveEffortIndexFromClientX(100, rect, 4), 0);
  assert.equal(sliderMod.resolveEffortIndexFromClientX(134, rect, 4), 1);
  assert.equal(sliderMod.resolveEffortIndexFromClientX(167, rect, 4), 2);
  assert.equal(sliderMod.resolveEffortIndexFromClientX(200, rect, 4), 3);
  assert.equal(sliderMod.computeEffortSliderPercent(2, 4).toFixed(2), '66.67');
  assert.equal(sliderMod.computeElasticOverflow(150, rect).region, 'middle');
  assert.equal(sliderMod.computeElasticOverflow(150, rect).overflow, 0);
  const leftElastic = sliderMod.computeElasticOverflow(60, rect, 14);
  assert.equal(leftElastic.region, 'left');
  assert.ok(leftElastic.overflow > 0 && leftElastic.overflow < 14);
  const rightElastic = sliderMod.computeElasticOverflow(260, rect, 14);
  assert.equal(rightElastic.region, 'right');
  assert.ok(rightElastic.overflow > 0 && rightElastic.overflow < 14);

  const minimalHtml = renderToStaticMarkup(React.createElement(pickerMod.AgentPickerPanel, {
    view: 'create',
    launchState: baseLaunchState,
    storage: store,
  }));
  assert.match(minimalHtml, /data-provider-id="antigravity"[^>]*data-selected="true"/);
  assert.match(minimalHtml, /data-provider-id="claude"/);
  assert.match(minimalHtml, /data-provider-id="codex"/);
  assert.match(minimalHtml, /data-model-id="gemini-4-neon"[^>]*data-selected="true"/);
  assert.match(minimalHtml, /data-testid="agent-launch-effort"/);
  assert.match(minimalHtml, /data-testid="effort-elastic-slider"/);
  assert.match(minimalHtml, /class="effort-elastic-points"[\s\S]*class="effort-elastic-ticks"[\s\S]*data-testid="effort-elastic-thumb"/);
  assert.match(minimalHtml, /role="slider"/);
  assert.match(minimalHtml, /aria-valuetext="高"/);
  assert.doesNotMatch(minimalHtml, /data-effort-tick="low"/);
  assert.match(minimalHtml, /data-effort-tick="medium"/);
  assert.match(minimalHtml, /data-effort-tick="high"/);
  assert.doesNotMatch(minimalHtml, /data-effort-tick="xhigh"/);
  assert.match(minimalHtml, /data-testid="effort-elastic-value">高</);
  assert.doesNotMatch(minimalHtml, /data-testid="agent-picker-footer-slot"/, '默认不渲染底部扩展槽');
  assert.doesNotMatch(minimalHtml, /复制提示词|agent-connect-guide/, '不保留复制提示词入口');

  // 1b. 注入底部确认按钮 + 已有其他场景在线会话时，左侧栏顶部渲染 ← 返回图标按钮（移出底部）
  const confirmHtml = renderToStaticMarkup(React.createElement(pickerMod.AgentPickerPanel, {
    view: 'create',
    launchState: baseLaunchState,
    agents: [{ agentId: 'claude-1', name: 'Claude', canWake: true }],
    confirmLabel: '新建并发送',
    onConfirmLaunch: async () => ({ ok: true }),
    onViewChange: () => {},
    storage: store,
  }));
  assert.match(confirmHtml, /data-testid="agent-picker-footer-slot"/);
  assert.match(confirmHtml, /新建并发送/);
  assert.match(confirmHtml, /agent-picker-rail-top[\s\S]*data-testid="agent-picker-switch-sessions"[\s\S]*aria-label="返回会话列表"/);
  const footerSlice = confirmHtml.slice(confirmHtml.indexOf('data-testid="agent-picker-footer"'));
  assert.doesNotMatch(footerSlice, /agent-picker-switch-sessions/, '返回按钮应移出底部工具栏');
  assert.match(footerSlice, /data-testid="agent-launch-effort"[\s\S]*data-testid="agent-picker-footer-slot"/, '推理滑杆与确认按钮同处底部单行工具栏');

  // 1c. 所选模型不支持思考深度时自动隐藏底部滑块
  const noEffortStore = memoryStorage();
  saveAgentLaunchPreference(noEffortStore, { agentId: 'claude', modelId: 'plain-model', effort: null });
  const noEffortHtml = renderToStaticMarkup(React.createElement(pickerMod.AgentPickerPanel, {
    view: 'create',
    launchState: {
      ...baseLaunchState,
      modelsByAgent: {
        claude: [{ id: 'plain-model', label: 'Plain Model', isDefault: true, efforts: [] }],
      },
    },
    confirmLabel: '新建会话',
    onConfirmLaunch: async () => ({ ok: true }),
    storage: noEffortStore,
  }));
  assert.match(noEffortHtml, /Plain Model/);
  assert.doesNotMatch(noEffortHtml, /data-testid="agent-launch-effort"/);

  // 1d. 模型首次拉取未命中缓存时右侧轻量加载态
  const loadingHtml = renderToStaticMarkup(React.createElement(pickerMod.AgentPickerPanel, {
    view: 'create',
    launchState: {
      ...baseLaunchState,
      modelsByAgent: {},
      modelsLoadingByAgent: { antigravity: true },
    },
    storage: store,
  }));
  assert.match(loadingHtml, /data-testid="agent-launch-models-loading"/);

  // 1e. 已连接会话列表视图内置样式统一的「新建会话」与「关联已有会话」入口，当前选中行带勾选态
  const sessionsHtml = renderToStaticMarkup(React.createElement(pickerMod.AgentPickerPanel, {
    view: 'sessions',
    launchState: baseLaunchState,
    agents: [{ agentId: 'claude-1', name: 'Claude', canWake: true, working: true }],
    selectedAgentId: 'claude-1',
    canCreate: true,
    sessionActions: { candidates: [], fetchCandidates: async () => [] },
    onViewChange: () => {},
  }));
  assert.match(sessionsHtml, /data-testid="agent-session-list"/);
  assert.match(sessionsHtml, /data-agent-pick="claude-1"/);
  assert.match(sessionsHtml, /class="agent-picker-session-check"/);
  assert.match(sessionsHtml, /data-glyph="Plus"[\s\S]*新建会话/);
  assert.doesNotMatch(sessionsHtml, /新建连接会话/);
  assert.match(sessionsHtml, /data-glyph="Link2"[\s\S]*关联已有会话/);
  assert.doesNotMatch(sessionsHtml, /关联已有会话…/, '一级入口按钮文案不保留省略号');

  // 1f. 关联已有会话二级视图（view='link'）与选择模型共享二级交互结构
  const linkViewHtml = renderToStaticMarkup(React.createElement(pickerMod.AgentPickerPanel, {
    view: 'link',
    launchState: baseLaunchState,
    agents: [{ agentId: 'claude-1', name: 'Claude', canWake: true }],
    sessionActions: {
      candidates: [
        { agentId: 'claude-1', title: '已关联旧会话', provider: 'claude', alreadyLinked: false },
        { agentId: 'codex-2', title: '未关联会话', provider: 'codex', alreadyLinked: false },
      ],
    },
    currentGroupId: 'grp-pay',
    currentGroupTitle: '支付流程',
    onViewChange: () => {},
  }));
  assert.match(linkViewHtml, /data-testid="agent-link-panel"/);
  assert.match(linkViewHtml, /data-testid="agent-link-back"/);
  assert.doesNotMatch(linkViewHtml, /已关联旧会话/);
  assert.match(linkViewHtml, /未关联会话/);
  assert.match(linkViewHtml, /关联到「支付流程」/);

  // 2. 右侧工具栏纯 Agent 连接入口：无数字角标、无多头像堆叠、单图标 + 工作态复用 AgentAuroraGlow
  const idleEntryHtml = renderToStaticMarkup(React.createElement(toolbarEntryMod.AgentToolbarEntry, {
    connected: true,
    agents: [],
    launchState: baseLaunchState,
  }));
  assert.match(idleEntryHtml, /data-testid="agent-toolbar-trigger"/);
  assert.match(idleEntryHtml, /agent-placeholder-circle/);
  assert.match(idleEntryHtml, /data-miyoo-avatar=""/);
  assert.doesNotMatch(idleEntryHtml, /astryx-button/);
  assert.doesNotMatch(idleEntryHtml, /change-sheet-trigger-count|data-agent-toolbar-aurora/);

  const workingEntryHtml = renderToStaticMarkup(React.createElement(toolbarEntryMod.AgentToolbarEntry, {
    connected: true,
    agents: [
      { agentId: 'a1', agentType: 'claude', name: 'Claude', working: false, lastActiveAt: '2026-12-17T06:00:00Z' },
      { agentId: 'a2', agentType: 'codex', name: 'Codex', working: true, lastActiveAt: '2026-12-17T07:00:00Z' },
    ],
    launchState: baseLaunchState,
  }));
  const avatars = [...workingEntryHtml.matchAll(/data-agent-avatar="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(avatars, ['a2'], '工具栏 Agent 入口仅展示单个最近/工作中的 Agent 图标');
  assert.match(workingEntryHtml, /data-agent-toolbar-aurora="true"/, '工作态复用 AgentAuroraGlow 光效');
  assert.match(workingEntryHtml, /data-aurora-variant="toolbar"/);
  assert.doesNotMatch(workingEntryHtml, /change-sheet-trigger-count/, '工具栏 Agent 入口不展示修改单数字角标');

  // 3. 确认已彻底移除居中模态弹窗 Dialog、悬浮面板跟随主题无硬编码暗色、单行无双层叠色
  const fs = await import('node:fs/promises');
  const pickerSrc = await fs.readFile(new URL('../../src/agents/agent-picker-popover.jsx', import.meta.url), 'utf8');
  const workspaceSrc = await fs.readFile(new URL('../../src/workspace.jsx', import.meta.url), 'utf8');
  const presenceCss = await fs.readFile(new URL('../../src/ui/agent-presence.css', import.meta.url), 'utf8');
  const pickerCssSlice = presenceCss.slice(
    presenceCss.indexOf('.agent-picker-popover-layer'),
    presenceCss.indexOf('/* 修改单底部横向 Agent 直发条'),
  );
  assert.doesNotMatch(pickerSrc, /<Dialog\b/);
  assert.doesNotMatch(pickerSrc, /mode="dark"/, 'AgentPickerPopover 不得硬编码暗色主题模式');
  assert.doesNotMatch(pickerCssSlice, /#[0-9a-fA-F]{3,8}|rgba?\(/, 'agent-picker-* 样式必须使用语义主题变量，不得硬编码颜色');
  assert.match(pickerCssSlice, /\.agent-picker-split\s*\{[\s\S]*display:\s*flex;[\s\S]*overflow:\s*hidden;/, '上方分栏容器应使用 flex 布局并裁剪溢出，防止遮挡底部栏');
  assert.match(pickerCssSlice, /\.agent-picker-rail-column\s*\{[\s\S]*background:\s*transparent;/, '左侧 Agent 图标栏应采用与弹窗统一的透明底色');
  assert.match(pickerCssSlice, /\.agent-picker-footer\s*\{[\s\S]*flex:\s*none;/, '底部操作栏必须固定不收缩且独立占位');
  assert.match(pickerCssSlice, /\.effort-elastic-track\s*\{[\s\S]*block-size:\s*6px;/, '推理等级滑轨应加粗为 6px 胶囊轨道');
  assert.match(pickerCssSlice, /\.effort-elastic-track-hit\s*\{[\s\S]*padding-inline:\s*10px;/, '滑块容器左右应留足内边距避免贴边');
  assert.match(pickerCssSlice, /\.agent-picker-session-row-wrap\[data-target-selected="true"\]\s*\{[\s\S]*background:\s*var\(--fill-selected\)/);
  assert.match(pickerCssSlice, /\.agent-picker-session-row-wrap\s+\.agent-picker-session-row:is\(:hover,\s*:focus-visible,\s*\[data-highlighted\],\s*\[data-target-selected="true"\]\)\s*\{[\s\S]*background:\s*transparent/);
  assert.doesNotMatch(pickerSrc, /data-testid="agent-rebind-btn"/);
  assert.doesNotMatch(pickerSrc, /data-testid="agent-unlink-btn"/);
  assert.doesNotMatch(pickerSrc, /agent-picker-footer-action--subtle/);
  assert.doesNotMatch(workspaceSrc, /AgentLaunchDialog/);
  assert.equal(typeof sendPickerMod.AgentSendPicker, 'function');

  // 4. 已连接会话列表不渲染场景标签、无勾选图标、且 Tooltip 过滤已包含的场景名
  const dedupSessionsHtml = renderToStaticMarkup(React.createElement(pickerMod.AgentPickerPanel, {
    view: 'sessions',
    selectedAgentId: 'a-dedup',
    showSessionMeta: true,
    groups: [{ id: 'grp-edge', title: '异常与边界' }],
    agents: [
      { agentId: 'a-dedup', agentType: 'claude', name: 'Claude', sessionTitle: 'MiYoo · 异常与边界', groupIds: ['grp-edge'] },
      { agentId: 'a-generic', agentType: 'codex', name: 'Codex', sessionTitle: '通用会话', groupIds: ['grp-edge'] },
    ],
  }));
  assert.doesNotMatch(dedupSessionsHtml, /agent-picker-check/, '已连接会话列表选中态仅保留整行背景色，不渲染勾选图标');
  assert.doesNotMatch(dedupSessionsHtml, /agent-session-tag|data-agent-group-tag/, 'Agent 选择列表不再在会话行下方渲染场景名称标签');
  const statusPillMod = await loadBundledModule('src/agents/agent-status-pill.jsx', { shimReactDom: true });
  assert.equal(
    statusPillMod.agentTooltipText({
      displayName: 'Claude',
      sessionTitle: 'MiYoo · 异常与边界',
      working: true,
      sceneTitle: '异常与边界',
      action: 'editing',
    }),
    'Claude · MiYoo · 异常与边界 · 修改中',
  );
});

test('[业务] #240 小修 #12：AgentPickerPopover 解耦 anchorRef 与 triggerSelector，点击输入框/外部/右键/失焦/iframe/滚轮主动关闭且不阻止聚焦', async () => {
  const { bindAgentPickerDismissListeners, isAgentPickerTargetInside } = await import('../../src/agents/agent-launch-model.mjs');

  const makeTarget = ({ name, inPopover = false, inAnchor = false, inTrigger = false, inTooltip = false } = {}) => ({
    name,
    closest: selector => {
      if (selector === '[role="tooltip"]' && inTooltip) return {};
      if (selector === '[data-testid="companion-agent-trigger"]' && inTrigger) return {};
      return null;
    },
    _inPopover: inPopover,
    _inAnchor: inAnchor,
    _inTrigger: inTrigger,
  });

  const popoverEl = { contains: t => Boolean(t?._inPopover) };
  const anchorEl = { contains: t => Boolean(t?._inAnchor) };
  const triggerEl = { contains: t => Boolean(t?._inTrigger) };
  const chatInput = makeTarget({ name: 'chat-input', inAnchor: true });
  const voiceBtn = makeTarget({ name: 'voice-btn', inAnchor: true });
  const triggerBtn = makeTarget({ name: 'trigger-btn', inAnchor: true, inTrigger: true });
  const popoverOption = makeTarget({ name: 'popover-option', inPopover: true });
  const canvasBlank = makeTarget({ name: 'canvas-blank' });
  const tooltipEl = makeTarget({ name: 'tooltip', inTooltip: true });

  // 1) 传入 triggerSelector 时，输入框/语音按钮虽在 anchorEl 内，仍判定为外部；仅 triggerBtn 与弹窗自身为内部
  const selectorCtx = { popoverEl, anchorEl, triggerSelector: '[data-testid="companion-agent-trigger"]' };
  assert.equal(isAgentPickerTargetInside(chatInput, selectorCtx), false);
  assert.equal(isAgentPickerTargetInside(voiceBtn, selectorCtx), false);
  assert.equal(isAgentPickerTargetInside(triggerBtn, selectorCtx), true);
  assert.equal(isAgentPickerTargetInside(popoverOption, selectorCtx), true);
  assert.equal(isAgentPickerTargetInside(tooltipEl, selectorCtx), true);
  assert.equal(isAgentPickerTargetInside(canvasBlank, selectorCtx), false);

  // 传入 triggerRef 时同样精确豁免触发按钮
  assert.equal(isAgentPickerTargetInside(chatInput, { popoverEl, anchorEl, triggerEl }), false);
  assert.equal(isAgentPickerTargetInside(triggerBtn, { popoverEl, anchorEl, triggerEl }), true);

  // 2) 事件监听闭环：点击输入框立刻关闭且不 preventDefault/stopPropagation（保障立即聚焦打字）
  const createBus = () => {
    const map = new Map();
    return {
      addEventListener(type, fn) {
        const list = map.get(type) ?? [];
        list.push(fn);
        map.set(type, list);
      },
      removeEventListener(type, fn) {
        const list = map.get(type) ?? [];
        map.set(type, list.filter(item => item !== fn));
      },
      emit(type, event = {}) {
        for (const fn of map.get(type) ?? []) fn(event);
      },
    };
  };
  const doc = createBus();
  const win = createBus();
  const reasons = [];
  const dispose = bindAgentPickerDismissListeners({
    doc,
    win,
    anchorRef: { current: anchorEl },
    triggerSelector: '[data-testid="companion-agent-trigger"]',
    popoverRef: { current: popoverEl },
    trapOutsideClick: false,
    onClose: reason => reasons.push(reason),
  });

  // 弹窗内部选项 & 触发按钮不误关
  doc.emit('pointerdown', { type: 'pointerdown', target: popoverOption });
  doc.emit('pointerdown', { type: 'pointerdown', target: triggerBtn });
  assert.deepEqual(reasons, []);

  // 点击 Chat 输入框：立刻触发 outside 关闭，且绝不吃掉事件阻止聚焦
  let prevented = false;
  let stopped = false;
  doc.emit('pointerdown', {
    type: 'pointerdown',
    target: chatInput,
    preventDefault() { prevented = true; },
    stopPropagation() { stopped = true; },
  });
  assert.deepEqual(reasons, ['outside']);
  assert.equal(prevented, false);
  assert.equal(stopped, false);

  // 外部右键、focusin 外部输入、window blur（点击 iframe）、画布 wheel 均主动关闭；弹窗内 wheel 不误关
  reasons.length = 0;
  doc.emit('contextmenu', { type: 'contextmenu', target: canvasBlank });
  assert.deepEqual(reasons, ['outside']);

  reasons.length = 0;
  doc.emit('focusin', { target: chatInput });
  assert.deepEqual(reasons, ['outside']);

  reasons.length = 0;
  win.emit('blur', {});
  assert.deepEqual(reasons, ['outside']);

  reasons.length = 0;
  win.emit('wheel', { target: popoverOption });
  assert.deepEqual(reasons, []);
  win.emit('wheel', { target: canvasBlank });
  assert.deepEqual(reasons, ['outside']);

  dispose();
  reasons.length = 0;
  doc.emit('pointerdown', { type: 'pointerdown', target: chatInput });
  win.emit('blur', {});
  assert.deepEqual(reasons, [], '卸载后必须完整清理监听');
});
