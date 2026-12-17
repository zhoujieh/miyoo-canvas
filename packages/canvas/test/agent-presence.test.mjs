import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { agentDisplayColor, agentPalette, assignAgentColors } from '../src/agents/agent-palette.mjs';
import { loadBundledModule } from './esbuild-test-helper.mjs';

const {
  readPresence,
  cursorWorldPoint,
  boardWork,
  shouldShowBoardGlow,
  deriveAgentCursors,
  resolveElementWorldBox,
  resolveAgentCursorPosition,
  agentAction,
} = await loadBundledModule('src/agents/agent-presence.jsx');

const { AgentElementGlowLayer } = await loadBundledModule('src/agents/agent-element-glow.jsx');
const {
  AgentAuroraGlow,
  DEFAULT_RAINBOW_STOPS,
  resolvePulsingBorderPreset,
  supportsWebGL2,
} = await loadBundledModule('src/agents/agent-aurora-glow.jsx');

const { AgentCursorsLayer, pickCursorTitlePosition, pickElementWanderPoint } = await loadBundledModule(
  'src/agents/agent-cursors.jsx',
);

const renderGlow = props => renderToStaticMarkup(React.createElement(AgentElementGlowLayer, props));
const renderCursors = props => renderToStaticMarkup(React.createElement(AgentCursorsLayer, props));

test('Presence 快照解析与场景内的画板/世界坐标换算', () => {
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

test('画板工作态支持多个 Agent、构建占位和完成态', () => {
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

test('自定义协作者色只接受项目色板，身份回退稳定', () => {
  const agent = { agentId: 'alpha', color: '#9533EC' };
  assert.equal(agentPalette.length, 6);
  assert.ok(agentPalette.includes(agentDisplayColor(agent)));
  assert.equal(agentDisplayColor(agent), agentDisplayColor({ ...agent, color: '#009BFF' }));
  assert.equal(agentDisplayColor({ ...agent, color: agentPalette[4].toLowerCase() }), agentPalette[4]);
});

test('同色偏好会让位，心跳与新增成员不会改动已分配的颜色', () => {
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
  assert.equal(renderGlow({ targets: [] }), '');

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

  // 4. 元素流光组件渲染与 CSS 降级规则检查
  const glowHtml = renderGlow({
    targets: [{ agentId: 'orca-c1', color: '#435AA8', boardId: 'board-a', itemId: 'item-1', selector: '.btn-pay', box, active: true }],
  });
  assert.match(glowHtml, /data-agent-glow="orca-c1"/);
  assert.match(glowHtml, /data-agent-selector="\.btn-pay"/);
  const glowOffHtml = renderGlow({
    targets: [{ agentId: 'orca-c1', color: '#435AA8', boardId: 'board-a', itemId: 'item-1', selector: '.btn-pay', box, active: false }],
  });
  assert.equal(glowOffHtml.includes('data-agent-glow="orca-c1"'), false);

  const cursorHtml = renderCursors({
    agents: [c1],
    scene,
    elementBoxes: { 'orca-c1': { box } },
  });
  assert.match(cursorHtml, /data-agent-brand="claude"/);
  assert.match(cursorHtml, /agent-brand-svg/);
  assert.match(cursorHtml, /修改中/);

  const css = await readFile(new URL('../src/ui/agent-presence.css', import.meta.url), 'utf8');
  assert.match(css, /\.agent-board-aurora/);
  assert.match(css, /linear-gradient/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.match(css, /\.agent-element-aurora-inner/);
  assert.doesNotMatch(css, /\.agent-element-glow::after/);
  assert.doesNotMatch(css, /rgba\(217,\s*101,\s*112/);
  assert.match(css, /--rainbow-gradient:/);
  assert.match(css, /@keyframes agent-rainbow/);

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
  const cursorsSource = await readFile(new URL('../src/agents/agent-cursors.jsx', import.meta.url), 'utf8');
  assert.doesNotMatch(cursorsSource, /node\.style\.visibility\s*=\s*position\s*\?\s*''\s*:\s*'hidden'/);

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

  // 9. Issue #69 打磨：元素 borderRadius 传递与缩放变量、光标区域内安全随机游走
  const radiusBox = resolveElementWorldBox({
    rect: { x: 20, y: 40, w: 120, h: 48 },
    viewport: { w: 300, h: 600 },
    board: scene.boards[0],
    borderRadius: 14,
  });
  assert.equal(radiusBox.borderRadius, 14);
  const radiusGlowHtml = renderGlow({
    targets: [{ agentId: 'orca-c1', color: '#435AA8', boardId: 'board-a', selector: '.btn-pay', box: radiusBox, active: true }],
  });
  assert.match(radiusGlowHtml, /--agent-glow-radius:14px/);

  assert.equal(pickElementWanderPoint({ x: 0, y: 0, w: 12, h: 20 }), null);
  let prevRatio = null;
  for (let i = 0; i < 12; i += 1) {
    const pt = pickElementWanderPoint(radiusBox, prevRatio);
    assert.ok(pt.x >= radiusBox.x + radiusBox.w * 0.18 - 1e-6 && pt.x <= radiusBox.x + radiusBox.w * 0.82 + 1e-6);
    assert.ok(pt.y >= radiusBox.y + radiusBox.h * 0.22 - 1e-6 && pt.y <= radiusBox.y + radiusBox.h * 0.78 + 1e-6);
    prevRatio = { rx: pt.rx, ry: pt.ry };
  }

  // 10. Issue #95: 胶囊内多头像紧凑叠放、统一圆底隔离与工作态光环不裁切
  assert.match(css, /\.agent-avatar-stack\s*>\s*:not\(:first-child\)\s*\{[^}]*margin-inline-start:\s*-6px;/);
  assert.match(css, /\.change-sheet-trigger\s+\.agent-avatar-button\s*\{[^}]*inline-size:\s*20px;[^}]*block-size:\s*20px;/);
  assert.match(css, /\.agent-avatar-button\[data-working="true"\]\s*\{[^}]*z-index:\s*1;/);
  assert.match(css, /\.agent-avatar-activity\s*\{[^}]*z-index:\s*2;[^}]*inline-size:\s*6px;[^}]*block-size:\s*6px;/);
  assert.doesNotMatch(css, /\.change-sheet-trigger\s+\.agent-avatar-static\[data-agent-brand\]/);
});

test('Issue #132: PulsingBorder 透明底封装、粗细差异化调校与无 WebGL 优雅降级', () => {
  assert.equal(DEFAULT_RAINBOW_STOPS.length, 5);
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

  const elementGlowHtml = renderGlow({
    targets: [{ agentId: 'orca-c1', color: '#3B82F6', boardId: 'board-a', selector: '.btn-pay', box: { x: 10, y: 20, w: 120, h: 40, borderRadius: 8 }, active: true }],
  });
  assert.match(elementGlowHtml, /class="agent-element-aurora-inner"/);
  assert.match(elementGlowHtml, /data-aurora-fallback="true"/);
  assert.match(elementGlowHtml, /data-aurora-variant="element"/);

  const boardPreset = resolvePulsingBorderPreset({ variant: 'board', width: 390, height: 844, borderRadius: 40 });
  const smallElPreset = resolvePulsingBorderPreset({ variant: 'element', width: 120, height: 36, borderRadius: 8 });
  const largeElPreset = resolvePulsingBorderPreset({ variant: 'element', width: 320, height: 240, borderRadius: 16 });
  assert.equal(boardPreset.colorBack, 'rgba(0,0,0,0)');
  assert.equal(smallElPreset.colorBack, 'rgba(0,0,0,0)');
  assert.ok(smallElPreset.bloom < boardPreset.bloom);
  assert.ok(smallElPreset.smoke < boardPreset.smoke);
  assert.ok(smallElPreset.intensity < boardPreset.intensity);
  assert.ok(largeElPreset.thickness < smallElPreset.thickness);
  assert.ok(boardPreset.roundness > 0 && boardPreset.roundness <= 1);
  assert.ok(smallElPreset.roundness > 0 && smallElPreset.roundness <= 1);
});

test('Issue #132: 画板与元素高亮互斥降噪逻辑', () => {
  const boardReady = { id: 'board-a', 'x-agent-status': 'ready' };
  const boardBuilding = { id: 'board-a', 'x-agent-status': 'building' };
  const c1 = { agentId: 'orca-c1', name: 'Claude', boardId: 'board-a', action: 'editing', selector: '.btn-pay' };
  const c2 = { agentId: 'orca-c2', name: 'Codex', boardId: 'board-a', action: 'editing' };

  // 单 Agent 且已命中有效元素框：仅亮元素，不亮整板
  const workSingle = boardWork(boardReady, [c1]);
  assert.ok(workSingle);
  assert.equal(
    shouldShowBoardGlow({
      board: boardReady,
      work: workSingle,
      glowTargets: [{ agentId: 'orca-c1', boardId: 'board-a', box: { x: 10, y: 20, w: 120, h: 40 }, active: true }],
    }),
    false,
  );

  // 多 Agent 时若存在未命中元素框的活跃 Agent（无 selector / 找不到 DOM 框）：回退亮整板
  const workMulti = boardWork(boardReady, [c1, c2]);
  assert.equal(
    shouldShowBoardGlow({
      board: boardReady,
      work: workMulti,
      glowTargets: [{ agentId: 'orca-c1', boardId: 'board-a', box: { x: 10, y: 20, w: 120, h: 40 }, active: true }],
    }),
    true,
  );

  // 元素框处于 active: false（淡出态）或属于其他画板：回退亮整板
  assert.equal(
    shouldShowBoardGlow({
      board: boardReady,
      work: workSingle,
      glowTargets: [{ agentId: 'orca-c1', boardId: 'board-a', box: { x: 10, y: 20, w: 120, h: 40 }, active: false }],
    }),
    true,
  );

  // building 状态即使有元素框也亮整板
  assert.equal(
    shouldShowBoardGlow({
      board: boardBuilding,
      work: workSingle,
      glowTargets: [{ agentId: 'orca-c1', boardId: 'board-a', box: { x: 10, y: 20, w: 120, h: 40 }, active: true }],
    }),
    true,
  );

  // 已完成（done）不再触发整板外圈闪烁
  const workDone = boardWork(boardReady, [{ ...c1, action: 'done' }]);
  assert.equal(shouldShowBoardGlow({ board: boardReady, work: workDone, glowTargets: [] }), false);

  // orca-direct 直发模式（work.agents 为空）亮整板
  assert.equal(
    shouldShowBoardGlow({ board: boardReady, work: { color: '#435AA8', text: 'Claude · 处理中', agents: [] }, glowTargets: [] }),
    true,
  );
});
