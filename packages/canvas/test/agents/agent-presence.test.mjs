import assert from 'node:assert/strict';
import { test } from 'node:test';
import { distCssHasRule, loadDistCss } from '../helpers/dist-css-contract.mjs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { agentDisplayColor, agentPalette, assignAgentColors } from '../../src/agents/agent-palette.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

const {
  readPresence,
  cursorWorldPoint,
  boardWork,
  shouldShowBoardGlow,
  collectActiveGlowBoardIds,
  agentInScene,
  deriveAgentCursors,
  expandAgentCursorTargets,
  resolveElementWorldBox,
  resolveAgentCursorPosition,
  agentAction,
} = await loadBundledModule('src/agents/agent-presence.jsx');

const {
  AgentAuroraGlow,
  BOARD_AURORA_GLOW_PRESET,
  DEFAULT_AURORA_COLORS,
  DEFAULT_RAINBOW_STOPS,
  OFFICIAL_PULSING_BORDER_DEFAULTS,
  resolvePulsingBorderPreset,
  supportsWebGL2,
} = await loadBundledModule('src/agents/agent-aurora-glow.jsx');

const {
  AgentCursorsLayer,
  CURSOR_EMOTIONAL_PHRASES,
  WANDERING_ACTIONS,
  computeSmoothCursorRotation,
  pickCursorEmotionalPhrase,
  pickCursorTitlePosition,
  pickElementWanderPoint,
  pickWanderPoint,
  resolveAgentWanderRegion,
  resolveCursorOverlapOffsets,
  shouldSnapCursorToTarget,
} = await loadBundledModule(
  'src/agents/agent-cursors.jsx',
);

const renderCursors = props => renderToStaticMarkup(React.createElement(AgentCursorsLayer, props));

test('[业务] Presence 快照解析与场景内的画板/世界坐标换算', () => {
  const scene = { id: 'page-flow' };
  const board = { id: 'page-one', x: 100, y: -200, w: 300, h: 600 };
  const agent = { agentId: 'alpha', boardId: board.id };
  assert.deepEqual(readPresence(JSON.stringify({ agents: [agent] })), [agent]);
  for (const invalid of ['{', '{}', 'null', '{"agents":42}']) assert.deepEqual(readPresence(invalid), []);
  assert.deepEqual(cursorWorldPoint(agent, scene, board), [250, 100]);
  assert.deepEqual(cursorWorldPoint({ ...agent, x: 0, y: 1 }, scene, board), [100, 400]);
  assert.equal(cursorWorldPoint({ ...agent, sceneId: 'elsewhere' }, scene, board), undefined);
  assert.equal(cursorWorldPoint(agent, scene), undefined);
  assert.deepEqual(cursorWorldPoint({ x: 15, y: -400 }, scene), [15, -400]);
  assert.equal(cursorWorldPoint({ x: 15 }, scene), undefined);
});

test('[业务] 画板工作态支持多个 Agent、构建占位和完成态', () => {
  const board = { id: 'page-one', 'x-agent-status': 'building' };
  const agent = { boardId: board.id, name: 'Codex', action: 'editing', color: '#123456' };
  assert.deepEqual(boardWork(board, []), { text: '构建中' });
  const reviewer = { ...agent, name: 'Gemini', action: 'reviewing' };
  const multi = boardWork(board, [agent, reviewer]);
  assert.equal(multi.color, agentDisplayColor(reviewer));
  assert.equal(multi.text, 'Gemini · 评审中');
  assert.equal(multi.title, 'Codex · 修改中、Gemini · 评审中');
  assert.equal(multi.agents.length, 2);
  assert.equal(multi.agents[0].working, true);
  assert.equal(multi.agents[1].working, true);
  assert.equal(boardWork({ ...board, 'x-agent-status': 'ready' }, [{ ...agent, action: 'idle' }]), undefined);
});

test('[业务] 自定义协作者色只接受项目色板，身份回退稳定', () => {
  const agent = { agentId: 'alpha', color: '#9533EC' };
  assert.equal(agentPalette.length, 6);
  assert.ok(agentPalette.includes(agentDisplayColor(agent)));
  assert.equal(agentDisplayColor(agent), agentDisplayColor({ ...agent, color: '#009BFF' }));
  assert.equal(agentDisplayColor({ ...agent, color: agentPalette[4].toLowerCase() }), agentPalette[4]);
});

test('[业务] 同色偏好会让位，心跳与新增成员不会改动已分配的颜色', () => {
  const a = { agentId: 'a', color: agentPalette[2] };
  const b = { agentId: 'b', color: agentPalette[2] };
  const previous = assignAgentColors([a, b], []);
  assert.equal(previous[0].displayColor, a.color);
  assert.notEqual(previous[0].displayColor, previous[1].displayColor);
  const next = assignAgentColors([{ ...a, x: 0.25 }, b, { agentId: 'c' }], previous);
  assert.deepEqual(next.map(agent => agent.agentId), ['a', 'b', 'c']);
  assert.deepEqual(next.slice(0, 2).map(agent => agent.displayColor), previous.map(agent => agent.displayColor));
  assert.equal(new Set(next.map(agent => agent.displayColor)).size, 3);
  assert.equal(assignAgentColors([{ ...a, color: agentPalette[4] }, b], previous)[0].displayColor, agentPalette[4]);
});

function relativeLuminance(hex) {
  const rgb = hex.slice(1).match(/../g).map(part => {
    const channel = parseInt(part, 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

test('S5: 协作者色板使用 #D96B5C 替换低对比度 #F1A99E，白色对比度 >= 3.0', () => {
  assert.ok(agentPalette.includes('#D96B5C'));
  assert.equal(agentPalette.includes('#F1A99E'), false);
  const contrastAgainstWhite = 1.05 / (relativeLuminance('#D96B5C') + 0.05);
  assert.ok(contrastAgainstWhite >= 3.0, `contrast=${contrastAgainstWhite}`);
});

test('Issue #69: 基于修改单推导光标、多条目逐条切换、元素流光与品牌图标渲染', async () => {
  const scene = {
    id: 'scene-1',
    boards: [
      { id: 'board-a', x: 100, y: 200, w: 300, h: 600 },
      { id: 'board-b', x: 500, y: 200, w: 300, h: 600 },
    ],
  };
  const connectedAgents = [
    { agentId: 'orca-c1', agentType: 'claude', name: 'Claude Code', sessionTitle: '不该显示' },
    { agentId: 'orca-c2', agentType: 'claude', name: 'Claude Desktop' },
  ];
  const item1 = {
    id: 'item-1',
    status: 'acked',
    sceneId: 'scene-1',
    boardId: 'board-a',
    selector: '.btn-pay',
    handledBy: 'orca-c1',
  };
  const item2 = {
    id: 'item-2',
    status: 'acked',
    sceneId: 'scene-1',
    boardId: 'board-b',
    selector: '.card-title',
    handledBy: 'orca-c1',
  };
  const batch = {
    batchId: 'batch-1',
    agentId: 'orca-c1',
    status: 'acked',
    frozenItems: [item1, item2],
  };

  // 1. 结合服务端 presence 与修改单条目补齐选择器，且同品牌多会话带 #1/#2 编号
  const derived1 = deriveAgentCursors({
    presenceAgents: [
      { agentId: 'orca-c2', boardId: 'board-b', action: 'reviewing' },
      { agentId: 'orca-c1', boardId: 'board-a', itemId: 'item-1', batchId: 'batch-1', action: 'editing' },
    ],
    connectedAgents,
    changeItems: [item1, item2],
    changeBatches: [batch],
  });
  const c2 = derived1.find(a => a.agentId === 'orca-c2');
  const c1 = derived1.find(a => a.agentId === 'orca-c1');
  assert.equal(c1.brand, 'claude');
  assert.equal(c1.displayName, 'Claude #2');
  assert.equal(c2.displayName, 'Claude #1');
  assert.equal(c1.boardId, 'board-a');
  assert.equal(c1.selector, '.btn-pay');
  assert.notEqual(c1.displayColor, c2.displayColor);

  // 2. 第 1 条目完成后，服务端 presence 切换到第 2 条目；若服务端 presence 清空，即使修改单仍有 acked 也不复活
  const derived2 = deriveAgentCursors({
    presenceAgents: [
      { agentId: 'orca-c1', boardId: 'board-b', itemId: 'item-2', batchId: 'batch-1', action: 'editing' },
    ],
    connectedAgents,
    changeItems: [{ ...item1, status: 'done' }, item2],
    changeBatches: [batch],
  });
  assert.equal(derived2[0].boardId, 'board-b');
  assert.equal(derived2[0].selector, '.card-title');
  assert.equal(agentAction({ action: 'editing' }), '修改中');
  assert.equal(agentAction({ action: 'done' }), '已完成');
  assert.equal(agentAction({ action: 'queued' }), '排队中');

  const cleared = deriveAgentCursors({
    presenceAgents: [],
    connectedAgents,
    changeItems: [item1, item2],
    changeBatches: [batch],
  });
  assert.deepEqual(cleared, []);
  assert.equal(renderCursors({ agents: cleared, scene, elementBoxes: {} }), '');

  // 3. 元素边界换算与无锚点回落画板左上角安全位置
  const box = resolveElementWorldBox({
    rect: { x: 30, y: 60, w: 150, h: 60 },
    viewport: { w: 300, h: 600 },
    board: scene.boards[0],
  });
  assert.deepEqual(box, { x: 130, y: 260, w: 150, h: 60 });
  const posFromBox = resolveAgentCursorPosition({ agent: derived1[0], scene, board: scene.boards[0], elementBox: box });
  assert.ok(posFromBox[0] > 130 && posFromBox[1] > 260);
  const fallbackPos = resolveAgentCursorPosition({
    agent: { agentId: 'orca-c1', boardId: 'board-a', fromChangeSheet: true },
    scene,
    board: scene.boards[0],
  });
  assert.deepEqual(fallbackPos, [128, 228]);

  // 4. 光标组件渲染与整板光效 CSS 规则检查（已移除元素级光效）
  const cursorHtml = renderCursors({
    agents: [c1],
    scene,
    elementBoxes: { 'orca-c1': { box } },
  });
  assert.match(cursorHtml, /data-agent-brand="claude"/);
  assert.match(cursorHtml, /agent-brand-svg/);
  assert.match(cursorHtml, /data-agent-cursor-phrase="">/);
  assert.doesNotMatch(cursorHtml, /<strong>/);

  const distCss = loadDistCss();
  assert.ok(distCssHasRule(/\.board-surface-wrap\b/));
  assert.ok(distCssHasRule(/\.agent-board-aurora\b/));
  assert.match(distCss, /--rainbow-gradient:/);
  assert.match(distCss, /@keyframes agent-rainbow\b/);
  assert.doesNotMatch(distCss, /\.agent-element-glow\b/);
  assert.doesNotMatch(distCss, /\.agent-element-aurora-inner\b/);

  // 5. M2: 视口外元素返回 null 不越界渲染流光，部分可见元素裁剪到画板边界
  const outOfViewBox = resolveElementWorldBox({
    rect: { x: 350, y: 100, w: 80, h: 40 },
    viewport: { w: 300, h: 600 },
    board: scene.boards[0],
  });
  assert.equal(outOfViewBox, null);
  const clippedBox = resolveElementWorldBox({
    rect: { x: -20, y: 580, w: 60, h: 60 },
    viewport: { w: 300, h: 600 },
    board: scene.boards[0],
  });
  assert.deepEqual(clippedBox, { x: 100, y: 780, w: 40, h: 20 });

  // 6. boardWork 使用友好品牌名（而非原始 claude-code）并支持多会话 #1/#2 编号
  const singleWork = boardWork({ id: 'board-a' }, [
    { agentId: 'orca-c1', name: 'claude-code', agentType: 'claude', boardId: 'board-a', action: 'editing' },
  ]);
  assert.equal(singleWork.text, 'Claude · 修改中');
  const multiWork = boardWork({ id: 'board-b' }, [
    { agentId: 'orca-c1', name: 'claude-code', agentType: 'claude', boardId: 'board-a', action: 'editing' },
    { agentId: 'orca-c2', name: 'claude-code', agentType: 'claude', boardId: 'board-b', action: 'thinking' },
  ]);
  assert.equal(multiWork.text, 'Claude #2 · 思考中');

  // 7. 光标状态胶囊在所有候选位都与图钉重叠时回退视口内候选位（不因图钉重叠而隐藏）
  const fallbackCapsule = pickCursorTitlePosition({
    candidates: [[120, 120], [200, 200]],
    width: 100,
    height: 30,
    viewportWidth: 1280,
    viewportHeight: 800,
    pins: [{ left: 0, right: 400, top: 0, bottom: 400 }],
  });
  assert.deepEqual(fallbackCapsule, [120, 120]);

  // 8. deriveAgentCursors 支持真实评论 x-anchor.target.css 结构提取元素选择器
  const cssDerived = deriveAgentCursors({
    presenceAgents: [{ agentId: 'orca-c1', boardId: 'board-a', itemId: 'comment:c-1', action: 'editing' }],
    connectedAgents,
    changeItems: [{
      id: 'comment:c-1',
      sceneId: 'board-a',
      anchor: { target: { css: 'body > header > h1', tag: 'H1', text: '购物车' }, x: 0.4, y: 0.2 },
    }],
  });
  assert.equal(cssDerived[0].selector, 'body > header > h1');

  // 9. Issue #69 打磨：元素 borderRadius 传递与光标区域内安全随机游走
  const radiusBox = resolveElementWorldBox({
    rect: { x: 20, y: 40, w: 120, h: 48 },
    viewport: { w: 300, h: 600 },
    board: scene.boards[0],
    borderRadius: 14,
  });
  assert.equal(radiusBox.borderRadius, 14);

  assert.equal(pickElementWanderPoint({ x: 0, y: 0, w: 12, h: 20 }), null);
  let prevRatio = null;
  for (let i = 0; i < 12; i += 1) {
    const pt = pickElementWanderPoint(radiusBox, prevRatio);
    assert.ok(pt.x >= radiusBox.x + radiusBox.w * 0.18 - 1e-6 && pt.x <= radiusBox.x + radiusBox.w * 0.82 + 1e-6);
    assert.ok(pt.y >= radiusBox.y + radiusBox.h * 0.22 - 1e-6 && pt.y <= radiusBox.y + radiusBox.h * 0.78 + 1e-6);
    prevRatio = { rx: pt.rx, ry: pt.ry };
  }

  // 10. Issue #95: 胶囊内多头像紧凑叠放、统一圆底隔离与工作态光环不裁切
  assert.ok(distCssHasRule(/\.agent-avatar-stack>:not\(:first-child\)/, /margin-inline-start:-6px/));
  assert.ok(distCssHasRule(/\.change-sheet-trigger \.agent-avatar-button\b/, /inline-size:20px.*block-size:20px|block-size:20px.*inline-size:20px/));
  assert.ok(distCssHasRule(/\.agent-avatar-button\[data-working=true\]/, /z-index:1\b/));
  assert.ok(distCssHasRule(/\.agent-avatar-activity\b/, /z-index:2\b/));
  assert.doesNotMatch(distCss, /\.change-sheet-trigger \.agent-avatar-static\[data-agent-brand\]/);
});

test('[业务] Issue #132 / #130S: PulsingBorder 品牌紫蓝系收敛、透明底与无 WebGL 优雅降级', () => {
  assert.deepEqual(DEFAULT_AURORA_COLORS, ['#9533ec', '#009bff', '#b684ff']);
  assert.deepEqual(DEFAULT_RAINBOW_STOPS, DEFAULT_AURORA_COLORS);
  assert.equal(supportsWebGL2(), false);

  const inactiveHtml = renderToStaticMarkup(React.createElement(AgentAuroraGlow, { active: false, variant: 'board' }));
  assert.equal(inactiveHtml, '');

  const boardFallbackHtml = renderToStaticMarkup(React.createElement(AgentAuroraGlow, {
    active: true,
    variant: 'board',
    width: 390,
    height: 844,
    borderRadius: 40,
  }));
  assert.match(boardFallbackHtml, /data-rainbow="true"/);
  assert.match(boardFallbackHtml, /data-aurora-variant="board"/);
  assert.match(boardFallbackHtml, /data-aurora-fallback="true"/);
  assert.match(boardFallbackHtml, /--aurora-scale:0\.6/);

  const defaultPreset = resolvePulsingBorderPreset();
  assert.deepEqual(defaultPreset.colors, ['#9533ec', '#009bff', '#b684ff']);
  assert.equal(defaultPreset.colorBack, 'rgba(0,0,0,0)');
  assert.equal(defaultPreset.aspectRatio, 'auto');
  assert.equal(defaultPreset.roundness, OFFICIAL_PULSING_BORDER_DEFAULTS.roundness);
  assert.equal(defaultPreset.thickness, 0.1);
  assert.equal(defaultPreset.softness, 0.75);
  assert.equal(defaultPreset.intensity, 0.2);
  assert.equal(defaultPreset.bloom, 0.25);
  assert.equal(defaultPreset.spots, 4);
  assert.equal(defaultPreset.spotSize, 0.5);
  assert.equal(defaultPreset.pulse, 0.25);
  assert.equal(defaultPreset.smoke, 0.3);
  assert.equal(defaultPreset.smokeSize, 0.6);
  assert.equal(defaultPreset.scale, 0.6);
  assert.equal(defaultPreset.margin, 0);
  assert.equal(defaultPreset.speed, 1);

  const boardPreset = resolvePulsingBorderPreset({ width: 390, height: 844, borderRadius: 40 });
  assert.equal(boardPreset.colorBack, 'rgba(0,0,0,0)');
  assert.equal(boardPreset.aspectRatio, 'auto');
  assert.equal(boardPreset.scale, 0.6);
  assert.ok(Math.abs(boardPreset.roundness - 40 / 195) < 1e-6);

  const squareBoardPreset = resolvePulsingBorderPreset({ width: 1280, height: 800, borderRadius: 0 });
  assert.equal(squareBoardPreset.roundness, 0);
});

test('[业务] 画板四周 AI 光效预设调细调淡，支持自定义参数透传且不影响非 board 变体', () => {
  assert.equal(Object.isFrozen(BOARD_AURORA_GLOW_PRESET), true);
  assert.deepEqual(BOARD_AURORA_GLOW_PRESET, {
    thickness: 0.05,
    bloom: 0.12,
    intensity: 0.12,
    smoke: 0.14,
    smokeSize: 0.42,
    pulse: 0.16,
    opacity: 0.68,
  });

  const customPreset = resolvePulsingBorderPreset({
    thickness: 0.05,
    softness: 0.6,
    intensity: 0.12,
    bloom: 0.12,
    pulse: 0.16,
    smoke: 0.14,
    smokeSize: 0.42,
  });
  assert.equal(customPreset.thickness, 0.05);
  assert.equal(customPreset.softness, 0.6);
  assert.equal(customPreset.intensity, 0.12);
  assert.equal(customPreset.bloom, 0.12);
  assert.equal(customPreset.pulse, 0.16);
  assert.equal(customPreset.smoke, 0.14);
  assert.equal(customPreset.smokeSize, 0.42);

  // 非有限数值回退默认值
  const invalidPreset = resolvePulsingBorderPreset({
    thickness: NaN,
    bloom: undefined,
    intensity: Infinity,
    smoke: null,
    pulse: NaN,
    softness: undefined,
  });
  assert.equal(invalidPreset.thickness, OFFICIAL_PULSING_BORDER_DEFAULTS.thickness);
  assert.equal(invalidPreset.bloom, OFFICIAL_PULSING_BORDER_DEFAULTS.bloom);
  assert.equal(invalidPreset.intensity, OFFICIAL_PULSING_BORDER_DEFAULTS.intensity);
  assert.equal(invalidPreset.smoke, OFFICIAL_PULSING_BORDER_DEFAULTS.smoke);
  assert.equal(invalidPreset.pulse, OFFICIAL_PULSING_BORDER_DEFAULTS.pulse);
  assert.equal(invalidPreset.softness, OFFICIAL_PULSING_BORDER_DEFAULTS.softness);

  // variant="board" 自动应用柔和 opacity
  const boardHtml = renderToStaticMarkup(React.createElement(AgentAuroraGlow, {
    active: true,
    variant: 'board',
    width: 390,
    height: 844,
    borderRadius: 40,
  }));
  assert.match(boardHtml, /opacity:0\.68/);

  // 显式传入 style.opacity 时以调用方为准
  const boardOverrideHtml = renderToStaticMarkup(React.createElement(AgentAuroraGlow, {
    active: true,
    variant: 'board',
    style: { opacity: 0.9 },
  }));
  assert.match(boardOverrideHtml, /opacity:0\.9/);
  assert.doesNotMatch(boardOverrideHtml, /opacity:0\.68/);

  // 非 board 变体不受 BOARD_AURORA_GLOW_PRESET opacity 影响
  const toolbarHtml = renderToStaticMarkup(React.createElement(AgentAuroraGlow, {
    active: true,
    variant: 'toolbar',
    width: 28,
    height: 28,
    borderRadius: 14,
  }));
  assert.doesNotMatch(toolbarHtml, /opacity:0\.68/);
});

test('[业务] Issue #132: 精简为仅整板级光效（无元素互斥）', () => {
  const boardReady = { id: 'board-a', 'x-agent-status': 'ready' };
  const boardBuilding = { id: 'board-a', 'x-agent-status': 'building' };
  const c1 = { agentId: 'orca-c1', name: 'Claude', boardId: 'board-a', action: 'editing', selector: '.btn-pay' };
  const c2 = { agentId: 'orca-c2', name: 'Codex', boardId: 'board-a', action: 'thinking' };

  // 即使 Agent 带有元素 selector，也直接展示整板级光效
  const workSingle = boardWork(boardReady, [c1]);
  assert.ok(workSingle);
  assert.equal(shouldShowBoardGlow({ board: boardReady, work: workSingle }), true);

  // 多 Agent 工作时展示整板级光效
  const workMulti = boardWork(boardReady, [c1, c2]);
  assert.equal(shouldShowBoardGlow({ board: boardReady, work: workMulti }), true);

  // building 状态展示整板级光效
  assert.equal(shouldShowBoardGlow({ board: boardBuilding, work: { text: '构建中' } }), true);

  // 已完成（done）不再触发整板外圈流光
  const workDone = boardWork(boardReady, [{ ...c1, action: 'done' }]);
  assert.equal(shouldShowBoardGlow({ board: boardReady, work: workDone }), false);

  // 无工作态不触发整板光效
  assert.equal(shouldShowBoardGlow({ board: boardReady, work: undefined }), false);

  // orca-direct 直发模式（work.agents 为空）亮整板
  assert.equal(
    shouldShowBoardGlow({ board: boardReady, work: { color: '#435AA8', text: 'Claude · 处理中', agents: [] } }),
    true,
  );

  // 传入 activeGlowBoardIds 时以其为唯一真相源：剔除孤儿 building 与 done 态，仅活跃画板亮流光
  assert.equal(shouldShowBoardGlow({ board: boardBuilding, work: { text: '构建中' }, activeGlowBoardIds: [] }), false);
  assert.equal(shouldShowBoardGlow({ board: boardBuilding, work: { text: '构建中' }, activeGlowBoardIds: new Set() }), false);
  assert.equal(shouldShowBoardGlow({ board: boardBuilding, work: workDone, activeGlowBoardIds: [] }), false);
  assert.equal(shouldShowBoardGlow({ board: boardBuilding, work: { text: '构建中' }, activeGlowBoardIds: ['board-a'] }), true);
  assert.equal(shouldShowBoardGlow({ board: boardReady, work: workSingle, activeGlowBoardIds: new Set(['board-a']) }), true);
  assert.equal(shouldShowBoardGlow({ board: boardReady, work: workSingle, activeGlowBoardIds: new Set(['board-other']) }), false);
});

test('[业务] expandAgentCursorTargets：按 (agentId, targetKey) 展开多目标并兼容旧单目标（#165）', () => {
  const scene = {
    id: 'scene-1',
    boards: [
      { id: 'board-a', x: 0, y: 0, w: 300, h: 600 },
      { id: 'board-b', x: 400, y: 0, w: 300, h: 600 },
    ],
  };
  const sessionAgents = deriveAgentCursors({
    presenceAgents: [
      {
        agentId: 'orca-c1',
        name: 'Claude',
        agentType: 'claude',
        boardId: 'board-a',
        action: 'editing',
        targets: [
          { targetKey: 'item:i1', boardId: 'board-a', itemId: 'i1', selector: '.btn-1', action: 'editing' },
          { targetKey: 'item:i2', boardId: 'board-a', itemId: 'i2', selector: '.btn-2', action: 'editing' },
          { targetKey: 'item:i3', boardId: 'board-b', itemId: 'i3', action: 'thinking' },
        ],
      },
      {
        agentId: 'orca-legacy',
        name: 'Codex',
        agentType: 'codex',
        boardId: 'board-a',
        action: 'editing',
      },
    ],
  });
  assert.equal(sessionAgents.length, 2);

  const expanded = expandAgentCursorTargets(sessionAgents);
  assert.equal(expanded.length, 4);
  assert.deepEqual(
    expanded.map(entry => entry.cursorKey),
    ['orca-c1::item:i1', 'orca-c1::item:i2', 'orca-c1::item:i3', 'orca-legacy::board:board-a'],
  );

  // 同画板光效按 boardId 去重，且 board-a 中同会话多任务不重复计数
  assert.deepEqual(collectActiveGlowBoardIds(sessionAgents), ['board-a', 'board-b']);
  const boardAWork = boardWork(scene.boards[0], sessionAgents);
  assert.equal(boardAWork.agents.length, 2);
  assert.equal(boardAWork.title, 'Claude · 修改中、Codex · 修改中');
  const boardBWork = boardWork(scene.boards[1], sessionAgents);
  assert.equal(boardBWork.agents.length, 1);
  assert.equal(boardBWork.text, 'Claude · 思考中');

  const html = renderCursors({ agents: expanded, scene, elementBoxes: {} });
  assert.equal((html.match(/data-agent-cursor="orca-c1"/g) ?? []).length, 3);
  assert.match(html, /data-target-key="item:i1"/);
  assert.match(html, /data-target-key="item:i2"/);
  assert.match(html, /data-target-key="item:i3"/);
});

test('[业务] resolveCursorOverlapOffsets：同画板重叠光标环形避让且孤立光标不动（#165）', () => {
  const spread = resolveCursorOverlapOffsets([
    { key: 'a1', boardId: 'board-a', x: 100, y: 100 },
    { key: 'a2', boardId: 'board-a', x: 102, y: 101 },
    { key: 'a3', boardId: 'board-a', x: 104, y: 99 },
    { key: 'solo', boardId: 'board-a', x: 300, y: 400 },
    { key: 'other', boardId: 'board-b', x: 100, y: 100 },
  ], { minDistance: 36, spreadRadius: 28 });

  const p1 = spread.get('a1');
  const p2 = spread.get('a2');
  const p3 = spread.get('a3');
  assert.ok(Math.hypot(p1[0] - p2[0], p1[1] - p2[1]) >= 35);
  assert.ok(Math.hypot(p2[0] - p3[0], p2[1] - p3[1]) >= 35);
  assert.ok(Math.hypot(p1[0] - p3[0], p1[1] - p3[1]) >= 35);
  assert.deepEqual(spread.get('solo'), [300, 400]);
  assert.deepEqual(spread.get('other'), [100, 100]);
});

test('[业务] v0.5.0 协作光标三级目标区域、orca-direct 推导、倾角计算与防轮询打断', () => {
  const board = { id: 'board-a', x: 100, y: 200, w: 400, h: 600 };
  const scene = { id: 'scene-1', boards: [board] };

  // 1. WANDERING_ACTIONS 包含 thinking / editing / generating / queued
  for (const act of ['thinking', 'editing', 'generating', 'queued']) {
    assert.equal(WANDERING_ACTIONS.has(act), true, `WANDERING_ACTIONS 应包含 ${act}`);
  }

  // 2. orca-direct 活跃批次（已收宿主回执）自动推导工作态光标，结算后消失
  const directBatch = {
    batchId: 'b-direct-1',
    agentId: 'orca-d1',
    agentLabel: 'Claude',
    status: 'notified',
    hasHostReceipt: true,
    sceneIds: ['board-a'],
    dispatchOptions: { host: 'orca', dispatchMode: 'orca-direct' },
    frozenItems: [
      { id: 'c-1', sceneId: 'board-a', anchor: { x: 0.45, y: 0.35 }, status: 'notified' },
    ],
  };
  const directCursors = deriveAgentCursors({
    presenceAgents: [],
    connectedAgents: [{ agentId: 'orca-d1', agentType: 'claude', name: 'Claude' }],
    changeItems: [{ id: 'c-1', sceneId: 'board-a', anchor: { x: 0.45, y: 0.35 }, status: 'notified' }],
    changeBatches: [directBatch],
  });
  assert.equal(directCursors.length, 1);
  assert.equal(directCursors[0].boardId, 'board-a');
  assert.equal(directCursors[0].action, 'thinking');
  assert.deepEqual(directCursors[0].anchor, { x: 0.45, y: 0.35 });

  const settledDirectCursors = deriveAgentCursors({
    presenceAgents: [],
    connectedAgents: [{ agentId: 'orca-d1', agentType: 'claude', name: 'Claude' }],
    changeItems: [{ id: 'c-1', sceneId: 'board-a', status: 'replied' }],
    changeBatches: [{ ...directBatch, status: 'replied' }],
  });
  assert.deepEqual(settledDirectCursors, []);

  // 3. 三级目标区域推导：元素框 -> 评论/锚点 ±28px 虚拟区 -> 整板主体区 (22%~78% x 22%~72%)
  const elBox = { x: 140, y: 260, w: 180, h: 52 };
  const tier1 = resolveAgentWanderRegion({
    agent: { agentId: 'a1', boardId: 'board-a', itemId: 'i1', selector: '.btn-pay', action: 'editing' },
    board,
    elementBox: elBox,
  });
  assert.equal(tier1.mode, 'element');
  assert.deepEqual(tier1.box, elBox);
  // 280ms 轮询微抖动不改变 key
  const tier1Jitter = resolveAgentWanderRegion({
    agent: { agentId: 'a1', boardId: 'board-a', itemId: 'i1', selector: '.btn-pay', action: 'editing' },
    board,
    elementBox: { ...elBox, x: elBox.x + 0.3, y: elBox.y - 0.2 },
  });
  assert.equal(tier1.key, tier1Jitter.key);
  assert.equal(shouldSnapCursorToTarget({ prevTargetKey: tier1.key, nextTargetKey: tier1Jitter.key, isWandering: true }), false);

  // Tier 2: 评论锚点虚拟区（近边缘自动裁切在画板内）
  const tier2 = resolveAgentWanderRegion({
    agent: { agentId: 'a1', boardId: 'board-a', itemId: 'c-1', anchor: { x: 0.02, y: 0.5 }, action: 'editing' },
    board,
    elementBox: null,
  });
  assert.equal(tier2.mode, 'anchor');
  assert.ok(tier2.box.x >= board.x && tier2.box.x + tier2.box.w <= board.x + board.w);
  assert.ok(tier2.box.y >= board.y && tier2.box.y + tier2.box.h <= board.y + board.h);
  const anchorPt = pickWanderPoint(tier2, null, () => 0.5);
  assert.ok(anchorPt.x >= tier2.box.x && anchorPt.x <= tier2.box.x + tier2.box.w);

  // Tier 3: 整板巡游区（22%~78% x 22%~72%），且工作态整板初始定位在主体区而非左上角
  const wholeBoardAgent = { agentId: 'a1', boardId: 'board-a', fromChangeSheet: true, action: 'thinking' };
  const tier3 = resolveAgentWanderRegion({ agent: wholeBoardAgent, board, elementBox: null });
  assert.equal(tier3.mode, 'board');
  assert.ok(Math.abs(tier3.box.x - (board.x + board.w * 0.22)) < 1e-6);
  assert.ok(Math.abs(tier3.box.w - board.w * 0.56) < 1e-6);
  assert.ok(Math.abs(tier3.box.y - (board.y + board.h * 0.22)) < 1e-6);
  assert.ok(Math.abs(tier3.box.h - board.h * 0.50) < 1e-6);
  const wholeStart = resolveAgentCursorPosition({ agent: wholeBoardAgent, scene, board });
  assert.deepEqual(wholeStart, [board.x + board.w * 0.5, board.y + board.h * 0.46]);

  // 目标切换时立即触发飞入
  assert.equal(shouldSnapCursorToTarget({ prevTargetKey: tier1.key, nextTargetKey: tier2.key, isWandering: true }), true);
  assert.equal(shouldSnapCursorToTarget({ prevTargetKey: tier1.key, nextTargetKey: tier1.key, isWandering: false }), true);

  // 4. Magic UI SmoothCursor 全向转向算法（校准指针尖端 +135°、跨 ±180° 连续累加不抽搐）
  assert.equal(computeSmoothCursorRotation({ vx: 0, vy: 0 }).moving, false);
  assert.equal(computeSmoothCursorRotation({ vx: 5, vy: 5 }).moving, false);
  assert.equal(computeSmoothCursorRotation({ vx: NaN, vy: 100 }).moving, false);
  const moveRight = computeSmoothCursorRotation({ vx: 200, vy: 0, previousAngle: 0, accumulatedRotation: 0 });
  assert.equal(moveRight.moving, true);
  assert.ok(Math.abs(moveRight.angle - 135) < 1e-6);
  assert.ok(Math.abs(moveRight.accumulatedRotation - 135) < 1e-6);
  const moveDown = computeSmoothCursorRotation({
    vx: 0,
    vy: 200,
    previousAngle: moveRight.angle,
    accumulatedRotation: moveRight.accumulatedRotation,
  });
  assert.ok(Math.abs(moveDown.angle - 225) < 1e-6);
  assert.ok(Math.abs(moveDown.accumulatedRotation - 225) < 1e-6);
  // 跨 ±180° 边界应走最短角路径而非跳变 ~360°
  const crossBoundary = computeSmoothCursorRotation({
    vx: -200,
    vy: 20,
    previousAngle: 310,
    accumulatedRotation: 310,
  });
  assert.ok(Math.abs(crossBoundary.accumulatedRotation - 310) <= 180);

  // 5. 极简光标胶囊：仅展示图标 + 情感化随机短词（不渲染会话名与机械词），显式 label 优先
  assert.equal(CURSOR_EMOTIONAL_PHRASES.length, 8);
  const pickedNext = pickCursorEmotionalPhrase(CURSOR_EMOTIONAL_PHRASES[0], () => 0);
  assert.notEqual(pickedNext, CURSOR_EMOTIONAL_PHRASES[0]);
  const html = renderCursors({ agents: directCursors, scene, elementBoxes: {} });
  assert.match(html, /data-agent-pointer-svg=""/);
  assert.match(html, /data-wander-mode="anchor"/);
  assert.doesNotMatch(html, /<strong>/, '光标胶囊不再渲染会话名称 strong');
  assert.doesNotMatch(html, /思考中|修改中/, '光标胶囊不再展示机械状态词');
  const phraseMatch = html.match(/data-agent-cursor-phrase="">([^<]+)</);
  assert.ok(phraseMatch && CURSOR_EMOTIONAL_PHRASES.includes(phraseMatch[1]), '无自定义 label 时展示情感化随机短词');

  const customLabelHtml = renderCursors({
    agents: [{ ...directCursors[0], label: '重构支付页' }],
    scene,
    elementBoxes: {},
  });
  assert.match(customLabelHtml, /data-agent-cursor-phrase="">重构支付页</);
});

test('[业务] agent-presence：多目标展开与场景过滤剥离顶层定位字段 → targets[1] 不继承 targets[0] 定位属性（#165）', () => {
  const agent = {
    agentId: 'claude-multi',
    name: 'Claude',
    color: '#7c3aed',
    boardId: 'board-a',
    sceneId: 'scene-a',
    itemId: 'item-a',
    selector: '.hero > button.primary',
    anchor: { x: 0.25, y: 0.4 },
    x: 0.25,
    y: 0.4,
    route: '/home',
    action: 'editing',
    targets: [
      {
        targetKey: 'item:item-a',
        boardId: 'board-a',
        sceneId: 'scene-a',
        itemId: 'item-a',
        selector: '.hero > button.primary',
        anchor: { x: 0.25, y: 0.4 },
        x: 0.25,
        y: 0.4,
        route: '/home',
        action: 'editing',
      },
      {
        targetKey: 'board:board-b',
        boardId: 'board-b',
        action: 'thinking',
      },
      {
        targetKey: 'scene:scene-c',
        sceneId: 'scene-c',
        x: 420,
        y: 180,
        action: 'generating',
      },
    ],
  };

  const expanded = expandAgentCursorTargets([agent]);
  assert.equal(expanded.length, 3);
  const boardB = expanded.find(entry => entry.targetKey === 'board:board-b');
  assert.equal(boardB.boardId, 'board-b');
  assert.equal(boardB.sceneId, undefined);
  assert.equal(boardB.itemId, undefined);
  assert.equal(boardB.selector, undefined);
  assert.equal(boardB.anchor, undefined);
  assert.equal(boardB.x, undefined);
  assert.equal(boardB.y, undefined);
  assert.equal(boardB.route, undefined);

  const sceneC = expanded.find(entry => entry.targetKey === 'scene:scene-c');
  assert.equal(sceneC.boardId, undefined);
  assert.equal(sceneC.sceneId, 'scene-c');
  assert.equal(sceneC.x, 420);
  assert.equal(sceneC.y, 180);
  assert.equal(sceneC.selector, undefined);

  // agentInScene 判定 scene-c 时不会因为继承顶层 boardId: 'board-a' 而误判为不在 scene-c
  assert.equal(agentInScene(agent, { id: 'scene-c', boards: [{ id: 'board-c' }] }), true);
  assert.equal(agentInScene(agent, { id: 'scene-d', boards: [{ id: 'board-d' }] }), false);
});

test('[业务] deriveAgentCursors：orcaState=working 且无显式 presence 时补齐 lastBoardId 兜底（#197）', () => {
  const connected = [
    { agentId: 's-working', name: 'Claude', orcaState: 'working', lastBoardId: 'board-1', lastSceneId: 'scene-1' },
    { agentId: 's-working-2', name: 'Codex', orcaState: 'working', lastBoardId: 'board-1' },
    { agentId: 's-idle', name: 'Gemini', orcaState: 'done', lastBoardId: 'board-2' },
    { agentId: 's-no-board', name: 'Other', orcaState: 'working', lastBoardId: null },
    { agentId: 's-explicit', name: 'Explicit', orcaState: 'working', lastBoardId: 'board-3' },
  ];
  const explicitPresence = [
    { agentId: 's-explicit', name: 'Explicit', boardId: 'board-4', action: 'reviewing' },
  ];
  const derived = deriveAgentCursors({ presenceAgents: explicitPresence, connectedAgents: connected });
  const ids = derived.map(a => a.agentId);
  assert.deepEqual(ids, ['s-explicit', 's-working', 's-working-2']);
  assert.equal(derived.find(a => a.agentId === 's-explicit').boardId, 'board-4');
  assert.equal(derived.find(a => a.agentId === 's-working').boardId, 'board-1');
  assert.equal(derived.find(a => a.agentId === 's-working').action, 'editing');
  assert.notEqual(
    derived.find(a => a.agentId === 's-working').displayColor,
    derived.find(a => a.agentId === 's-working-2').displayColor,
  );
  // 同板光效去重：s-working 与 s-working-2 同在 board-1 只返回 1 个 board-1
  assert.deepEqual(collectActiveGlowBoardIds(derived, []).sort(), ['board-1', 'board-4']);
  // 展开光标项保留全部会话
  const expanded = expandAgentCursorTargets(derived);
  assert.equal(expanded.length, 3);
});

