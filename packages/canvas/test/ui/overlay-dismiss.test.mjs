import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bindEscapeDismiss,
  bindOutsidePointerDown,
  createHoverIntent,
} from '../../src/ui/overlay-dismiss.mjs';

function createMockTarget() {
  const listeners = new Map();
  return {
    listeners,
    addEventListener(type, fn, capture) {
      listeners.set(`${type}:${Boolean(capture)}`, fn);
    },
    removeEventListener(type, fn, capture) {
      const key = `${type}:${Boolean(capture)}`;
      if (listeners.get(key) === fn) listeners.delete(key);
    },
    emit(type, event, capture = true) {
      listeners.get(`${type}:${Boolean(capture)}`)?.(event);
    },
  };
}

test('[业务] overlay-dismiss：bindEscapeDismiss 仅响应 Escape、尊重 shouldIgnore 并正确解绑', () => {
  const target = createMockTarget();
  const seen = [];
  const dispose = bindEscapeDismiss({
    target,
    capture: true,
    shouldIgnore: event => event.isComposing || event.defaultPrevented,
    onEscape: event => seen.push(event.id),
  });

  target.emit('keydown', { key: 'Enter', id: 'enter' });
  target.emit('keydown', { key: 'Escape', isComposing: true, id: 'composing' });
  target.emit('keydown', { key: 'Escape', defaultPrevented: true, id: 'prevented' });
  target.emit('keydown', { key: 'Escape', id: 'valid' });
  assert.deepEqual(seen, ['valid']);

  dispose();
  assert.equal(target.listeners.size, 0);
  target.emit('keydown', { key: 'Escape', id: 'after-dispose' });
  assert.deepEqual(seen, ['valid']);
});

test('[业务] overlay-dismiss：bindOutsidePointerDown 尊重 capture 与 isInside 守卫并支持卸载', () => {
  const target = createMockTarget();
  const outside = [];
  const dispose = bindOutsidePointerDown({
    target,
    capture: false,
    isInside: event => event.inside === true,
    onOutside: event => outside.push(event.id),
  });

  target.emit('pointerdown', { inside: true, id: 'inner' }, false);
  target.emit('pointerdown', { inside: false, id: 'outer' }, false);
  assert.deepEqual(outside, ['outer']);

  dispose();
  assert.equal(target.listeners.size, 0);
});

test('[业务] overlay-dismiss：createHoverIntent 合并重复 schedule 并支持 cancel/dispose', () => {
  let nextId = 1;
  const timers = new Map();
  let leaves = 0;

  const hover = createHoverIntent({
    delay: 150,
    onLeave: () => { leaves += 1; },
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer: id => { timers.delete(id); },
  });

  hover.schedule();
  hover.schedule();
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].ms, 150);

  hover.cancel();
  assert.equal(timers.size, 0);
  assert.equal(leaves, 0);

  hover.schedule();
  const [[id, entry]] = [...timers.entries()];
  timers.delete(id);
  entry.fn();
  assert.equal(leaves, 1);

  hover.schedule();
  hover.dispose();
  assert.equal(timers.size, 0);
});
