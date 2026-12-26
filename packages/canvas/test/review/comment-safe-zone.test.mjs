import assert from 'node:assert/strict';
import test from 'node:test';
import {
  COMMENT_CURSOR_SAFE_MARGIN_PX,
  COMMENT_SAFE_ZONE_SELECTORS,
  collectCommentSafeZoneRects,
  isClientPointInCommentSafeZone,
  isPointInCommentSafeZone,
} from '../../src/review/review-geometry.mjs';

test('[业务] 评论模式安全缓冲区：20px 外扩判定精确拦截头像钉与输入框周边，离开后正常放行', () => {
  assert.equal(COMMENT_CURSOR_SAFE_MARGIN_PX, 20);
  const rects = [
    { left: 200, top: 180, right: 234, bottom: 214, width: 34, height: 34 }, // 头像钉
    { left: 500, top: 300, width: 368, height: 48 }, // 输入框（仅传 width/height）
    { left: 0, top: 0, width: 0, height: 0 }, // 隐藏/退化元素应忽略
  ];

  // 头像钉内部与 20px 安全外扩边界 → 命中安全区
  assert.equal(isPointInCommentSafeZone({ x: 217, y: 197 }, rects), true);
  assert.equal(isPointInCommentSafeZone({ x: 180, y: 180 }, rects), true);
  assert.equal(isPointInCommentSafeZone({ x: 254, y: 234 }, rects), true);
  // 越过 20px（21px）→ 恢复可落钉
  assert.equal(isPointInCommentSafeZone({ x: 179, y: 197 }, rects), false);
  assert.equal(isPointInCommentSafeZone({ x: 255, y: 197 }, rects), false);

  // 输入框 20px 缓冲区命中与边界放行
  assert.equal(isPointInCommentSafeZone({ x: 480, y: 320 }, rects), true);
  assert.equal(isPointInCommentSafeZone({ x: 888, y: 368 }, rects), true);
  assert.equal(isPointInCommentSafeZone({ x: 889, y: 320 }, rects), false);

  // 隐藏/零尺寸元素不构成安全区
  assert.equal(isPointInCommentSafeZone({ x: 5, y: 5 }, rects), false);

  // 非法坐标/空数组安全返回 false
  assert.equal(isPointInCommentSafeZone(null, rects), false);
  assert.equal(isPointInCommentSafeZone({ x: NaN, y: 10 }, rects), false);
  assert.equal(isPointInCommentSafeZone({ x: 217, y: 197 }, []), false);
});

test('[业务] collectCommentSafeZoneRects 与 isClientPointInCommentSafeZone 覆盖头像钉/输入框/浮层选择器', () => {
  for (const selector of [
    '[data-testid="unified-avatar-pin"]',
    '[data-testid="free-canvas-parked-pin"]',
    '[data-testid="inline-parked-pin"]',
    '[data-draft-pin]',
    '[data-testid="companion-entry-portal"]',
    '.canvas-inline-surface',
    '.empty-canvas-chat-composer',
    '[data-testid="companion-agent-popover"]',
    '.slash-command-menu',
  ]) {
    assert.ok(COMMENT_SAFE_ZONE_SELECTORS.includes(selector), `应包含选择器 ${selector}`);
  }

  let queried = '';
  const mockDoc = {
    querySelectorAll(sel) {
      queried = sel;
      return [
        { getBoundingClientRect: () => ({ left: 100, top: 100, right: 134, bottom: 134, width: 34, height: 34 }) },
        { getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }) },
      ];
    },
  };
  const collected = collectCommentSafeZoneRects(mockDoc);
  assert.equal(queried, COMMENT_SAFE_ZONE_SELECTORS);
  assert.equal(collected.length, 1);
  assert.equal(isClientPointInCommentSafeZone({ x: 150, y: 110 }, mockDoc), true);
  assert.equal(isClientPointInCommentSafeZone({ x: 160, y: 110 }, mockDoc), false);
});
