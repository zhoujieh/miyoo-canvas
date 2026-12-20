import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BACK_BOUNDARY_NOTICE, createBackBoundaryHub } from '../../src/board/back-boundary.mjs';

test('[业务] 首层返回边界提示文案固定为「已是流程起点」', () => {
  assert.equal(BACK_BOUNDARY_NOTICE, '已是流程起点');
});

test('[业务] 边界事件按画板 id 通知所有订阅者，取消订阅后不再收到', () => {
  const hub = createBackBoundaryHub();
  const seen = [];
  const first = id => seen.push(['first', id]);
  const second = id => seen.push(['second', id]);
  const unsubscribeFirst = hub.subscribe(first);
  hub.subscribe(second);

  hub.emit('board-a');
  assert.deepEqual(seen, [['first', 'board-a'], ['second', 'board-a']]);

  assert.equal(unsubscribeFirst(), true);
  hub.emit('board-b');
  assert.deepEqual(seen.slice(2), [['second', 'board-b']]);
});

test('[业务] 没有订阅者时发出边界事件不报错', () => {
  const hub = createBackBoundaryHub();
  assert.doesNotThrow(() => hub.emit('board-a'));
});
