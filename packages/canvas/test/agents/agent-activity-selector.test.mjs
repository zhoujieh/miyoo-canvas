import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  EMPTY_WORKSPACE_AGENT_ACTIVITY,
  deriveWorkspaceAgentActivity,
  resolveTargetSceneGroupId,
} from '../../src/agents/agent-activity-selector.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

const { createActivityOffDelayController } = await loadBundledModule(
  'src/agents/scene-working-ring.jsx',
  { jsx: 'automatic' },
);

function createMockModel({
  boards = [],
  navigation = [],
  groupMap = {},
  sceneBoards = {},
} = {}) {
  const boardMap = new Map(boards.map(b => [b.id, b]));
  return {
    boards: boardMap,
    navigation,
    groupOf: id => groupMap[id] ?? null,
    scene: id => ({ id, boards: sceneBoards[id] ?? [] }),
  };
}

function createFakeTimerHub() {
  let seq = 1;
  const tasks = new Map();
  return {
    setTimer(fn, ms) {
      const id = seq++;
      tasks.set(id, { fn, ms });
      return id;
    },
    clearTimer(id) {
      tasks.delete(id);
    },
    pendingCount: () => tasks.size,
    flushAll() {
      const list = [...tasks.entries()];
      tasks.clear();
      for (const [, task] of list) task.fn();
    },
    lastDelay: () => [...tasks.values()].at(-1)?.ms ?? null,
  };
}

test('[业务] agent-activity-selector：全局无目标 Agent 不点亮任何场景，严禁 !sceneId => true（#220）', () => {
  const model = createMockModel({
    navigation: [
      {
        id: 'cat-main',
        title: '核心流程',
        items: [
          { id: 'share-guide', title: '分享相册引导' },
          { id: 'big-screen', title: '大屏适配' },
        ],
      },
    ],
    boards: [{ id: 'b-share-1', title: '分享引导页' }],
    groupMap: { 'b-share-1': 'share-guide' },
    sceneBoards: { 'share-guide': [{ id: 'b-share-1' }], 'big-screen': [] },
  });

  assert.equal(resolveTargetSceneGroupId({}, model, new Set(['share-guide', 'big-screen'])), null);
  assert.equal(resolveTargetSceneGroupId({ sceneId: ':overview' }, model, new Set(['share-guide', 'big-screen'])), null);
  assert.equal(resolveTargetSceneGroupId({ sceneId: ':ungrouped' }, model, new Set(['share-guide', 'big-screen'])), null);

  const result = deriveWorkspaceAgentActivity({
    model,
    presenceAgents: [
      { agentId: 'global-thinker', name: 'Claude', action: 'thinking' },
      { agentId: 'virtual-target', name: 'Codex', sceneId: ':overview', action: 'editing' },
      { agentId: 'unknown-group', name: 'Gemini', sceneId: 'non-existent', action: 'generating' },
    ],
  });

  assert.deepEqual(result.activeSceneIds, []);
  assert.deepEqual(result.activeCategoryIds, []);
  assert.deepEqual(result.activeGlowBoardIds, []);
  assert.deepEqual(result.sceneActivityById, {});
  assert.deepEqual(result.emptySceneAgentsById, {});
  // 但全局思考态光标仍保留在 effectiveAgents 中供画布层消费
  assert.equal(result.effectiveAgents.length, 3);
});

test('[业务] agent-activity-selector：done 余韵期光标保留但左侧场景环与流光立即熄灭（#220）', () => {
  const model = createMockModel({
    navigation: [{ id: 'cat-1', title: '流程', items: [{ id: 'share', title: '分享引导' }] }],
    boards: [{ id: 'b-1', title: '引导板' }],
    groupMap: { 'b-1': 'share' },
    sceneBoards: { share: [{ id: 'b-1' }] },
  });

  const result = deriveWorkspaceAgentActivity({
    model,
    presenceAgents: [
      { agentId: 'a-done', name: 'Claude', boardId: 'b-1', action: 'done', updatedAt: 200 },
    ],
  });

  assert.equal(result.effectiveAgents.length, 1);
  assert.equal(result.effectiveAgents[0].action, 'done');
  assert.deepEqual(result.activeSceneIds, []);
  assert.deepEqual(result.activeCategoryIds, []);
  assert.deepEqual(result.activeGlowBoardIds, []);
  assert.deepEqual(result.settledSceneIds, ['share']);
});

test('[业务] agent-activity-selector：多 Agent 并行取最新活跃色并汇总画板名与折叠分类（#220）', () => {
  const model = createMockModel({
    navigation: [
      {
        id: 'cat-main',
        title: '主流程',
        items: [
          { id: 'share', title: '分享相册引导' },
          { id: 'order', title: '订单管理' },
        ],
      },
    ],
    boards: [
      { id: 'b-1', title: '引导首页' },
      { id: 'b-2', title: '引导弹窗' },
      { id: 'b-3', title: '订单列表' },
    ],
    groupMap: { 'b-1': 'share', 'b-2': 'share', 'b-3': 'order' },
    sceneBoards: { share: [{ id: 'b-1' }, { id: 'b-2' }], order: [{ id: 'b-3' }] },
  });

  const result = deriveWorkspaceAgentActivity({
    model,
    presenceAgents: [
      {
        agentId: 'a-1',
        name: 'Claude',
        color: '#435AA8',
        updatedAt: 100,
        targets: [
          { boardId: 'b-1', action: 'editing', updatedAt: 100 },
          { boardId: 'b-2', action: 'generating', updatedAt: 120 },
        ],
      },
      {
        agentId: 'a-2',
        name: 'Codex',
        color: '#147E72',
        boardId: 'b-1',
        action: 'reviewing',
        updatedAt: 200,
      },
    ],
  });

  const shareAct = result.sceneActivityById.share;
  assert.ok(shareAct?.active);
  assert.equal(shareAct.agentCount, 2);
  assert.equal(shareAct.primaryColor, '#147E72');
  assert.match(shareAct.tooltipText, /Claude · 构建中（引导首页、引导弹窗）/);
  assert.match(shareAct.tooltipText, /Codex · 评审中（引导首页）/);
  assert.equal(result.categoryActivityById['cat-main']?.active, true);
  assert.equal(result.categoryActivityById['cat-main']?.primaryColor, '#147E72');
  assert.deepEqual(result.categoryActivityById['cat-main']?.activeSceneIds, ['share']);
  assert.deepEqual(result.activeGlowBoardIds.sort(), ['b-1', 'b-2']);
  assert.equal(result.emptySceneAgentsById.share, undefined);
});

test('[业务] agent-activity-selector：0 画板空场景先出胶囊，写入占位板后无缝退场并衔接流光（#220）', () => {
  const emptyModel = createMockModel({
    navigation: [{ id: 'cat-1', title: '适配', items: [{ id: 'big-screen', title: '大屏适配' }] }],
    boards: [],
    groupMap: {},
    sceneBoards: { 'big-screen': [] },
  });

  const emptyResult = deriveWorkspaceAgentActivity({
    model: emptyModel,
    presenceAgents: [
      { agentId: 'a-1', name: 'Claude', color: '#435AA8', sceneId: 'big-screen', action: 'thinking', updatedAt: 10 },
      { agentId: 'a-2', name: 'Codex', color: '#147E72', sceneId: 'big-screen', action: 'generating', updatedAt: 20 },
    ],
  });

  assert.equal(emptyResult.sceneActivityById['big-screen']?.active, true);
  assert.equal(emptyResult.emptySceneAgentsById['big-screen']?.length, 2);
  assert.equal(emptyResult.activeGlowBoardIds.length, 0);

  const filledModel = createMockModel({
    navigation: [{ id: 'cat-1', title: '适配', items: [{ id: 'big-screen', title: '大屏适配' }] }],
    boards: [{ id: 'b-new', title: '大屏首页', 'x-agent-status': 'building' }],
    groupMap: { 'b-new': 'big-screen' },
    sceneBoards: { 'big-screen': [{ id: 'b-new', 'x-agent-status': 'building' }] },
  });

  const filledResult = deriveWorkspaceAgentActivity({
    model: filledModel,
    presenceAgents: [
      { agentId: 'a-1', name: 'Claude', color: '#435AA8', boardId: 'b-new', sceneId: 'big-screen', action: 'generating', updatedAt: 30 },
    ],
  });

  assert.equal(filledResult.emptySceneAgentsById['big-screen'], undefined);
  assert.equal(filledResult.sceneActivityById['big-screen']?.active, true);
  assert.equal(filledResult.sceneActivityById['big-screen']?.hasBuildingBoard, true);
  assert.deepEqual(filledResult.activeGlowBoardIds, ['b-new']);

  // 无活跃 Agent 认领的孤儿 building 画板不得让左侧场景永久转圈或点亮流光
  const orphanResult = deriveWorkspaceAgentActivity({
    model: filledModel,
    presenceAgents: [],
  });
  assert.equal(orphanResult.sceneActivityById['big-screen'], undefined);
  assert.deepEqual(orphanResult.activeSceneIds, []);
  assert.deepEqual(orphanResult.activeGlowBoardIds, []);
});

test('[鉴权] agent-activity-selector：公网评审模式物理短路返回冻结空常量（#220）', () => {
  const model = createMockModel({
    navigation: [{ id: 'cat-1', title: '主流程', items: [{ id: 'share', title: '分享引导' }] }],
    boards: [{ id: 'b-1', title: '引导页', 'x-agent-status': 'building' }],
    groupMap: { 'b-1': 'share' },
    sceneBoards: { share: [{ id: 'b-1', 'x-agent-status': 'building' }] },
  });

  const result = deriveWorkspaceAgentActivity({
    canCollaborateAgent: false,
    model,
    presenceAgents: [{ agentId: 'a-1', name: 'Claude', boardId: 'b-1', action: 'editing' }],
    changeBatches: [{
      batchId: 'batch-1',
      status: 'acked',
      hasHostReceipt: true,
      sceneIds: ['b-1'],
      dispatchOptions: { dispatchMode: 'orca-direct' },
    }],
  });

  assert.equal(result, EMPTY_WORKSPACE_AGENT_ACTIVITY);
  assert.equal(Object.isFrozen(result), true);
  assert.equal(result.effectiveAgents.length, 0);
  assert.equal(result.effectiveChangeBatches.length, 0);
  assert.equal(result.activeSceneIds.length, 0);
  assert.equal(result.activeGlowBoardIds.length, 0);
});

test('[业务] scene-working-ring：点亮零延迟、熄灭 500ms 微防抖、done 立即清除与禁用清空（#220）', () => {
  const hub = createFakeTimerHub();
  let snapshot = {};
  const controller = createActivityOffDelayController({
    offDelayMs: 500,
    onChange: next => { snapshot = next; },
    setTimer: hub.setTimer,
    clearTimer: hub.clearTimer,
  });

  const activeEntry = { share: { active: true, primaryColor: '#435AA8' } };
  // 点亮零延迟
  controller.update(activeEntry);
  assert.equal(snapshot.share?.active, true);
  assert.equal(hub.pendingCount(), 0);

  // 工具间隙短暂为空：延迟 500ms 熄灭
  controller.update({});
  assert.equal(snapshot.share?.active, true);
  assert.equal(hub.pendingCount(), 1);
  assert.equal(hub.lastDelay(), 500);

  // 500ms 内重新点亮：取消定时器防闪烁
  controller.update(activeEntry);
  assert.equal(hub.pendingCount(), 0);
  assert.equal(snapshot.share?.active, true);

  // 明确收到 done（immediateOffIds）：立即熄灭
  controller.update({}, { immediateOffIds: ['share'] });
  assert.equal(snapshot.share, undefined);

  // 再次点亮后切入禁用态（公网模式）：立即清空且不留定时器
  controller.update(activeEntry);
  controller.update({});
  assert.equal(hub.pendingCount(), 1);
  controller.update(activeEntry, { disabled: true });
  assert.deepEqual(snapshot, {});
  assert.equal(hub.pendingCount(), 0);
});

test('[业务] agent-activity-selector（#130O）：同一 Agent 绑定 2 个新场景时严禁跨场景串台 Loading', () => {
  const model = createMockModel({
    navigation: [{
      id: 'cat-new',
      title: '新需求',
      items: [
        { id: 'scene-new-1', title: '新场景 1' },
        { id: 'scene-new-2', title: '新场景 2' },
      ],
    }],
    boards: [{ id: 'b-s2-1', title: '场景2首页' }],
    groupMap: { 'b-s2-1': 'scene-new-2' },
    sceneBoards: { 'scene-new-1': [], 'scene-new-2': [{ id: 'b-s2-1' }] },
  });

  // 场景 A：orca-inferred 把 Agent 历史关联的 2 个 groupIds 全量展开为 targets，但活跃修改单仅指向 scene-new-2
  const byActiveItem = deriveWorkspaceAgentActivity({
    model,
    connectedAgents: [{ agentId: 'a-shared', name: 'Claude', groupIds: ['scene-new-1', 'scene-new-2'] }],
    presenceAgents: [{
      agentId: 'a-shared',
      name: 'Claude',
      source: 'orca-inferred',
      action: 'thinking',
      targets: [
        { sceneId: 'scene-new-1', action: 'thinking', updatedAt: 10 },
        { sceneId: 'scene-new-2', action: 'thinking', updatedAt: 10 },
      ],
    }],
    changeItems: [{
      id: 'prompt:s2',
      kind: 'prompt',
      sceneId: 'scene-new-2',
      targetType: 'scene',
      status: 'notified',
      handledBy: 'a-shared',
    }],
  });
  assert.equal(byActiveItem.sceneActivityById['scene-new-2']?.active, true);
  assert.equal(byActiveItem.sceneActivityById['scene-new-1'], undefined, '仅场景 2 有活跃任务时，场景 1 必须为 undefined');

  // 场景 B：orca-inferred 同时展开 2 个场景，但其中仅场景 2 有明确目标画板 b-s2-1
  const byConcreteBoard = deriveWorkspaceAgentActivity({
    model,
    presenceAgents: [{
      agentId: 'a-shared',
      name: 'Claude',
      source: 'orca-inferred',
      action: 'editing',
      targets: [
        { sceneId: 'scene-new-1', action: 'thinking', updatedAt: 10 },
        { boardId: 'b-s2-1', sceneId: 'scene-new-2', action: 'editing', updatedAt: 20 },
      ],
    }],
  });
  assert.equal(byConcreteBoard.sceneActivityById['scene-new-2']?.active, true);
  assert.equal(byConcreteBoard.sceneActivityById['scene-new-1'], undefined, '具体画板归属场景 2 时不得顺带点亮场景 1');

  // 场景 C：orca-inferred 显式上报 currentSceneId 为 scene-new-2，屏蔽其他历史 groupIds
  const byCurrentScene = deriveWorkspaceAgentActivity({
    model,
    presenceAgents: [{
      agentId: 'a-shared',
      name: 'Claude',
      source: 'orca-inferred',
      currentSceneId: 'scene-new-2',
      action: 'thinking',
      targets: [
        { sceneId: 'scene-new-1', action: 'thinking', updatedAt: 10 },
        { sceneId: 'scene-new-2', action: 'thinking', updatedAt: 10 },
      ],
    }],
  });
  assert.equal(byCurrentScene.sceneActivityById['scene-new-2']?.active, true);
  assert.equal(byCurrentScene.sceneActivityById['scene-new-1'], undefined);

  // 场景 D：无任何具体画板/活跃单/currentSceneId 的多空场景推断广播，严禁同时点亮多个无主空场景
  const ambiguousBroadcast = deriveWorkspaceAgentActivity({
    model,
    presenceAgents: [{
      agentId: 'a-shared',
      name: 'Claude',
      source: 'orca-inferred',
      action: 'thinking',
      targets: [
        { sceneId: 'scene-new-1', action: 'thinking', updatedAt: 10 },
        { sceneId: 'scene-new-2', action: 'thinking', updatedAt: 10 },
      ],
    }],
  });
  assert.equal(ambiguousBroadcast.sceneActivityById['scene-new-1'], undefined);
  assert.equal(ambiguousBroadcast.sceneActivityById['scene-new-2'], undefined);
});
