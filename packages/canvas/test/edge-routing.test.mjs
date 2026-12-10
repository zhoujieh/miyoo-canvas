import assert from 'node:assert/strict';
import test from 'node:test';
import { allocateEdgeEndpoints, arrowPathOf, boardBounds, edgeEndpoints, horizontalChords, placeEdgeLabel, routeEdge } from '../src/flow/edge-routing.mjs';

const board = (id, x, y, w = 140, h = 180) => ({ id, x, y, w, h });
const first = board('a', 0, 0);
const last = board('b', 900, 0);
function route(source, target, obstacles = [], options) {
  return routeEdge({
    from: source.id, to: target.id,
    ...edgeEndpoints(source, target),
    boards: source === target ? [source, ...obstacles] : [source, ...obstacles, target], ...options,
  });
}

function samples(segments) {
  return segments.flatMap(([a, b, c, d]) => Array.from({ length: 301 }, (_, index) => {
    const t = index / 300, s = 1 - t;
    const evalAt = axis => s ** 3 * a[axis] + 3 * s ** 2 * t * b[axis] + 3 * s * t ** 2 * c[axis] + t ** 3 * d[axis];
    return { x: evalAt('x'), y: evalAt('y') };
  }));
}

function assertClear(result, obstacles) {
  assert.equal(result.mode, 'routed');
  const points = samples(result.segments);
  for (const obstacle of obstacles) {
    const { left, right, top, bottom } = boardBounds(obstacle, 8);
    assert.ok(points.every(p => p.x <= left || p.x >= right || p.y <= top || p.y >= bottom), obstacle.id);
  }
  // 前后两个控制柄共线且同向，段与段之间没有可见折角。
  for (const [index, previous] of result.segments.slice(0, -1).entries()) {
    const [, , before, end] = previous;
    const [start, after] = result.segments[index + 1];
    assert.deepEqual(start, end);
    const ax = end.x - before.x, ay = end.y - before.y, bx = after.x - start.x, by = after.y - start.y;
    assert.ok(Math.abs(ax * by - ay * bx) < 1e-8);
    assert.ok(ax * bx + ay * by > 0);
  }
  return points;
}

test('无障碍时保留原控制点和 SVG 路径', () => {
  const target = board('b', 640, 140);
  const result = route(first, target);
  assert.equal(result.mode, 'default');
  assert.equal(result.path, 'M 140 90 C 370 90, 410 230, 640 230');
  assert.deepEqual(result.midpoint, { x: 390, y: 160 });
});

test('绕过一块挡路画板和标题带', () => {
  const obstacles = [board('middle', 370, 115, 180, 160)];
  const result = route(first, last, obstacles);
  assertClear(result, obstacles);
  assert.ok(result.length <= 760 * 2.5);
});

test('绕过两块挡路画板', () => {
  const obstacles = [board('upper', 320, -160, 130, 340), board('lower', 550, 85, 130, 290)];
  const result = route(first, last, obstacles);
  assertClear(result, obstacles);
  assert.ok(result.length <= 760 * 2.5);
});

test("回连在源左缘出发，沿原公式进入目标右缘", () => {
  const result = route(last, first);
  assert.equal(result.mode, "default");
  assert.equal(result.path, "M 900 90 C 550.4 90, 489.6 90, 140 90");
  const anchored = edgeEndpoints(last, first, { y: 0.25 });
  assert.deepEqual(anchored.start, { x: 900, y: 45 });
  assert.deepEqual(anchored.end, { x: 140, y: 90 });
});

test("互连的端口各错开 16px，并避开正向锚点", () => {
  const [forward, backward] = allocateEdgeEndpoints([first, last], [
    { from: "a", to: "b" },
    { from: "b", to: "a" },
    { from: "a", to: "b", anchor: { point: { y: 0.2 } } },
  ]);
  assert.equal(backward.start.y - forward.end.y, 16);
  assert.equal(backward.end.y - forward.start.y, 16);
  assert.equal(backward.start.x, forward.end.x);
  assert.equal(backward.end.x, forward.start.x);
});

test("回连被画板挡住时换道，水平进入目标右缘且长度不超过两倍", () => {
  const obstacles = [board("middle", 370, 70, 140, 100)];
  const result = route(last, first, obstacles);
  assertClear(result, obstacles);
  const startLead = result.segments[0], endLead = result.segments.at(-1);
  assert.ok(startLead.every(p => p.y === 90));
  assert.ok(endLead.every(p => p.y === 90));
  assert.equal(startLead[0].x - startLead[3].x, 40);
  assert.equal(endLead[0].x - endLead[3].x, 40);
  assert.ok(result.length <= 760 * 2);
});

test("同一入口的换道连线共用水平引线，箭头沿真实切线", () => {
  const origins = [board("high", 0, -200), board("low", 0, 100)];
  const blocker = board("middle", 340, -180, 195, 380);
  for (const origin of origins) {
    const result = route(origin, last, [blocker], { sharedEntry: true });
    assertClear(result, [blocker]);
    const [first, ...rest] = result.segments;
    const endLead = rest.at(-1);
    assert.ok(first.every(p => p.y === first[0].y));
    assert.equal(first[3].x - first[0].x, 40);
    assert.ok(endLead.every(p => p.y === 90));
    assert.equal(endLead[3].x - endLead[0].x, 40);
    assert.equal(arrowPathOf(endLead[3], result.direction, 5), "M 891 85 L 900 90 891 95");
  }
  const clearApproach = route(origins[0], last, [], { sharedEntry: true });
  assert.equal(clearApproach.mode, "routed");
  assert.ok(clearApproach.segments.at(-1).every(p => p.y === 90));
  assert.equal(arrowPathOf({ x: 140, y: 90 }, route(last, first).direction, 5), "M 149 95 L 140 90 149 85");
});

test('找不到限长内的连线时回退到默认曲线', () => {
  const blocker = board('blocked', 340, -2000, 200, 4000);
  const result = route(first, last, [blocker]);
  assert.equal(result.mode, 'fallback');
  assert.equal(result.path, route(first, last).path);
});

test("大落差的畅通曲线也要满足箭头长度处的弦线", () => {
  const source = board("submit", 2064, 72, 320, 400);
  const target = board("progress", 2574, 1764, 320, 400);
  const result = route(source, target);
  assert.equal(result.mode, "routed");
  assert.ok(horizontalChords(result, 1.8 * 2.8 / 0.35));
  assert.ok(result.segments[0].every(p => p.y === 272));
  assert.ok(result.segments.at(-1).every(p => p.y === 1964));
});

test("非互连回连避开同侧其他入线、正向出口和已分配回连", () => {
  const boards = [
    board("b", 534, 72, 320, 400), board("g", 1044, 72, 320, 400),
    board("h", 1554, 72, 320, 400), board("f", 2064, 72, 320, 400),
  ];
  const [bg, gh, bf, hb, fb] = allocateEdgeEndpoints(boards, [
    { from: "b", to: "g" }, { from: "g", to: "h" }, { from: "b", to: "f" },
    { from: "h", to: "b" }, { from: "f", to: "b" },
  ]);
  assert.deepEqual(gh.end, { x: 1554, y: 272 });
  assert.deepEqual(hb.start, { x: 1554, y: 288 });
  assert.equal(hb.end.x, bg.start.x);
  assert.equal(hb.end.y - bg.start.y, 16);
  assert.ok(Math.abs(fb.end.y - bf.start.y) >= 16);
  assert.ok(Math.abs(fb.end.y - hb.end.y) >= 16);
});

test("评审反例二的 Q→T 可从 16px 缝隙绕过 R", () => {
  const q = board("q", 360, 72, 320, 400), t = board("t", 1200, 72, 320, 400);
  const obstacles = [board("p", 24, 72, 320, 400), board("r", 696, 72, 320, 400), board("s", 360, 700, 320, 400)];
  const result = route(q, t, obstacles);
  assert.equal(result.mode, "routed");
  assert.ok(result.segments[0][3].x <= 696);
  for (const obstacle of obstacles) {
    const box = boardBounds(obstacle);
    assert.ok(samples(result.segments).every(p => p.x <= box.left || p.x >= box.right || p.y <= box.top || p.y >= box.bottom));
  }
});

test("自环拱出标题带 16px，水平进入且标签可落在环顶", () => {
  const result = route(first, first);
  assert.equal(result.mode, "self");
  const box = boardBounds(first);
  const points = samples(result.segments);
  assert.ok(Math.min(...points.map(p => p.y)) <= box.top - 16);
  assert.ok(points.every(p => p.x <= box.left || p.x >= box.right || p.y <= box.top || p.y >= box.bottom));
  assert.ok(horizontalChords(result));
  const { rest } = placeEdgeLabel(result, { width: 64, height: 18 }, [boardBounds(first, 4)], []);
  assert.deepEqual(rest.center, result.midpoint);
});

test("标签碰撞用胶囊实际宽，不占满 foreignObject", () => {
  const result = route(first, last);
  const obstacle = { left: 554, right: 590, top: 78, bottom: 100 };
  const { rest } = placeEdgeLabel(result, { width: 180, collisionWidth: 54, height: 20 }, [obstacle], []);
  assert.deepEqual(rest.center, result.midpoint);
  assert.equal(rest.box.right - rest.box.left, 54);
});

test('标签从中点移到最近空隙，完全盖住时隐藏', () => {
  const result = route(first, last);
  const obstacle = { left: 500, right: 550, top: 70, bottom: 115 };
  const size = { width: 60, height: 20 };
  const position = placeEdgeLabel(result, size, [obstacle], []);
  assert.ok(Math.abs(position.rest.center.x - 468) < 0.05);
  const active = placeEdgeLabel(result, size, [], [{ left: 120, right: 880, top: 70, bottom: 115 }]);
  assert.equal(active.rest, null);
  assert.ok(active.active);
  assert.deepEqual(placeEdgeLabel(result, size, [{ left: 0, right: 1000, top: 70, bottom: 115 }], []),
    { rest: null, active: null });
});
