import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  FLOW_LINK_FOLLOW_DURATION_MS,
  buildDualPerimeterPaths,
  buildLinkPulseSegments,
  computeLinkEmphasis,
  linkEmphasisState,
  projectPointToRoundedRect,
  resolveLinkPulseState,
} from '../../src/flow/flow-links-model.mjs';
import { executeDeleteLinks, executePropertyCommit, planPropertyRestore } from '../../src/canvas/property-history.mjs';

const edges = [
  { id: 'e1', from: 'a', to: 'b', label: '去结算' },
  { id: 'e2', from: 'b', to: 'c', label: '去支付' },
  { id: 'e3', from: 'd', to: 'e', label: '看物流' },
];

test('computeLinkEmphasis 遵循优先级：单线焦点（含入口悬停）> 选中连线 > 悬停画板 > 选中画板 > 常态', () => {
  const idle = computeLinkEmphasis({ edges });
  assert.equal(idle.active, false);
  assert.equal(linkEmphasisState(idle, 'e1'), 'normal');

  // 选中画板 b：高亮 e1、e2，弱化无关的 e3
  const boardSel = computeLinkEmphasis({ edges, selectedBoardIds: new Set(['b']) });
  assert.equal(boardSel.active, true);
  assert.equal(linkEmphasisState(boardSel, 'e1'), 'highlighted');
  assert.equal(linkEmphasisState(boardSel, 'e2'), 'highlighted');
  assert.equal(linkEmphasisState(boardSel, 'e3'), 'dimmed');

  // 悬停画板 d 优先于选中画板 b
  const boardHover = computeLinkEmphasis({ edges, selectedBoardIds: new Set(['b']), hoveredBoardId: 'd' });
  assert.equal(linkEmphasisState(boardHover, 'e3'), 'highlighted');
  assert.equal(linkEmphasisState(boardHover, 'e1'), 'dimmed');

  // 选中连线 e2 优先于悬停画板
  const linkSel = computeLinkEmphasis({ edges, hoveredBoardId: 'd', selectedLinkId: 'e2' });
  assert.equal(linkEmphasisState(linkSel, 'e2'), 'highlighted');
  assert.equal(linkEmphasisState(linkSel, 'e3'), 'dimmed');

  // Hover 画板内已连线入口元素（hoveredAnchorLinkId）仅高亮对应连线
  const anchorHover = computeLinkEmphasis({ edges, selectedBoardIds: new Set(['a']), hoveredBoardId: 'a', hoveredAnchorLinkId: 'e1' });
  assert.equal(linkEmphasisState(anchorHover, 'e1'), 'highlighted');
  assert.equal(linkEmphasisState(anchorHover, 'e2'), 'dimmed');
  assert.equal(linkEmphasisState(anchorHover, 'e3'), 'dimmed');

  // 拖动或编辑标签时锁定单线焦点
  const dragging = computeLinkEmphasis({ edges, hoveredLinkId: 'e1', draggingLinkId: 'e3' });
  assert.equal(linkEmphasisState(dragging, 'e3'), 'highlighted');
  assert.equal(linkEmphasisState(dragging, 'e1'), 'dimmed');
});

test('[撤销] 连线文字、沿线位置持久化与删除支持撤销和重做', async () => {
  let current = {
    canvas: {
      schema: 'miyoo/0',
      scenes: [{ id: 'a' }, { id: 'b' }],
      links: [
        { id: 'e1', kind: 'navigate', from: 'a', to: 'b', label: '旧文案' },
        { id: 'e2', kind: 'navigate', from: 'b', to: 'a', label: '返回' },
      ],
    },
    layout: { schema: 'miyoo/0', nodes: {} },
    etags: { canvas: 'c1', layout: 'l1' },
  };
  const calls = [];
  const patchDocument = async (name, body) => {
    calls.push({ name, body });
    if (name === 'canvas') {
      if (body.link) {
        const target = current.canvas.links.find(item => item.id === body.link);
        for (const [k, v] of Object.entries(body.changes)) {
          if (v === null) delete target[k];
          else target[k] = v;
        }
      } else if (body.op === 'deleteLinks') {
        const set = new Set(body.ids);
        current.canvas.links = current.canvas.links.filter(item => !set.has(item.id));
      } else if (body.op === 'restoreLinks') {
        for (const { index, item } of body.links) {
          current.canvas.links.splice(index, 0, structuredClone(item));
        }
      }
    }
    return { ok: true, data: structuredClone(current.canvas) };
  };

  // 1. 更新文字与 labelPosition 并生成可撤销历史
  const edited = await executePropertyCommit({
    data: current,
    patchDocument,
    target: { link: 'e1' },
    changes: { label: '新文案', labelPosition: 0.32 },
    order: 1,
  });
  assert.equal(edited.ok, true);
  assert.equal(current.canvas.links[0].label, '新文案');
  assert.equal(current.canvas.links[0].labelPosition, 0.32);

  const undoEdit = planPropertyRestore(edited.entry, current, false);
  assert.equal(undoEdit.ok, true);
  assert.deepEqual(undoEdit.canvasBody, { link: 'e1', changes: { label: '旧文案', labelPosition: null } });

  // 2. 删除连线并验证 Undo（restoreLinks）与 Redo（deleteLinks）
  const deleted = await executeDeleteLinks({
    data: current,
    patchDocument,
    ids: ['e1'],
    order: 2,
  });
  assert.equal(deleted.ok, true);
  assert.deepEqual(current.canvas.links.map(l => l.id), ['e2']);

  const undoDelete = planPropertyRestore(deleted.entry, current, false);
  assert.equal(undoDelete.ok, true);
  assert.equal(undoDelete.canvasBody.op, 'restoreLinks');
  assert.equal(undoDelete.canvasBody.links[0].index, 0);
  assert.equal(undoDelete.canvasBody.links[0].item.id, 'e1');

  await patchDocument('canvas', undoDelete.canvasBody);
  assert.deepEqual(current.canvas.links.map(l => l.id), ['e1', 'e2']);

  const redoDelete = planPropertyRestore(deleted.entry, current, true);
  assert.equal(redoDelete.ok, true);
  assert.deepEqual(redoDelete.canvasBody, { op: 'deleteLinks', ids: ['e1'] });
});

test('连线标签白色文字在深浅主题均达标 WCAG AA (>= 4.5:1)，删除按钮去边框且按变量缩小居中叉号', () => {
  const srgbToLinear = channel => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const contrastWithWhite = hex => {
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    const lum = 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
    return (1 + 0.05) / (lum + 0.05);
  };

  const tokensCss = readFileSync(new URL('../../src/tokens.css', import.meta.url), 'utf8');
  const labelBgs = [...tokensCss.matchAll(/--flow-link-label-bg:\s*(#[0-9a-fA-F]{6})\s*;/g)].map(m => m[1]);
  assert.ok(labelBgs.length >= 2, 'tokens.css 应定义浅色与深色主题 --flow-link-label-bg');
  for (const hex of labelBgs) {
    const ratio = contrastWithWhite(hex);
    assert.ok(ratio >= 4.5, `白色文字在 ${hex} 上对比度必须 >= 4.5，实际 ${ratio.toFixed(2)}`);
  }

  const flowCss = readFileSync(new URL('../../src/flow/flow-links.css', import.meta.url), 'utf8');
  assert.match(flowCss, /\.flow-link-label\s*\{[^}]*color:\s*var\(--colors-white\)/);
  assert.match(flowCss, /\.flow-link-label\s*\{[^}]*background:\s*var\(--flow-link-label-bg/);
  assert.match(flowCss, /\.flow-link-label\s*\{[^}]*display:\s*inline-flex/);
  assert.match(flowCss, /\.flow-link-label\s*\{[^}]*align-items:\s*center/);
  assert.match(flowCss, /\.flow-link-label\s*\{[^}]*text-align:\s*center/);
  assert.match(flowCss, /\.flow-link-label\s*\{[^}]*white-space:\s*pre-wrap/);
  assert.match(flowCss, /\.flow-link-label-input\s*\{[^}]*background:\s*transparent/);
  assert.match(flowCss, /\.flow-link-label-input\s*\{[^}]*border:\s*0/);
  assert.match(flowCss, /\.flow-link-delete\s*\{[^}]*border:\s*0/);
  assert.match(flowCss, /\.flow-link-delete\s*\{[^}]*box-shadow:\s*none/);
  assert.match(flowCss, /\.flow-link-delete\s*\{[^}]*background:\s*color-mix\(in srgb,\s*var\(--colors-text\)\s+\d+%,\s*var\(--colors-surface\)\)/);
  assert.match(flowCss, /\.flow-link-delete\s*\{[^}]*color:\s*var\(--colors-text-secondary\)/);
  assert.match(flowCss, /\.flow-link-delete\s*\{[^}]*display:\s*grid/);
  assert.match(flowCss, /\.flow-link-delete\s+svg\s*\{[^}]*width:\s*var\(--delete-icon-size\)/);
  assert.doesNotMatch(flowCss, /\.flow-link-delete:hover\s*\{[^}]*border-color:/);
  assert.match(flowCss, /\.flow-link-delete:hover\s*\{[^}]*color:\s*var\(--colors-danger\)/);
  assert.match(flowCss, /\.flow-link-delete:hover\s*\{[^}]*background:\s*color-mix\(in srgb,\s*var\(--colors-danger\)/);

  const flowJsx = readFileSync(new URL('../../src/flow/flow-links.jsx', import.meta.url), 'utf8');
  assert.match(flowJsx, /<textarea[\s\S]*cols=\{1\}[\s\S]*data-testid="flow-link-label-input"/);
  assert.match(flowJsx, /className="flow-link-label flow-link-label--editing"/);
  assert.doesNotMatch(flowJsx, /88\s*\/\s*zoom/, '编辑容器不应使用固定最小宽度 88 / zoom 强撑');
  assert.match(flowCss, /\.flow-link-label-input\s*\{[^}]*width:\s*0;\s*min-width:\s*100%/);
  assert.match(flowJsx, /const handleLabelClick = event => \{[\s\S]*?actions\?\.selectLink\?\.\(data\.id,\s*\{\s*follow:\s*false\s*\}\);[\s\S]*?\};/);
  const labelClickBody = flowJsx.match(/const handleLabelClick = event => \{([\s\S]*?)\n  \};/)?.[1] ?? '';
  assert.doesNotMatch(labelClickBody, /scheduleFollow/, '点击连线文字标签不得触发 scheduleFollow 镜头跳转');
  assert.match(flowJsx, /className="flow-link-label"[\s\S]*?onClick=\{handleLabelClick\}/);
});

test('元素锚点引线层高于画板内容层，节点容器不建多余层叠上下文，起点圆点不透明白底清晰可见', () => {
  const flowCss = readFileSync(new URL('../../src/flow/flow-links.css', import.meta.url), 'utf8');
  const agentCss = readFileSync(new URL('../../src/ui/agent-presence.css', import.meta.url), 'utf8');

  const boardSurfaceZ = Number(agentCss.match(/\.board-surface-wrap\s*>\s*\.board-surface\s*\{[^}]*z-index:\s*(\d+)/)?.[1] ?? 0);
  const leadsZ = Number(flowCss.match(/\.flow-link-leads\s*\{[^}]*z-index:\s*(\d+)/)?.[1] ?? 0);
  assert.ok(leadsZ > boardSurfaceZ, `.flow-link-leads z-index (${leadsZ}) 必须大于 .board-surface (${boardSurfaceZ})，避免引线与起点圆点被画板内容遮挡`);
  assert.match(flowCss, /\.flow-link-leads\s*\{[^}]*pointer-events:\s*none/);
  assert.match(flowCss, /\.flow-link-dot\s*\{[^}]*fill:\s*var\(--colors-white\)[^}]*opacity:\s*1/);

  const nodesBlock = flowCss.match(/\.flow-viewport\s+\.react-flow__nodes\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.doesNotMatch(nodesBlock, /z-index\s*:/, '.react-flow__nodes 不得声明 z-index，避免建层叠上下文把 Section 抬到连线之上或压住自由元素');
});

test('连线 hover / 点击定位脉冲状态切换与恢复：仅作用于当前交互连线，编辑/拖拽时不触发，点击优先级高于悬停', () => {
  assert.ok(
    FLOW_LINK_FOLLOW_DURATION_MS >= 900 && FLOW_LINK_FOLLOW_DURATION_MS <= 1050,
    `点击定位全时长应控制在 900–1050ms，实际 ${FLOW_LINK_FOLLOW_DURATION_MS}ms`,
  );

  // 常态无脉冲、不加粗
  assert.deepEqual(resolveLinkPulseState({}), { mode: null, strokeMultiplier: 1 });

  // hover 时轻度加粗并启用 hover 流光脉冲
  const hoverState = resolveLinkPulseState({ hovered: true });
  assert.equal(hoverState.mode, 'hover');
  assert.ok(hoverState.strokeMultiplier > 1 && hoverState.strokeMultiplier < 1.5);

  // 移开 hover 立即恢复默认
  assert.deepEqual(resolveLinkPulseState({ hovered: false }), { mode: null, strokeMultiplier: 1 });

  // 编辑或拖动标签时不跑悬停脉冲
  assert.deepEqual(resolveLinkPulseState({ hovered: true, editing: true }), { mode: null, strokeMultiplier: 1 });
  assert.deepEqual(resolveLinkPulseState({ hovered: true, dragging: true }), { mode: null, strokeMultiplier: 1 });

  // 点击定位（following）优先级高于 hover，且加粗更清晰
  const followState = resolveLinkPulseState({ hovered: true, following: true });
  assert.equal(followState.mode, 'follow');
  assert.ok(followState.strokeMultiplier > hoverState.strokeMultiplier);

  // computeLinkEmphasis 中 followingLinkId 锁定当前定位连线，弱化无关连线
  const followingEmphasis = computeLinkEmphasis({
    edges,
    selectedBoardIds: new Set(['b']),
    hoveredLinkId: 'e1',
    followingLinkId: 'e2',
  });
  assert.equal(linkEmphasisState(followingEmphasis, 'e2'), 'highlighted');
  assert.equal(linkEmphasisState(followingEmphasis, 'e1'), 'dimmed');
  assert.equal(linkEmphasisState(followingEmphasis, 'e3'), 'dimmed');
});

test('目标画板落点双路包抄几何：从箭头落点分顺/逆时针各走半圈在对侧精确汇合，覆盖圆角、直角与缺省落点', () => {
  const pathEndpoints = d => {
    const startMatch = d.match(/^M\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/);
    const nums = [...d.matchAll(/-?\d+(?:\.\d+)?/g)].map(m => Number(m[0]));
    return {
      start: { x: Number(startMatch[1]), y: Number(startMatch[2]) },
      end: { x: nums[nums.length - 2], y: nums[nums.length - 1] },
    };
  };

  // 1. 圆角画板左侧落点（非中点）
  const w = 320;
  const h = 640;
  const r = 36;
  const leftHit = buildDualPerimeterPaths({ width: w, height: h, radius: r, point: { x: 0, y: 180 }, side: 'left' });
  assert.ok(leftHit);
  const expectedPerimeter = 2 * (w - 2 * r) + 2 * (h - 2 * r) + 2 * Math.PI * r;
  assert.ok(Math.abs(leftHit.perimeter - expectedPerimeter) < 1e-4);
  assert.ok(Math.abs(leftHit.halfPerimeter - expectedPerimeter / 2) < 1e-4);
  assert.deepEqual(leftHit.start, { x: 0, y: 180 });
  assert.deepEqual(leftHit.end, { x: 320, y: 460 });

  const cwEnds = pathEndpoints(leftHit.cwPath);
  const ccwEnds = pathEndpoints(leftHit.ccwPath);
  assert.deepEqual(cwEnds.start, leftHit.start);
  assert.deepEqual(ccwEnds.start, leftHit.start);
  assert.deepEqual(cwEnds.end, leftHit.end);
  assert.deepEqual(ccwEnds.end, leftHit.end);
  assert.match(leftHit.cwPath, /A 36 36 0 0 1 /);
  assert.match(leftHit.ccwPath, /A 36 36 0 0 0 /);
  assert.notEqual(leftHit.cwPath, leftHit.ccwPath);

  // 2. 贴近圆角区域的落点应投影到圆弧上并保持对称汇合
  const cornerProj = projectPointToRoundedRect({ width: w, height: h, radius: r, point: { x: 4, y: 4 } });
  assert.ok(cornerProj.x > 0 && cornerProj.x < r && cornerProj.y > 0 && cornerProj.y < r);
  const cornerPaths = buildDualPerimeterPaths({ width: w, height: h, radius: r, point: { x: 4, y: 4 } });
  assert.ok(Math.abs(cornerPaths.start.x + cornerPaths.end.x - w) <= 0.05);
  assert.ok(Math.abs(cornerPaths.start.y + cornerPaths.end.y - h) <= 0.05);

  // 3. 无圆角矩形（radius = 0）且落点缺失时按 targetSide 回退到对应边中点
  const rectPaths = buildDualPerimeterPaths({ width: 280, height: 420, radius: 0, point: null, side: 'top' });
  assert.deepEqual(rectPaths.start, { x: 140, y: 0 });
  assert.deepEqual(rectPaths.end, { x: 140, y: 420 });
  assert.doesNotMatch(rectPaths.cwPath, /\bA\b/);
  assert.doesNotMatch(rectPaths.ccwPath, /\bA\b/);
  assert.equal(rectPaths.fullPath, 'M 0 0 L 280 0 L 280 420 L 0 420 Z');
});

test('连线脉冲与目标板包抄光带动效守卫：动画集中于 ui/motion/motion.css，完整支持 prefers-reduced-motion 降级', () => {
  const flowCss = readFileSync(new URL('../../src/flow/flow-links.css', import.meta.url), 'utf8');
  const motionCss = readFileSync(new URL('../../src/ui/motion/motion.css', import.meta.url), 'utf8');
  const flowJsx = readFileSync(new URL('../../src/flow/flow-links.jsx', import.meta.url), 'utf8');

  // 遵守 ui-boundary：flow-links.css 不写 transition 与 @keyframes
  assert.doesNotMatch(flowCss, /@keyframes\b/, 'flow-links.css 不应包含 @keyframes');
  assert.doesNotMatch(flowCss, /\btransition\s*:/, 'flow-links.css 不应包含 transition');

  // 仅在交互态渲染多段拖尾脉冲路径（主连线 + 引出段共享总长度）
  assert.match(flowJsx, /\{pulse\.mode && pulseSegments\.map\(seg => \(\s*<path[\s\S]*data-link-pulse=\{pulse\.mode\}[\s\S]*data-pulse-segment=\{seg\.id\}/);
  const linkAnchorsJsx = readFileSync(new URL('../../src/flow/link-anchors.jsx', import.meta.url), 'utf8');
  assert.match(linkAnchorsJsx, /\{pulse\.mode && pulseSegments\.map\(seg => \(\s*<path[\s\S]*data-link-pulse=\{pulse\.mode\}[\s\S]*data-pulse-segment=\{seg\.id\}/);

  // 脉冲分段从起点出发、前实后虚递减透明，且引出段与主连线精确衔接
  const leadSegs = buildLinkPulseSegments({ routeLength: 240, leadLength: 60, segmentOffset: 0, mode: 'hover' });
  const mainSegs = buildLinkPulseSegments({ routeLength: 240, leadLength: 60, segmentOffset: 60, mode: 'hover' });
  assert.equal(leadSegs.length, 5);
  assert.equal(leadSegs[0].isHead, true);
  assert.equal(leadSegs[0].opacity, 1);
  for (let i = 1; i < leadSegs.length; i += 1) {
    assert.ok(leadSegs[i].opacity < leadSegs[i - 1].opacity, '拖尾透明度须逐段递减');
  }
  assert.ok(Math.abs((Number(mainSegs[0].from) - Number(leadSegs[0].from)) - 60) < 0.01, '主连线须按 leadLength 偏移以无缝衔接引出段');
  assert.equal(mainSegs[0].dashArray, leadSegs[0].dashArray);

  // motion.css 定义单向脉冲、双路包抄和 reduced-motion 静默淡入淡出
  assert.match(motionCss, /@keyframes flow-link-pulse-hover/);
  assert.match(motionCss, /@keyframes flow-link-pulse-follow/);
  assert.match(motionCss, /--pulse-from/);
  assert.match(motionCss, /--pulse-to/);
  assert.match(motionCss, /@keyframes ui-board-arrival-sweep/);
  assert.match(motionCss, /@keyframes ui-board-arrival-reduced/);

  const reducedBlocks = motionCss.split('@media (prefers-reduced-motion: reduce)').slice(1);
  const reducedBlock = reducedBlocks.find(block => /\.flow-link-pulse\s*\{/.test(block)) ?? '';
  assert.match(reducedBlock, /\.flow-link-pulse\s*\{[^}]*animation:\s*none[^}]*opacity:\s*0/);
  assert.match(reducedBlock, /\.ui-board-arrival-ribbon,\s*\.ui-board-arrival-halo\s*\{[^}]*display:\s*none/);
  assert.match(reducedBlock, /\.ui-board-arrival-reduced\s*\{[^}]*display:\s*block/);
});
