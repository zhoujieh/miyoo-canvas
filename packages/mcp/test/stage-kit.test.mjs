import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mountMiyooStage, parseStageParams } from '../stage-kit/miyoo-stage-kit.js';

test('stage-kit: 导出 mountMiyooStage 与 parseStageParams 并正确解析 URL 查询参数', () => {
  assert.equal(typeof mountMiyooStage, 'function');
  assert.equal(typeof parseStageParams, 'function');

  assert.deepEqual(parseStageParams(''), { storyId: null, variant: null, theme: null });
  assert.deepEqual(parseStageParams('?c=button&variant=primary&theme=dark'), {
    storyId: 'button',
    variant: 'primary',
    theme: 'dark',
  });
  assert.deepEqual(parseStageParams('c=toast&theme=light'), {
    storyId: 'toast',
    variant: null,
    theme: 'light',
  });
  assert.deepEqual(parseStageParams('?c=%20badge%20&theme=sepia'), {
    storyId: 'badge',
    variant: null,
    theme: null,
  });
});

test('stage-kit: mountMiyooStage 缺省 root 时抛出明确错误', () => {
  assert.throws(() => mountMiyooStage({ root: /** @type {any} */ (null), stories: [] }), /root/);
});
