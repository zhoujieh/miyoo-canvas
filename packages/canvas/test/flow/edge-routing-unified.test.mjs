import assert from 'node:assert/strict';
import test from 'node:test';
import {
  boardBounds,
  LANE_SPACING,
  routeAllEdges,
  routeEdge,
  sampleRoutePoints,
  TOP_CORRIDOR_MARGIN,
} from '../../src/flow/edge-routing.mjs';

const board = (id, x, y, w = 140, h = 180) => ({ id, x, y, w, h });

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

function assertNoTitleBandCrossing(routed, boardsToCheck) {
  const pts = sampleRoutePoints(routed.route, 4);
  for (const b of boardsToCheck) {
    const titleTop = b.y - 44;
    const titleBot = b.y;
    for (const p of pts) {
      const insideTitle = p.x > b.x + 1 && p.x < b.x + b.w - 1 && p.y > titleTop + 1 && p.y < titleBot - 1;
      assert.equal(insideTitle, false, `路径点 (${p.x.toFixed(1)}, ${p.y.toFixed(1)}) 穿越画板 ${b.id} 标题带 [${titleTop}, ${titleBot}]`);
    }
  }
  if (routed.lead) {
    const leadPts = sampleRoutePoints(routed.lead, 4);
    for (const p of leadPts) {
      assert.ok(p.y >= 0, `板内引线不得向上穿出画板顶部标题区: y=${p.y}`);
    }
  }
}

test('[回归 #251] 截图复现：上部偏左元素连右侧画板（相邻与跨板）绝不穿标题文字与顶部导航栏', () => {
  const src = board('detail', 0, 200, 390, 844);
  const rightAdj = board('full', 520, 200, 390, 844);
  const shopAnchor = new Map([
    ['e-shop', { status: 'resolved', rect: { x: 20, y: 150, w: 140, h: 40 }, viewport: { w: 390, h: 844 } }],
  ]);

  // 1) 相邻场景（无中间障碍）：直接从 right 侧水平直连，零弯零穿标题零碰导航栏
  const [adj] = routeAllEdges([src, rightAdj], [{ id: 'e-shop', from: 'detail', to: 'full', label: '进入所属相册' }], shopAnchor);
  assert.equal(adj.sourceSide, 'right');
  assert.equal(adj.targetSide, 'left');
  assert.equal(adj.route.corners.length, 0);
  assert.equal(adj.lead.corners.length, 0);
  assertNoTitleBandCrossing(adj, [src, rightAdj]);

  // 2) 跨板场景（中间挡着 mid）：侧出 -> 板外间隙垂直爬升 -> 顶部走廊严格高于标题净空 -> 侧入目标
  const mid = board('mid', 520, 200, 390, 844);
  const farRight = board('full-far', 1040, 200, 390, 844);
  const [cross] = routeAllEdges(
    [src, mid, farRight],
    [{ id: 'e-shop', from: 'detail', to: 'full-far', label: '进入所属相册' }],
    shopAnchor,
  );
  assert.notEqual(cross.sourceSide, 'top', '不得强行从源画板 top 侧劈开导航栏和标题');
  assert.notEqual(cross.targetSide, 'top', '不得强行从目标画板 top 侧穿标题进入');
  assert.equal(cross.sourceSide, 'right');
  assert.equal(cross.targetSide, 'left');
  assert.equal(cross.corridor, 'top');
  assert.equal(cross.routePattern, 'corridor-side');
  const minTitleTop = Math.min(src.y, mid.y, farRight.y) - 44;
  assert.ok(
    cross.corridorY <= minTitleTop - TOP_CORRIDOR_MARGIN + 0.01,
    `顶部走廊 y=${cross.corridorY} 须严格高于标题净空线 ${minTitleTop - TOP_CORRIDOR_MARGIN}`,
  );
  assertNoTitleBandCrossing(cross, [src, mid, farRight]);
  assertClearOfObstacles(cross.route, [mid]);
  assert.ok(cross.lead.polyline.every(p => p.y >= 149), '板内引线不得向上穿过顶部导航栏与状态栏');
});

test('[业务] 板内元素贴近左/右/上/下 4 边缘锚点：正交无自穿、就近出板、零标题穿越', () => {
  const src = board('src', 0, 200, 390, 844);
  const dstRight = board('dst-r', 520, 200, 390, 844);
  const dstLeft = board('dst-l', -520, 200, 390, 844);
  const dstDown = board('dst-d', 0, 1200, 390, 844);
  const dstUp = board('dst-u', 0, -800, 390, 844);

  const cases = [
    { id: 'near-left', rect: { x: 8, y: 400, w: 90, h: 40 }, dst: dstLeft, expectSource: 'left', expectTarget: 'right' },
    { id: 'near-right', rect: { x: 292, y: 400, w: 90, h: 40 }, dst: dstRight, expectSource: 'right', expectTarget: 'left' },
    { id: 'near-top', rect: { x: 140, y: 12, w: 110, h: 36 }, dst: dstUp, expectSource: 'top', expectTarget: 'bottom' },
    { id: 'near-bottom', rect: { x: 140, y: 796, w: 110, h: 36 }, dst: dstDown, expectSource: 'bottom', expectTarget: 'top' },
  ];
  for (const c of cases) {
    const anchors = new Map([[c.id, { status: 'resolved', rect: c.rect, viewport: { w: 390, h: 844 } }]]);
    const [routed] = routeAllEdges([src, c.dst], [{ id: c.id, from: 'src', to: c.dst.id }], anchors);
    assert.equal(routed.sourceSide, c.expectSource, `${c.id} 出口侧应就近朝目标`);
    assert.equal(routed.targetSide, c.expectTarget, `${c.id} 入口侧应正对源侧`);
    assertOrthogonalPolyline(routed.lead.polyline);
    assertOrthogonalPolyline(routed.route.polyline);
    assert.equal(routed.route.corners.length, 0, `${c.id} 正对无遮挡应 0 弯直连`);
    if (c.expectSource !== 'top' && c.expectTarget !== 'top') assertNoTitleBandCrossing(routed, [src, c.dst]);
  }
});

test('[业务] 4 个斜向象限 L 形 1 弯路由（零标题穿越）与障碍阻挡时自动切换备选路径', () => {
  const origin = board('o', 400, 400, 200, 300);
  const quadrants = [
    { name: '右下', target: board('br', 800, 850, 200, 300), s: 'bottom', t: 'left' },
    { name: '右上', target: board('tr', 800, -50, 200, 300), s: 'right', t: 'bottom' },
    { name: '左下', target: board('bl', 0, 850, 200, 300), s: 'bottom', t: 'right' },
    { name: '左上', target: board('tl', 0, -50, 200, 300), s: 'left', t: 'bottom' },
  ];
  for (const q of quadrants) {
    const [routed] = routeAllEdges([origin, q.target], [{ id: `q-${q.name}`, from: 'o', to: q.target.id }]);
    assert.equal(routed.sourceSide, q.s, `${q.name} 应选 ${q.s} 出口`);
    assert.equal(routed.targetSide, q.t, `${q.name} 应选 ${q.t} 入口`);
    assert.equal(routed.route.corners.length, 1, `${q.name} 斜向应走 1 弯 L 形`);
    assertOrthogonalPolyline(routed.route.polyline);
    assertNoTitleBandCrossing(routed, [origin, q.target]);
  }

  // 右下象限阻挡 bottom->left 路径时，优先选零标题穿越的 right->left Z 形避开 blocker 与 br 标题带
  const br = board('br-blk', 800, 850, 200, 300);
  const blocker = board('blk-below', 400, 850, 200, 300);
  const [altBR] = routeAllEdges([origin, br, blocker], [{ id: 'alt-br', from: 'o', to: 'br-blk' }]);
  assert.equal(altBR.sourceSide, 'right');
  assert.equal(altBR.targetSide, 'left');
  assert.equal(altBR.route.corners.length, 2);
  assertNoTitleBandCrossing(altBR, [origin, br, blocker]);
  assertClearOfObstacles(altBR.route, [blocker]);

  // 右上象限阻挡 right->bottom 路径时，优先选零标题穿越的 right->left Z 形避开 blockerRight 与标题带
  const tr = board('tr-blk', 800, -50, 200, 300);
  const blockerRight = board('blk-right', 800, 400, 200, 300);
  const [altTR] = routeAllEdges([origin, tr, blockerRight], [{ id: 'alt-tr', from: 'o', to: 'tr-blk' }]);
  assert.equal(altTR.sourceSide, 'right');
  assert.equal(altTR.targetSide, 'left');
  assert.equal(altTR.route.corners.length, 2);
  assertNoTitleBandCrossing(altTR, [origin, tr, blockerRight]);
  assertClearOfObstacles(altTR.route, [blockerRight]);

  // 显式指定其余 4 种 L 形组合（right->top / left->top / top->left / top->right）均产出精确 1 弯正交 L 形
  const lCombos = [
    { from: 'o', to: 'br', boards: [origin, quadrants[0].target], start: { x: 600, y: 550 }, end: { x: 900, y: 850 }, s: 'right', t: 'top' },
    { from: 'o', to: 'bl', boards: [origin, quadrants[2].target], start: { x: 400, y: 550 }, end: { x: 100, y: 850 }, s: 'left', t: 'top' },
    { from: 'o', to: 'tr', boards: [origin, quadrants[1].target], start: { x: 500, y: 400 }, end: { x: 800, y: 100 }, s: 'top', t: 'left' },
    { from: 'o', to: 'tl', boards: [origin, quadrants[3].target], start: { x: 500, y: 400 }, end: { x: 200, y: 100 }, s: 'top', t: 'right' },
  ];
  for (const combo of lCombos) {
    const r = routeEdge({
      from: combo.from,
      to: combo.to,
      start: combo.start,
      end: combo.end,
      sourceSide: combo.s,
      targetSide: combo.t,
      boards: combo.boards,
    });
    assert.equal(r.mode, 'default');
    assert.equal(r.corners.length, 1, `${combo.s}->${combo.t} 应产出 1 弯 L 形`);
    assertOrthogonalPolyline(r.polyline);
  }
});

test('[业务] 同顶部走廊多条平行连线按 LANE_SPACING 分道错开且不穿标题文字', () => {
  const a = board('ta', 0, 200, 200, 300);
  const mid1 = board('tm1', 320, 200, 200, 300);
  const mid2 = board('tm2', 640, 200, 200, 300);
  const c = board('tc', 960, 200, 200, 300);
  const d = board('td', 1280, 200, 200, 300);
  const below1 = board('tb1', 320, 520, 200, 300);
  const below2 = board('tb2', 640, 520, 200, 300);
  const below3 = board('tb3', 960, 520, 200, 300);
  const boards = [a, mid1, mid2, c, d, below1, below2, below3];
  const edges = [
    { id: 't1', from: 'ta', to: 'tc' },
    { id: 't2', from: 'ta', to: 'td' },
  ];
  const [r1, r2] = routeAllEdges(boards, edges);
  assert.equal(r1.corridor, 'top');
  assert.equal(r2.corridor, 'top');
  assert.equal(r1.routePattern, 'corridor-side');
  assert.equal(r2.routePattern, 'corridor-side');
  const minTitleTop = 200 - 44;
  assert.ok(r1.corridorY <= minTitleTop - TOP_CORRIDOR_MARGIN + 0.01);
  assert.ok(r2.corridorY <= minTitleTop - TOP_CORRIDOR_MARGIN + 0.01);
  assert.ok(Math.abs(r1.corridorY - r2.corridorY) >= LANE_SPACING - 0.5, `同顶部走廊两线间距应 >= ${LANE_SPACING}px`);
  assertNoTitleBandCrossing(r1, [a, mid1, mid2, c, d]);
  assertNoTitleBandCrossing(r2, [a, mid1, mid2, c, d]);
});

test('[业务] 拖动预览与松手静态路由在直连/斜向 L/顶部走廊场景下选边与走廊完全一致（零跳变）', () => {
  const a = board('pa', 0, 200, 390, 844);
  const mid = board('pm', 520, 200, 390, 844);
  const c = board('pc', 1040, 200, 390, 844);
  const diag = board('pd', 520, 1200, 390, 844);
  const anchor = new Map([
    ['e-cross', { status: 'resolved', rect: { x: 20, y: 150, w: 140, h: 40 }, viewport: { w: 390, h: 844 } }],
  ]);

  const scenarios = [
    { name: '跨板顶部走廊', boards: [a, mid, c], edges: [{ id: 'e-cross', from: 'pa', to: 'pc' }], anchors: anchor },
    { name: '斜向 L 形', boards: [a, diag], edges: [{ id: 'e-diag', from: 'pa', to: 'pd' }], anchors: null },
    {
      name: '同走廊多线分道',
      boards: [a, mid, c, board('pe', 1560, 200, 390, 844), board('pb', 520, 1080, 390, 844), board('pb2', 1040, 1080, 390, 844)],
      edges: [{ id: 'e-c1', from: 'pa', to: 'pc' }, { id: 'e-c2', from: 'pa', to: 'pe' }],
      anchors: null,
    },
  ];
  for (const s of scenarios) {
    const preview = routeAllEdges(s.boards, s.edges, s.anchors, { moving: true });
    const settled = routeAllEdges(s.boards, s.edges, s.anchors, { moving: false });
    for (let i = 0; i < s.edges.length; i++) {
      assert.equal(preview[i].sourceSide, settled[i].sourceSide, `${s.name}[${i}] sourceSide 一致`);
      assert.equal(preview[i].targetSide, settled[i].targetSide, `${s.name}[${i}] targetSide 一致`);
      assert.equal(preview[i].corridor, settled[i].corridor, `${s.name}[${i}] corridor 一致`);
      assert.equal(preview[i].corridorY, settled[i].corridorY, `${s.name}[${i}] corridorY 一致`);
      assert.equal(preview[i].routePattern, settled[i].routePattern, `${s.name}[${i}] routePattern 一致`);
    }
  }
});

test('[业务] 垂直错位相邻与紧邻小间距画板路由稳健、不穿障碍不贴边', () => {
  // 垂直错位 Z 形（横向错开但 X 仍有重叠）
  const top = board('vt', 0, 0, 200, 300);
  const bot = board('vb', 120, 440, 200, 300);
  const anchorLeft = new Map([
    ['e-vz', { status: 'resolved', rect: { x: 10, y: 240, w: 60, h: 40 }, viewport: { w: 200, h: 300 } }],
  ]);
  const [vz] = routeAllEdges([top, bot], [{ id: 'e-vz', from: 'vt', to: 'vb' }], anchorLeft);
  assert.equal(vz.sourceSide, 'bottom');
  assert.equal(vz.targetSide, 'top');
  assert.equal(vz.route.corners.length, 2);
  assertOrthogonalPolyline(vz.route.polyline);

  // 紧邻 18px 间距画板：直连干净，不越界
  const tightA = board('ta', 0, 0, 200, 300);
  const tightB = board('tb', 218, 0, 200, 300);
  const [tight] = routeAllEdges([tightA, tightB], [{ id: 'e-tight', from: 'ta', to: 'tb' }]);
  assert.equal(tight.sourceSide, 'right');
  assert.equal(tight.targetSide, 'left');
  assert.equal(tight.route.corners.length, 0);

  // 窄缝 16px 复杂障碍 A* 兜底
  const s = board('sa', 0, 0, 140, 180);
  const t = board('st', 600, 0, 140, 180);
  const walls = [
    board('w1', 260, -240, 120, 380),
    board('w2', 260, 220, 120, 380),
    board('w3', 440, -100, 120, 400),
  ];
  const astarRes = routeEdge({
    from: 'sa', to: 'st',
    start: { x: 140, y: 90 },
    end: { x: 600, y: 90 },
    sourceSide: 'right',
    targetSide: 'left',
    boards: [s, ...walls, t],
  });
  assert.equal(astarRes.mode, 'routed');
  assertClearOfObstacles(astarRes, walls, 3);
});

test('[回归 #310] 正下方相邻 + 上半区右侧元素锚点：必须 straight-v 直连，绝不绕顶或绕底', () => {
  const src = board('s-310', 1550, -84, 390, 844);
  const dst = board('d-310', 1550, 924, 390, 844);
  const anchor = new Map([
    ['e-310', { status: 'resolved', rect: { x: 290, y: 240, w: 64, h: 32 }, viewport: { w: 390, h: 844 } }],
  ]);
  const [r] = routeAllEdges([src, dst], [{ id: 'e-310', from: 's-310', to: 'd-310', anchor: { side: 'bottom' } }], anchor);
  assert.equal(r.sourceSide, 'bottom');
  assert.equal(r.targetSide, 'top');
  assert.equal(r.routePattern, 'straight-v');
  assert.equal(r.corridor, null);
  assert.equal(r.route.corners.length, 0);
  assertOrthogonalPolyline(r.route.polyline);
});

test('[回归 #310] 正下方相邻且存在第三画板（y: 1932）：仍选 straight-v 零弯直连，绝不选 corridor-side (top)', () => {
  const src = board('s-310b', 1550, -84, 390, 844);
  const dst = board('d-310b', 1550, 924, 390, 844);
  const third = board('t-310b', 1550, 1932, 390, 844);
  const anchor = new Map([
    ['e-310b', { status: 'resolved', rect: { x: 290, y: 240, w: 64, h: 32 }, viewport: { w: 390, h: 844 } }],
  ]);
  const [r] = routeAllEdges([src, dst, third], [{ id: 'e-310b', from: 's-310b', to: 'd-310b', anchor: { side: 'bottom' } }], anchor);
  assert.equal(r.sourceSide, 'bottom');
  assert.equal(r.targetSide, 'top');
  assert.equal(r.routePattern, 'straight-v');
  assert.equal(r.corridor, null);
  assert.equal(r.route.corners.length, 0);
  assertOrthogonalPolyline(r.route.polyline);
});

test('[回归 #310] 正下方跨板（中间隔障碍板）：走 left/right 2 弯垂直走廊，零碰撞零穿标题', () => {
  const src = board('s-cross-v', 1550, -84, 390, 844);
  const mid = board('m-cross-v', 1550, 924, 390, 844);
  const dst = board('d-cross-v', 1550, 1932, 390, 844);
  const [r] = routeAllEdges([src, mid, dst], [{ id: 'e-cross-v', from: 's-cross-v', to: 'd-cross-v' }]);
  assert.equal(r.routePattern, 'corridor-h');
  assert.ok(r.corridor === 'right' || r.corridor === 'left', `期望 left/right 垂直走廊，实际 ${r.corridor}`);
  assert.equal(r.sourceSide, r.corridor);
  assert.equal(r.targetSide, r.corridor);
  assert.equal(r.route.corners.length, 2);
  assert.ok(Number.isFinite(r.corridorX));
  assertClearOfObstacles(r.route, [mid]);
  assertNoTitleBandCrossing(r, [src, mid, dst]);
});

test('[回归 #310] 正上方相邻 + 下半区元素锚点：必须 straight-v (top -> bottom) 零弯直连，绝不贯穿源画板', () => {
  const src = board('s-up', 1550, 924, 390, 844);
  const dst = board('d-up', 1550, -84, 390, 844);
  const anchor = new Map([
    ['e-up', { status: 'resolved', rect: { x: 150, y: 700, w: 90, h: 40 }, viewport: { w: 390, h: 844 } }],
  ]);
  const [r] = routeAllEdges([src, dst], [{ id: 'e-up', from: 's-up', to: 'd-up' }], anchor);
  assert.equal(r.sourceSide, 'top');
  assert.equal(r.targetSide, 'bottom');
  assert.equal(r.routePattern, 'straight-v');
  assert.equal(r.corridor, null);
  assert.equal(r.route.corners.length, 0);
  assertOrthogonalPolyline(r.route.polyline);
});

test('[回归 #310] 正右侧相邻 + 极左侧元素锚点：必须 straight-h (right -> left) 零弯直连', () => {
  const src = board('s-right-adj', 0, 200, 390, 844);
  const dst = board('d-right-adj', 520, 200, 390, 844);
  const anchor = new Map([
    ['e-right-adj', { status: 'resolved', rect: { x: 10, y: 400, w: 48, h: 36 }, viewport: { w: 390, h: 844 } }],
  ]);
  const [r] = routeAllEdges([src, dst], [{ id: 'e-right-adj', from: 's-right-adj', to: 'd-right-adj' }], anchor);
  assert.equal(r.sourceSide, 'right');
  assert.equal(r.targetSide, 'left');
  assert.equal(r.routePattern, 'straight-h');
  assert.equal(r.corridor, null);
  assert.equal(r.route.corners.length, 0);
  assertOrthogonalPolyline(r.route.polyline);
});

test('[回归 #310] 垂直跨板多线分道按 LANE_SPACING 错开且拖动预览/松手零跳变', () => {
  const src = board('vs', 1550, -84, 390, 844);
  const mid1 = board('vm1', 1550, 924, 390, 844);
  const dst1 = board('vd1', 1550, 1932, 390, 844);
  const dst2 = board('vd2', 1550, 2940, 390, 844);
  const boards = [src, mid1, dst1, dst2];
  const edges = [
    { id: 'v1', from: 'vs', to: 'vd1' },
    { id: 'v2', from: 'vs', to: 'vd2' },
  ];
  const preview = routeAllEdges(boards, edges, null, { moving: true });
  const settled = routeAllEdges(boards, edges, null, { moving: false });
  assert.equal(settled[0].routePattern, 'corridor-h');
  assert.equal(settled[1].routePattern, 'corridor-h');
  assert.equal(settled[0].corridor, settled[1].corridor);
  assert.ok(
    Math.abs(settled[0].corridorX - settled[1].corridorX) >= LANE_SPACING - 0.5,
    `同垂直走廊两线间距应 >= ${LANE_SPACING}px，实际 ${Math.abs(settled[0].corridorX - settled[1].corridorX)}`,
  );
  for (let i = 0; i < edges.length; i++) {
    assert.equal(preview[i].sourceSide, settled[i].sourceSide);
    assert.equal(preview[i].targetSide, settled[i].targetSide);
    assert.equal(preview[i].corridor, settled[i].corridor);
    assert.equal(preview[i].corridorX, settled[i].corridorX);
    assert.equal(preview[i].routePattern, settled[i].routePattern);
  }
  assertClearOfObstacles(settled[0].route, [mid1]);
  assertClearOfObstacles(settled[1].route, [mid1, dst1]);
  assertNoTitleBandCrossing(settled[0], boards);
  assertNoTitleBandCrossing(settled[1], boards);
});

test('[回归 #310] 3×3 多列网格同列跨板：优先利用 120px 列间隙走 corridor-h（2 弯、零碰撞）', () => {
  const s = board('g-s', 1550, -84, 390, 844);
  const mid = board('g-mid', 1550, 924, 390, 844);
  const t = board('g-t', 1550, 1932, 390, 844);
  const leftCol = [
    board('g-l1', 1040, -84, 390, 844),
    board('g-l2', 1040, 924, 390, 844),
    board('g-l3', 1040, 1932, 390, 844),
  ];
  const rightCol = [
    board('g-r1', 2060, -84, 390, 844),
    board('g-r2', 2060, 924, 390, 844),
    board('g-r3', 2060, 1932, 390, 844),
  ];
  const boards = [s, mid, t, ...leftCol, ...rightCol];
  const [r] = routeAllEdges(boards, [{ id: 'g-e', from: 'g-s', to: 'g-t' }]);
  assert.equal(r.routePattern, 'corridor-h');
  assert.ok(r.corridor === 'right' || r.corridor === 'left', `期望 left/right 垂直走廊，实际 ${r.corridor}`);
  assert.equal(r.route.corners.length, 2);
  if (r.corridor === 'right') {
    assert.ok(r.corridorX > 1550 + 390 && r.corridorX < 2060, `right corridorX=${r.corridorX} 须落在 [1940, 2060] 列间隙内`);
  } else {
    assert.ok(r.corridorX > 1040 + 390 && r.corridorX < 1550, `left corridorX=${r.corridorX} 须落在 [1430, 1550] 列间隙内`);
  }
  assertClearOfObstacles(r.route, [mid, ...leftCol, ...rightCol]);
  assertNoTitleBandCrossing(r, boards);
});
