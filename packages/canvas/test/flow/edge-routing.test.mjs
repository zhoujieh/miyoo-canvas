import assert from 'node:assert/strict';
import test from 'node:test';
import {
  allocateEdgeEndpoints,
  anchorSideThreshold,
  arrowPathOf,
  boardBounds,
  boardElementRect,
  buildAnchorLead,
  buildRoundedOrthogonal,
  chooseAnchorSide,
  edgeEndpoints,
  elementSideMidpoint,
  horizontalChords,
  placeEdgeLabel,
  pointAtLength,
  previewEdge,
  projectPointOntoRoute,
  routeAllEdges,
  routeEdge,
  sampleRoutePoints,
} from '../../src/flow/edge-routing.mjs';

const board = (id, x, y, w = 140, h = 180) => ({ id, x, y, w, h });
const first = board('a', 0, 0);
const last = board('b', 900, 0);

function assertOrthogonalPolyline(polyline) {
  assert.ok(polyline.length >= 2);
  for (let i = 0; i < polyline.length - 1; i++) {
    const a = polyline[i], b = polyline[i + 1];
    const isH = Math.abs(a.y - b.y) < 1e-3;
    const isV = Math.abs(a.x - b.x) < 1e-3;
    assert.ok(isH || isV, `第 ${i} 段非横平竖直: (${a.x},${a.y}) -> (${b.x},${b.y})`);
  }
}

function assertClearOfObstacles(route, obstacles, margin = 8) {
  assertOrthogonalPolyline(route.polyline);
  const pts = sampleRoutePoints(route, 4);
  for (const obstacle of obstacles) {
    const { left, right, top, bottom } = boardBounds(obstacle, margin);
    for (const p of pts) {
      assert.ok(
        p.x <= left + 0.5 || p.x >= right - 0.5 || p.y <= top + 0.5 || p.y >= bottom - 0.5,
        `路径点 (${p.x.toFixed(1)}, ${p.y.toFixed(1)}) 撞到画板 ${obstacle.id} (${left},${top},${right},${bottom})`,
      );
    }
  }
}

test('正交折线生成横平竖直路径与自适应圆角，窄缝内自动封顶不打结', () => {
  // 宽裕空间：圆角达到上限 24px
  const wide = buildRoundedOrthogonal([
    { x: 0, y: 0 },
    { x: 100, y: 0 },
    { x: 100, y: 120 },
    { x: 220, y: 120 },
  ], 24);
  assert.equal(wide.corners.length, 2);
  assert.equal(wide.corners[0].radius, 24);
  assert.equal(wide.corners[1].radius, 24);
  assert.match(wide.path, /A 24 24 0 0/);
  assertOrthogonalPolyline(wide.polyline);

  // 窄缝（中间竖段仅 12px）：每个圆角自动封顶到 6px，两圆角之和 <= 12px 不打结
  const narrow = buildRoundedOrthogonal([
    { x: 0, y: 0 },
    { x: 100, y: 0 },
    { x: 100, y: 12 },
    { x: 220, y: 12 },
  ], 24);
  assert.equal(narrow.corners.length, 2);
  assert.equal(narrow.corners[0].radius, 6);
  assert.equal(narrow.corners[1].radius, 6);
  assert.ok(narrow.corners[0].radius + narrow.corners[1].radius <= 12 + 1e-6);

  // 首段极短（10px）：留出至少 2px 直线端口引出段，圆角封顶至 8px
  const shortLead = buildRoundedOrthogonal([
    { x: 0, y: 0 },
    { x: 10, y: 0 },
    { x: 10, y: 100 },
    { x: 150, y: 100 },
  ], 24);
  assert.equal(shortLead.corners[0].radius, 8);
  assert.equal(shortLead.corners[1].radius, 24);
});

test('[业务] 无障碍相邻画板走正交直连/Z形折线，保留精确轴对齐进入方向', () => {
  const target = board('b', 640, 140);
  const [routed] = routeAllEdges([first, target], [{ id: 'e1', from: 'a', to: 'b' }]);
  assert.equal(routed.route.mode, 'default');
  assertOrthogonalPolyline(routed.route.polyline);
  assert.equal(routed.route.corners.length, 2);
  assert.deepEqual(routed.route.direction, { x: 1, y: 0 });
  assert.equal(horizontalChords(routed.route), true);

  // 水平齐平时直接走直线
  const aligned = board('c', 500, 0);
  const [straight] = routeAllEdges([first, aligned], [{ id: 'e2', from: 'a', to: 'c' }]);
  assert.equal(straight.route.polyline.length, 2);
  assert.equal(straight.route.corners.length, 0);
});

test('[业务] 跨画板连线优先走画板上方或下方空旷走廊，不死磕左右侧撞中间画板', () => {
  const a = board('a', 0, 0, 200, 300);
  const mid = board('mid', 320, 0, 200, 300);
  const c = board('c', 640, 0, 200, 300);
  const [routed] = routeAllEdges([a, mid, c], [{ id: 'e-ac', from: 'a', to: 'c' }]);

  assert.equal(routed.route.mode, 'corridor');
  assert.ok(routed.corridor === 'top' || routed.corridor === 'bottom', `应走上下走廊，实际: ${routed.corridor}`);
  assert.equal(routed.sourceSide, routed.corridor);
  assert.equal(routed.targetSide, routed.corridor);
  assertClearOfObstacles(routed.route, [mid]);
  // 拱桥形正交路径仅需 2 个转角（4 个折点）
  assert.equal(routed.route.polyline.length, 4);
});

test('[业务] 复杂多排画板遮挡时走正交网格避障寻路，不撞任何画板与标题带', () => {
  const a = board('a', 0, 0);
  const b = board('b', 900, 0);
  const obstacles = [
    board('upper', 320, -160, 130, 340),
    board('lower', 550, 85, 130, 290),
    board('cap-top', 200, -480, 500, 220),
    board('cap-bot', 200, 460, 500, 220),
  ];
  const result = routeEdge({
    from: 'a', to: 'b',
    start: { x: a.x + a.w, y: a.y + a.h / 2 },
    end: { x: b.x, y: b.y + b.h / 2 },
    sourceSide: 'right',
    targetSide: 'left',
    boards: [a, ...obstacles, b],
  });
  assert.equal(result.mode, 'routed');
  assertClearOfObstacles(result, obstacles, 4);
});

test('[业务] 双向互连（相邻与跨板）出入口与路径自动错开，不重合不遮挡', () => {
  // 1. 相邻左右双向互连
  const [fwd, bwd] = routeAllEdges([first, last], [
    { id: 'ab', from: 'a', to: 'b' },
    { id: 'ba', from: 'b', to: 'a' },
  ]);
  assert.ok(Math.abs(fwd.start.y - bwd.end.y) >= 16, '同侧端口必须错开至少 16px');
  assert.ok(Math.abs(fwd.end.y - bwd.start.y) >= 16, '对侧端口必须错开至少 16px');
  assert.notEqual(fwd.route.polyline[0].y, bwd.route.polyline[0].y);

  // 2. 跨板双向互连（中间挡着 mid）优先分走上下走廊
  const a = board('a', 0, 0, 200, 300);
  const mid = board('mid', 320, 0, 200, 300);
  const c = board('c', 640, 0, 200, 300);
  const [ac, ca] = routeAllEdges([a, mid, c], [
    { id: 'ac', from: 'a', to: 'c' },
    { id: 'ca', from: 'c', to: 'a' },
  ]);
  assert.ok(ac.corridor && ca.corridor);
  assert.notEqual(ac.corridor, ca.corridor, '跨板双向连线应优先分走上方与下方走廊');
  assertClearOfObstacles(ac.route, [mid]);
  assertClearOfObstacles(ca.route, [mid]);
});

test('同一通道多条连线与多条跨板走廊连线自动分配不同轨道间距', () => {
  // 1. 同垂直通道多条 Z 形连线：midX 错开
  const a1 = board('a1', 0, 0);
  const a2 = board('a2', 0, 260);
  const b1 = board('b1', 420, 260);
  const b2 = board('b2', 420, 0);
  const [e1, e2] = routeAllEdges([a1, a2, b1, b2], [
    { id: 'e1', from: 'a1', to: 'b1' },
    { id: 'e2', from: 'a2', to: 'b2' },
  ]);
  assert.ok(Math.abs(e1.midX - e2.midX) >= 18, `同通道竖直段应错开: ${e1.midX} vs ${e2.midX}`);

  // 2. 同走廊多条跨板连线：短跨度在内层，长跨度在外层，corridorY 错开
  const bA = board('ba', 0, 0, 180, 260);
  const bB = board('bb', 280, 0, 180, 260);
  const bC = board('bc', 560, 0, 180, 260);
  const bD = board('bd', 840, 0, 180, 260);
  const [shortSpan, longSpan] = routeAllEdges([bA, bB, bC, bD], [
    { id: 'ac', from: 'ba', to: 'bc' },
    { id: 'ad', from: 'ba', to: 'bd' },
  ]);
  assert.equal(shortSpan.corridor, longSpan.corridor);
  assert.ok(Math.abs(shortSpan.corridorY - longSpan.corridorY) >= 20, '同走廊跨板连线轨道间距不足');
});

test('自环连线走上方正交大圆角走廊且方向正确', () => {
  const [self] = routeAllEdges([first], [{ id: 'self', from: 'a', to: 'a' }]);
  assert.equal(self.route.mode, 'self');
  assertOrthogonalPolyline(self.route.polyline);
  assert.ok(self.route.polyline.some(p => p.y < first.y - 44));
  assert.deepEqual(self.route.direction, { x: 0, y: 1 });
});

test('previewEdge 在拖动期间生成 O(1) 轻量正交圆角折线', () => {
  const preview = previewEdge({
    from: 'a',
    to: 'b',
    start: { x: 140, y: 90 },
    end: { x: 640, y: 230 },
    source: first,
    back: false,
  });
  assert.equal(preview.mode, 'preview');
  assertOrthogonalPolyline(preview.polyline);
  assert.equal(preview.corners.length, 2);
});

test('回归 #142：routeAllEdges({ moving: true }) 拖动画板时不误判自环绕飞且端点/方向准确', () => {
  const left = board('a', 0, 100, 390, 844);
  const right = board('b', 560, 220, 390, 844);
  const [routed] = routeAllEdges([left, right], [{ id: 'e1', from: 'a', to: 'b' }], null, { moving: true });
  assert.equal(routed.route.mode, 'preview');
  assert.equal(routed.sourceSide, 'right');
  assert.equal(routed.targetSide, 'left');
  assert.deepEqual(routed.route.start, { x: left.x + left.w, y: left.y + left.h / 2 });
  assert.deepEqual(routed.route.end, { x: right.x, y: right.y + right.h / 2 });
  assert.deepEqual(routed.route.direction, { x: 1, y: 0 });
  assertOrthogonalPolyline(routed.route.polyline);
  // 折线不得向上绕飞到画板上方或沿目标画板左边缘垂直穿过
  assert.ok(routed.route.polyline.every(p => p.y >= left.y && p.y <= right.y + right.h), '拖动折线不应绕飞到画板外上方');
  assert.equal(routed.route.polyline.length, 4);

  // 反向拖动到左侧：从左出、右进
  const movedLeft = board('b', -520, 180, 390, 844);
  const [backRouted] = routeAllEdges([left, movedLeft], [{ id: 'e1', from: 'a', to: 'b' }], null, { moving: true });
  assert.equal(backRouted.sourceSide, 'left');
  assert.equal(backRouted.targetSide, 'right');
  assert.deepEqual(backRouted.route.direction, { x: -1, y: 0 });
  assert.deepEqual(backRouted.route.end, { x: movedLeft.x + movedLeft.w, y: movedLeft.y + movedLeft.h / 2 });

  // 存在中间遮挡画板时，拖动预览仍沿 corridorY 绕过中间画板
  const mid = board('mid', 460, 60, 260, 844);
  const far = board('c', 820, 100, 390, 844);
  const [corridorRouted] = routeAllEdges([left, mid, far], [{ id: 'e-ac', from: 'a', to: 'c' }], null, { moving: true });
  assert.ok(corridorRouted.corridor === 'top' || corridorRouted.corridor === 'bottom');
  assertClearOfObstacles(corridorRouted.route, [mid]);

  // 双板水平间距极窄且纵向错位时，自动切走廊不贴边竖直穿透
  const narrowTarget = board('b', left.x + left.w + 4, left.y + 180, 390, 844);
  const [narrowRouted] = routeAllEdges([left, narrowTarget], [{ id: 'e-narrow', from: 'a', to: 'b' }], null, { moving: true });
  assert.ok(narrowRouted.corridor === 'top' || narrowRouted.corridor === 'bottom');
  assert.equal(narrowRouted.route.direction.x, 0);

  // 真正的自环在 moving: true 时仍走上方自环路径
  const [selfMoving] = routeAllEdges([left], [{ id: 'self', from: 'a', to: 'a' }], null, { moving: true });
  assert.equal(selfMoving.route.mode, 'preview');
  assert.ok(selfMoving.route.polyline.some(p => p.y < left.y - 44));
  assert.deepEqual(selfMoving.route.direction, { x: 0, y: 1 });
});

test('[业务] pointAtLength 与 projectPointOntoRoute 精确贴合直线与圆弧段', () => {
  const route = buildRoundedOrthogonal([
    { x: 0, y: 0 },
    { x: 100, y: 0 },
    { x: 100, y: 100 },
    { x: 200, y: 100 },
  ], 24);
  for (const frac of [0, 0.15, 0.35, 0.5, 0.72, 1]) {
    const pt = pointAtLength(route, frac * route.length);
    const proj = projectPointOntoRoute(route, { x: pt.x + 12, y: pt.y - 8 });
    assert.ok(proj.t >= 0 && proj.t <= 1);
    const onLine = pointAtLength(route, proj.t * route.length);
    assert.ok(Math.hypot(onLine.x - proj.point.x, onLine.y - proj.point.y) < 0.5);
  }
});

test('[业务] placeEdgeLabel 优先在靠近入口画板的安全直线段落位，多出线错开不重叠，自定义 labelPosition 精确贴线', () => {
  const target = board('b', 800, 0);
  const [r1, r2] = routeAllEdges([first, target], [
    { id: 'e1', from: 'a', to: 'b', label: '去结算' },
    { id: 'e2', from: 'a', to: 'b', label: '查看详情' },
  ]);
  const obstacles = [first, target].map(b => boardBounds(b, 4));
  const occupied = [];
  const size = { width: 80, collisionWidth: 80, height: 22, allowOffset: true };

  const p1 = placeEdgeLabel(r1.route, size, obstacles, occupied);
  assert.ok(p1.rest, '第一条标签应成功落位');
  occupied.push(p1.rest.box);
  // 水平直连线段上应靠近入口画板且与画板外框留出清晰间距
  const distToStart = Math.hypot(p1.rest.center.x - r1.route.start.x, p1.rest.center.y - r1.route.start.y);
  const distToEnd = Math.hypot(p1.rest.center.x - r1.route.end.x, p1.rest.center.y - r1.route.end.y);
  assert.ok(distToStart < distToEnd, `默认标签应优先靠近入口画板: start=${distToStart}, end=${distToEnd}`);
  assert.ok(p1.rest.box.left >= first.x + first.w + 14, `标签与入口画板外框需留出安全间距: left=${p1.rest.box.left}`);

  const p2 = placeEdgeLabel(r2.route, size, obstacles, occupied);
  assert.ok(p2.rest, '第二条标签应成功落位');
  const boxOverlap = p1.rest.box.left < p2.rest.box.right && p1.rest.box.right > p2.rest.box.left &&
    p1.rest.box.top < p2.rest.box.bottom && p1.rest.box.bottom > p2.rest.box.top;
  assert.equal(boxOverlap, false, '同画板多条出线标签不得重叠');

  // 含短引出段 + 长中间直线段的折线：首段放不下时顺延到下一段安全直线靠近起点侧，绝不压拐角
  const zRoute = buildRoundedOrthogonal([
    { x: 0, y: 0 },
    { x: 48, y: 0 },
    { x: 48, y: 360 },
    { x: 96, y: 360 },
  ], 24);
  const pZ = placeEdgeLabel(zRoute, size, [], []);
  assert.ok(pZ.rest, 'Z 形折线标签应成功落位');
  assert.ok(Math.abs(pZ.rest.center.x - 48) < 1, `Z 形短引出段应顺延到下一安全竖直线段: x=${pZ.rest.center.x}`);
  assert.ok(pZ.rest.center.y < 180, `应落在该安全直线段靠近起点一侧: y=${pZ.rest.center.y}`);
  for (const { corner, radius } of zRoute.corners) {
    assert.ok(
      Math.hypot(pZ.rest.center.x - corner.x, pZ.rest.center.y - corner.y) > radius + size.height / 2,
      `标签中心不得贴近拐角 (${corner.x},${corner.y})`,
    );
  }

  // 跨板走廊拱桥折线：首段短引出放不下，顺延到水平走廊靠近入口画板一侧且远离左右拐角
  const a = board('a', 0, 0, 200, 300);
  const mid = board('mid', 320, 0, 200, 300);
  const c = board('c', 640, 0, 200, 300);
  const [corridorEdge] = routeAllEdges([a, mid, c], [{ id: 'e-ac', from: 'a', to: 'c', label: '跨板去 C' }]);
  const pCorridor = placeEdgeLabel(corridorEdge.route, size, [a, mid, c].map(b => boardBounds(b, 4)), []);
  assert.ok(pCorridor.rest, '跨板走廊标签应成功落位');
  assert.ok(pCorridor.rest.center.x < mid.x + mid.w / 2, `跨板走廊标签应靠近入口画板 a 一侧: x=${pCorridor.rest.center.x}`);
  for (const { corner, radius } of corridorEdge.route.corners) {
    assert.ok(
      Math.hypot(pCorridor.rest.center.x - corner.x, pCorridor.rest.center.y - corner.y) > radius + size.collisionWidth / 2,
      `跨板走廊标签应远离拐角 (${corner.x},${corner.y})`,
    );
  }

  // 自定义持久化 labelPosition 严格贴合对应路径点
  const custom = placeEdgeLabel(r1.route, size, obstacles, occupied, { labelPosition: 0.78 });
  const expected = pointAtLength(r1.route, 0.78 * r1.route.length);
  assert.ok(Math.hypot(custom.rest.center.x - expected.x, custom.rest.center.y - expected.y) < 0.01);
});

test('boardElementRect 与 buildAnchorLead 生成板内正交圆角引线，垂直出发与穿出且不穿自身元素', () => {
  const source = { id: 's', x: 0, y: 0, w: 390, h: 844 };
  const elemRect = boardElementRect(source, {
    status: 'resolved',
    rect: { x: 120, y: 360, w: 150, h: 44 },
    viewport: { w: 390, h: 844 },
  });
  assert.deepEqual(elemRect, { left: 120, top: 360, right: 270, bottom: 404, w: 150, h: 44 });

  const expectedTangent = { top: [0, -1], right: [1, 0], bottom: [0, 1], left: [-1, 0] };
  const slopeLimit = Math.tan(Math.PI / 60);

  for (const exitSide of ['right', 'left', 'top', 'bottom']) {
    for (const side of ['top', 'right', 'bottom', 'left']) {
      const lead = buildAnchorLead({
        elemRect,
        side,
        exitSide,
        portY: exitSide === 'left' || exitSide === 'right' ? 420 : undefined,
        portX: exitSide === 'top' || exitSide === 'bottom' ? 200 : undefined,
        board: source,
        back: exitSide === 'left',
      });
      const mid = elementSideMidpoint(elemRect, side);
      assert.ok(Math.hypot(lead.start.x - mid.x, lead.start.y - mid.y) < 0.01, `${exitSide}/${side} start`);
      assertOrthogonalPolyline(lead.polyline);
      const pts = sampleRoutePoints(lead, 3);
      assert.ok(pts.every(p => p.x >= -1e-4 && p.x <= source.w + 1e-4 && p.y >= -1e-4 && p.y <= source.h + 1e-4), `${exitSide}/${side} inside`);
      assert.ok(
        pts.slice(2).every(p => p.x <= elemRect.left + 0.5 || p.x >= elemRect.right - 0.5 || p.y <= elemRect.top + 0.5 || p.y >= elemRect.bottom - 0.5),
        `${exitSide}/${side} no self-cross`,
      );

      // 起点切线垂直于元素边
      const firstSeg = lead.polyline[1];
      const tx = firstSeg.x - lead.polyline[0].x, ty = firstSeg.y - lead.polyline[0].y;
      const tLen = Math.hypot(tx, ty);
      assert.ok(tLen > 0.5);
      const [ex, ey] = expectedTangent[side];
      assert.ok((tx / tLen) * ex + (ty / tLen) * ey > 0.99, `${exitSide}/${side} perpendicular start`);

      // 出口穿出角严格垂直于画板出口边
      const prevEnd = lead.polyline.at(-2), endPt = lead.polyline.at(-1);
      const dx = Math.abs(endPt.x - prevEnd.x), dy = Math.abs(endPt.y - prevEnd.y);
      if (exitSide === 'right' || exitSide === 'left') {
        assert.ok(dx > 0.5 && dy <= dx * slopeLimit + 1e-6, `${exitSide}/${side} horiz exit`);
      } else {
        assert.ok(dy > 0.5 && dx <= dy * slopeLimit + 1e-6, `${exitSide}/${side} vert exit`);
      }
    }
  }
});

test('[业务] chooseAnchorSide 优先朝向目标，超阈值选更短侧，anchor.side 可强制指定', () => {
  const source = { id: 's', x: 0, y: 600, w: 390, h: 844 };
  const targetAbove = { id: 't', x: 300, y: 0, w: 390, h: 500 };
  const smallNearTopRight = { left: 260, top: 260, right: 360, bottom: 304, w: 100, h: 44 };
  const wideNearRight = { left: 24, top: 380, right: 366, bottom: 428, w: 342, h: 48 };

  const pickedSmall = chooseAnchorSide({ elemRect: smallNearTopRight, board: source, target: targetAbove, back: false });
  assert.equal(pickedSmall.side, 'top');
  const minSmall = Math.min(...pickedSmall.candidates.map(c => c.lead.length));
  assert.ok(pickedSmall.lead.length <= minSmall + anchorSideThreshold);

  const pickedWide = chooseAnchorSide({ elemRect: wideNearRight, board: source, target: targetAbove, back: false });
  assert.equal(pickedWide.side, 'right');

  const forcedLeft = chooseAnchorSide({ elemRect: smallNearTopRight, board: source, target: targetAbove, preferredSide: 'left', back: false });
  assert.equal(forcedLeft.side, 'left');
});

test('多条锚点引线端口间距 >= 16px，未解析锚点回退板边', () => {
  const boards = [
    { id: 's', x: 0, y: 0, w: 390, h: 844 },
    { id: 't1', x: 520, y: 0, w: 390, h: 844 },
    { id: 't2', x: 520, y: 900, w: 390, h: 844 },
  ];
  const edges = [
    { id: 'e1', from: 's', to: 't1', anchor: { selector: '#b1', side: 'right', point: { y: 0.25 } } },
    { id: 'e2', from: 's', to: 't2', anchor: { selector: '#b2', side: 'right', point: { y: 0.5 } } },
    { id: 'e3', from: 's', to: 't1', anchor: { selector: '#missing', point: { y: 0.8 } } },
  ];
  const resolved = new Map([
    ['e1', { status: 'resolved', rect: { x: 40, y: 200, w: 120, h: 40 }, viewport: { w: 390, h: 844 } }],
    ['e2', { status: 'resolved', rect: { x: 180, y: 200, w: 120, h: 40 }, viewport: { w: 390, h: 844 } }],
  ]);
  const out = allocateEdgeEndpoints(boards, edges, resolved);
  assert.ok(out[0].lead && out[1].lead);
  assert.equal(out[2].lead, null);
  assert.ok(Math.abs(out[0].start.y - out[1].start.y) >= 16);
  assert.equal(typeof arrowPathOf({ x: 520, y: 400 }, { x: 1, y: 0 }, 4), 'string');
  assert.ok(edgeEndpoints(boards[0], boards[1]).start.x === 390);
});

test('[业务] 相邻平行画板默认直连不拐弯（#156）：左右/上下相邻、触发元素对齐直出、多线防重叠', () => {
  // 1. 左右相邻平行：源画板触发元素 y=220，目标画板对齐 y=220 笔直水平直连
  const left = board('left', 0, 0, 390, 844);
  const right = board('right', 520, 80, 390, 844);
  const resolvedLeft = new Map([
    ['e-lr', { status: 'resolved', rect: { x: 240, y: 200, w: 120, h: 40 }, viewport: { w: 390, h: 844 } }],
  ]);
  const [lr] = routeAllEdges([left, right], [{ id: 'e-lr', from: 'left', to: 'right', label: '直连去右' }], resolvedLeft);
  assert.equal(lr.route.mode, 'default');
  assert.equal(lr.route.polyline.length, 2);
  assert.equal(lr.route.corners.length, 0);
  assert.equal(lr.route.start.y, 220);
  assert.equal(lr.route.end.y, 220);
  assert.deepEqual(lr.route.direction, { x: 1, y: 0 });
  assert.equal(horizontalChords(lr.route), true);

  const labelFit = placeEdgeLabel(lr.route, { width: 64, collisionWidth: 64, height: 20 }, [left, right].map(b => boardBounds(b, 4)), []);
  assert.ok(labelFit.rest);
  assert.equal(Math.round(labelFit.rest.center.y), 220);

  // 反向右到左平行直连
  const [rl] = routeAllEdges([left, right], [{ id: 'e-rl', from: 'right', to: 'left' }]);
  assert.equal(rl.route.polyline.length, 2);
  assert.equal(rl.route.corners.length, 0);
  assert.equal(rl.route.start.y, rl.route.end.y);
  assert.deepEqual(rl.route.direction, { x: -1, y: 0 });

  // 2. 上下相邻平行（横向略错开但仍在安全范围内）：目标对齐源 x 笔直垂直直连
  const top = board('top', 0, 0, 390, 600);
  const bottom = board('bottom', 80, 740, 390, 600);
  const [tb] = routeAllEdges([top, bottom], [{ id: 'e-tb', from: 'top', to: 'bottom' }]);
  assert.equal(tb.sourceSide, 'bottom');
  assert.equal(tb.targetSide, 'top');
  assert.equal(tb.route.polyline.length, 2);
  assert.equal(tb.route.corners.length, 0);
  assert.equal(tb.route.start.x, 195);
  assert.equal(tb.route.end.x, 195);
  assert.deepEqual(tb.route.direction, { x: 0, y: 1 });

  // 上下反向（下到上）+ 触发元素对齐直出
  const resolvedBot = new Map([
    ['e-bt', { status: 'resolved', rect: { x: 100, y: 10, w: 120, h: 40 }, viewport: { w: 390, h: 600 } }],
  ]);
  const [bt] = routeAllEdges([top, bottom], [{ id: 'e-bt', from: 'bottom', to: 'top', anchor: { side: 'top' } }], resolvedBot);
  assert.equal(bt.sourceSide, 'top');
  assert.equal(bt.targetSide, 'bottom');
  assert.equal(bt.route.polyline.length, 2);
  assert.equal(bt.route.corners.length, 0);
  assert.equal(bt.route.start.x, bt.route.end.x);
  assert.deepEqual(bt.route.direction, { x: 0, y: -1 });

  // 3. 同一对相邻画板多条连线：不同触发元素各自水平直出不重叠
  const multiResolved = new Map([
    ['m1', { status: 'resolved', rect: { x: 240, y: 180, w: 120, h: 40 }, viewport: { w: 390, h: 844 } }],
    ['m2', { status: 'resolved', rect: { x: 240, y: 520, w: 120, h: 40 }, viewport: { w: 390, h: 844 } }],
  ]);
  const [m1, m2] = routeAllEdges([left, right], [
    { id: 'm1', from: 'left', to: 'right' },
    { id: 'm2', from: 'left', to: 'right' },
  ], multiResolved);
  assert.equal(m1.route.polyline.length, 2);
  assert.equal(m2.route.polyline.length, 2);
  assert.ok(Math.abs(m1.route.start.y - m2.route.start.y) >= 16);

  // 未绑定锚点的同向多条连线保持错开间距且各自直连
  const [u1, u2] = routeAllEdges([left, right], [
    { id: 'u1', from: 'left', to: 'right' },
    { id: 'u2', from: 'left', to: 'right' },
  ]);
  assert.equal(u1.route.polyline.length, 2);
  assert.equal(u2.route.polyline.length, 2);
  assert.ok(Math.abs(u1.route.start.y - u2.route.start.y) >= 16);

  // 双向连线中一条有元素锚点、一条无锚点时，两条各自保持笔直且无 biBias 抖动
  const [biAnchored, biPlain] = routeAllEdges([left, right], [
    { id: 'e-lr', from: 'left', to: 'right' },
    { id: 'e-rl', from: 'right', to: 'left' },
  ], resolvedLeft);
  assert.equal(biAnchored.route.polyline.length, 2);
  assert.equal(biAnchored.route.start.y, 220);
  assert.equal(biAnchored.route.end.y, 220);
  assert.equal(biPlain.route.polyline.length, 2);
  assert.equal(biPlain.route.start.y, biPlain.route.end.y);
});

test('[业务] 相邻平行直连边界（#156）：中间有障碍画板或错开超安全范围时仍保持正交折线避让', () => {
  // 1. 中间有画板阻挡直连水平线（即使未完全挡住中心 Z 形通道），不得直穿障碍画板
  const left = board('left', 0, 0, 200, 500);
  const right = board('right', 560, 0, 200, 500);
  const blocker = board('blocker', 280, 320, 140, 160);
  const resolvedLow = new Map([
    ['blocked', { status: 'resolved', rect: { x: 80, y: 380, w: 100, h: 40 }, viewport: { w: 200, h: 500 } }],
  ]);
  const [blocked] = routeAllEdges([left, blocker, right], [{ id: 'blocked', from: 'left', to: 'right' }], resolvedLow);
  assert.ok(blocked.route.polyline.length >= 4, '被障碍画板阻挡直连时不应强行拉直线');
  assertClearOfObstacles(blocked.route, [blocker]);

  // 2. 错开画板（起点坐标落在目标画板安全范围外）仍保持正交 Z 形折线
  const staggeredA = board('sa', 0, 0, 140, 180);
  const staggeredB = board('sb', 420, 140, 140, 180);
  const [staggered] = routeAllEdges([staggeredA, staggeredB], [{ id: 'e-stag', from: 'sa', to: 'sb' }]);
  assert.equal(staggered.route.mode, 'default');
  assert.equal(staggered.route.corners.length, 2);
  assertOrthogonalPolyline(staggered.route.polyline);
});

test('[业务] 回归 #238：同排相邻画板直连 + 源画板同侧带分支出边时，直连边严格保持 2 点直线零拐角且端口不重叠', () => {
  const a = board('a', 0, 0, 390, 844);
  const b = board('b', 520, 0, 390, 844);
  const c = board('c', 520, 980, 390, 844);
  const [straight, branch] = routeAllEdges([a, b, c], [
    { id: 'e-ab', from: 'a', to: 'b' },
    { id: 'e-ac', from: 'a', to: 'c' },
  ]);
  assert.equal(straight.sourceSide, 'right');
  assert.equal(straight.targetSide, 'left');
  assert.equal(straight.route.polyline.length, 2, '直连相邻画板的连线应严格为 2 点直线');
  assert.equal(straight.route.corners.length, 0, '直连相邻画板的连线不应产生小 S 型折弯');
  assert.equal(straight.route.start.y, straight.route.end.y);
  assert.equal(branch.sourceSide, 'right');
  assert.ok(Math.abs(branch.route.start.y - straight.route.start.y) >= 16, '同侧分支出边应与直连端口错开不重叠');
  assert.ok(branch.route.start.y > straight.route.start.y, '向下分支出边应避让到直连端口下方');
});

test('[业务] 回归 #130P：L/Z/U 折线优先靠近入口画板避拐角，首段不足时顺延次近安全段，极短线兜底落位', () => {
  const size = { width: 80, collisionWidth: 80, height: 22, allowOffset: true };
  const assertNoCornerOverlap = (fit, route, label) => {
    for (const { corner, radius } of route.corners) {
      const overlapsCorner = fit.box.left < corner.x + radius &&
        fit.box.right > corner.x - radius &&
        fit.box.top < corner.y + radius &&
        fit.box.bottom > corner.y - radius;
      assert.equal(overlapsCorner, false, `${label} 不得压在拐角圆弧 (${corner.x},${corner.y}, r=${radius})`);
    }
  };

  // 1. L 型折线：首段直线够长（260px，虽短于次段 400px），必须留在首段靠近入口画板且远离拐角
  const entryL = board('entry-l', -140, -90, 140, 180);
  const lLongFirst = buildRoundedOrthogonal([
    { x: 0, y: 0 },
    { x: 260, y: 0 },
    { x: 260, y: 400 },
  ], 24);
  const fitL = placeEdgeLabel(lLongFirst, size, [boardBounds(entryL, 4)], []);
  assert.ok(fitL.rest);
  assert.ok(Math.abs(fitL.rest.center.y) < 1, `L 型首段够长应留在首段水平线: y=${fitL.rest.center.y}`);
  assert.ok(fitL.rest.center.x < 130, `L 型文案应靠近入口画板: x=${fitL.rest.center.x}`);
  assert.ok(fitL.rest.box.left >= 14, `L 型文案应与入口画板外框留出清晰间距: left=${fitL.rest.box.left}`);
  assertNoCornerOverlap(fitL.rest, lLongFirst, 'L 型首段');

  // 2. Z 型折线：首段直线够长（240px，虽短于中段 420px 与末段 280px），必须留在首段靠近入口画板
  const zLongFirst = buildRoundedOrthogonal([
    { x: 0, y: 0 },
    { x: 240, y: 0 },
    { x: 240, y: 420 },
    { x: 520, y: 420 },
  ], 24);
  const fitZ = placeEdgeLabel(zLongFirst, size, [boardBounds(entryL, 4)], []);
  assert.ok(fitZ.rest);
  assert.ok(Math.abs(fitZ.rest.center.y) < 1, `Z 型首段够长应留在首段水平线: y=${fitZ.rest.center.y}`);
  assert.ok(fitZ.rest.center.x < 120, `Z 型文案应靠近入口画板: x=${fitZ.rest.center.x}`);
  assert.ok(fitZ.rest.box.left >= 14, `Z 型文案应与入口画板外框留出清晰间距: left=${fitZ.rest.box.left}`);
  assertNoCornerOverlap(fitZ.rest, zLongFirst, 'Z 型首段');

  // 3. U 型折线：首段竖直直线够长（220px，虽短于中段水平 560px），必须留在首段靠近入口画板
  const entryU = board('entry-u', 0, 0, 200, 300);
  const uLongFirst = buildRoundedOrthogonal([
    { x: 100, y: 300 },
    { x: 100, y: 520 },
    { x: 660, y: 520 },
    { x: 660, y: 300 },
  ], 24);
  const fitU = placeEdgeLabel(uLongFirst, size, [boardBounds(entryU, 4)], []);
  assert.ok(fitU.rest);
  assert.ok(Math.abs(fitU.rest.center.x - 100) < 1, `U 型首段够长应留在首段竖直线: x=${fitU.rest.center.x}`);
  assert.ok(fitU.rest.center.y < 380, `U 型文案应靠近入口画板底部: y=${fitU.rest.center.y}`);
  assert.ok(fitU.rest.box.top >= 314, `U 型文案应与入口画板外框留出清晰间距: top=${fitU.rest.box.top}`);
  assertNoCornerOverlap(fitU.rest, uLongFirst, 'U 型首段');

  // 4. L 型首段太短放不下：顺延到次段竖直直线靠近起点一侧，绝不压拐角
  const lShortFirst = buildRoundedOrthogonal([
    { x: 0, y: 0 },
    { x: 60, y: 0 },
    { x: 60, y: 320 },
  ], 24);
  const fitLShort = placeEdgeLabel(lShortFirst, size, [], []);
  assert.ok(fitLShort.rest);
  assert.ok(Math.abs(fitLShort.rest.center.x - 60) < 1, `L 型首段过短应顺延到次段: x=${fitLShort.rest.center.x}`);
  assert.ok(fitLShort.rest.center.y > 24 + size.height / 2 && fitLShort.rest.center.y < 160);
  assertNoCornerOverlap(fitLShort.rest, lShortFirst, 'L 型顺延次段');

  // 5. Z 型前两段均过短：顺延到第三段安全直线靠近起点一侧，绝不压拐角
  const zTwoShort = buildRoundedOrthogonal([
    { x: 0, y: 0 },
    { x: 48, y: 0 },
    { x: 48, y: 60 },
    { x: 320, y: 60 },
  ], 24);
  const fitZTwoShort = placeEdgeLabel(zTwoShort, size, [], []);
  assert.ok(fitZTwoShort.rest);
  assert.ok(Math.abs(fitZTwoShort.rest.center.y - 60) < 1, `前两段均过短应顺延到第三段: y=${fitZTwoShort.rest.center.y}`);
  assert.ok(fitZTwoShort.rest.box.left > 48 + 24, `顺延段左侧须远离第二个拐角圆弧: left=${fitZTwoShort.rest.box.left}`);
  assert.ok(fitZTwoShort.rest.center.x < 190, `顺延段内应优先靠近起点侧: x=${fitZTwoShort.rest.center.x}`);
  assertNoCornerOverlap(fitZTwoShort.rest, zTwoShort, 'Z 型顺延第三段');

  // 6. 首段长度够但被障碍物占满：顺延到下一段最近安全直线段
  const blockerOnFirst = { left: 0, right: 240, top: -40, bottom: 40 };
  const fitBlockedFirst = placeEdgeLabel(lLongFirst, size, [blockerOnFirst], []);
  assert.ok(fitBlockedFirst.rest);
  assert.ok(Math.abs(fitBlockedFirst.rest.center.x - 260) < 1, `首段被阻挡应顺延到次段: x=${fitBlockedFirst.rest.center.x}`);
  assertNoCornerOverlap(fitBlockedFirst.rest, lLongFirst, '首段受阻顺延');

  // 7. 整条线极短确实放不下时：fallback 兜底仍能产出合理落位
  const tinyStraight = buildRoundedOrthogonal([
    { x: 0, y: 0 },
    { x: 50, y: 0 },
  ], 24);
  const fitTinyStraight = placeEdgeLabel(tinyStraight, size, [], []);
  assert.ok(fitTinyStraight.rest, '极短直线兜底应产出有效落位');
  assert.ok(fitTinyStraight.rest.center.x >= 0 && fitTinyStraight.rest.center.x <= 50);
  assert.ok(fitTinyStraight.rest.t >= 0 && fitTinyStraight.rest.t <= 1);

  const tinyZ = buildRoundedOrthogonal([
    { x: 0, y: 0 },
    { x: 36, y: 0 },
    { x: 36, y: 44 },
    { x: 72, y: 44 },
  ], 12);
  const fitTinyZ = placeEdgeLabel(tinyZ, size, [], []);
  assert.ok(fitTinyZ.rest, '极短折线全段放不下时兜底仍应产出合理落位');
  assert.ok(fitTinyZ.rest.t >= 0 && fitTinyZ.rest.t <= 1);
  assert.ok(fitTinyZ.rest.center.x >= 0 && fitTinyZ.rest.center.x <= 72);
  assert.ok(fitTinyZ.rest.center.y >= 0 && fitTinyZ.rest.center.y <= 44);
});
