import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  adaptLiveElementForBoard,
  adaptPatchForLiveDom,
  restoreSurfaceUnitsInChanges,
  selectionAt,
} from '../../src/inspector/style-draft-helpers.mjs';

const miniappBoard = {
  id: 'mp-home',
  title: '首页',
  device: { w: 375, h: 812 },
  source: { kind: 'miniapp', entryPath: 'pages/home/index', designWidth: 750 },
};

test('[Canvas] 小程序活页元素属性双向换算 rpx <-> px，修改单保留 rpx 交付', () => {
  const rawEl = {
    selector: '.title',
    tag: 'view',
    text: '商品标题',
    computed: { fontSize: '16px', padding: '12px 16px' },
    styles: {
      fontSize: { inline: '16px', computed: '16px' },
      padding: { inline: '', computed: '12px 16px' },
      opacity: { inline: '', computed: '0.8' },
    },
  };

  const adapted = adaptLiveElementForBoard(rawEl, miniappBoard);
  assert.equal(adapted.unit, 'rpx');
  assert.equal(adapted.styles.fontSize.computed, '32rpx');
  assert.equal(adapted.styles.fontSize.inline, '32rpx');
  assert.equal(adapted.styles.padding.computed, '24rpx 32rpx');
  assert.equal(adapted.styles.opacity.computed, '0.8');

  const sel = selectionAt({ state: { route: '/pages/home/index', scrollX: 0, scrollY: 0 } }, 'doc-1', rawEl, 'mp-home', miniappBoard);
  assert.equal(sel.element.unit, 'rpx');
  assert.equal(sel.element.styles.fontSize.computed, '32rpx');

  const domPatch = adaptPatchForLiveDom({ fontSize: '36rpx', padding: '20rpx 24rpx', color: '#111111' }, miniappBoard);
  assert.deepEqual(domPatch, { fontSize: '18px', padding: '10px 12px', color: '#111111' });

  const restored = restoreSurfaceUnitsInChanges(
    [
      { prop: 'fontSize', before: '16px', after: '18px', value: '18px' },
      { prop: 'padding', before: '12px', after: '10px', value: '10px' },
    ],
    { fontSize: '36rpx' },
    [{ prop: 'padding', before: '24rpx', after: '20rpx', value: '20rpx' }],
    miniappBoard,
  );
  assert.equal(restored[0].before, '32rpx');
  assert.equal(restored[0].after, '36rpx');
  assert.equal(restored[0].value, '36rpx');
  assert.equal(restored[1].before, '24rpx');
  assert.equal(restored[1].after, '20rpx');
  assert.equal(restored[1].value, '20rpx');

  const webBoard = { id: 'web-1', device: { w: 1440, h: 900 }, source: { kind: 'url', service: 'web', path: '/' } };
  assert.equal(adaptLiveElementForBoard(rawEl, webBoard), rawEl);
});
