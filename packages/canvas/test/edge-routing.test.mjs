import assert from 'node:assert/strict';
import test from 'node:test';
import { boardBounds, placeEdgeLabel, routeEdge } from '../src/edge-routing.mjs';

const board = (id, x, y, w = 140, h = 180) => ({ id, x, y, w, h });
const first = board('a', 0, 0);
const last = board('b', 900, 0);
function route(source, target, obstacles = [], options) {
  return routeEdge({
    from: source.id, to: target.id,
    start: { x: source.x + source.w, y: source.y + source.h / 2 },
    end: { x: target.x, y: target.y + target.h / 2 },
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
  const target = board('b', 640, 260);
  const result = route(first, target);
  assert.equal(result.mode, 'default');
  assert.equal(result.path, 'M 140 90 C 370 90, 410 350, 640 350');
  assert.deepEqual(result.midpoint, { x: 390, y: 220 });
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

test('回边从两块端点画板下方穿过', () => {
  const result = route(last, first, []);
  assertClear(result, [first, last].map(board => ({ ...board, x: board.x + 9, w: board.w - 18, h: board.h - 9 })));
  const points = samples(result.segments);
  assert.ok(points.some(p => p.x > 140 && p.x < 900 && p.y > 188));
  assert.ok(result.length <= 1040 * 2.5);
});

test('下方有障碍时，位于左侧的终点也从左缘入板', () => {
  const obstacles = [board('middle', 370, 200, 140, 180)];
  const result = route(last, first, obstacles, { back: true });
  const points = assertClear(result, obstacles);
  assert.ok(points.at(-2).x < points.at(-1).x);
});

test('找不到限长内的连线时回退到默认曲线', () => {
  const blocker = board('blocked', 340, -2000, 200, 4000);
  const result = route(first, last, [blocker]);
  assert.equal(result.mode, 'fallback');
  assert.equal(result.path, route(first, last).path);
});

test('自环保持原上拱', () => {
  const result = route(first, first);
  assert.equal(result.mode, 'self');
  assert.equal(result.path, 'M 140 90 C 212 -54, -72 -54, 0 90');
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
