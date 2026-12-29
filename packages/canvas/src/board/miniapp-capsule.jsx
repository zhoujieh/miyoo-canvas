// @ts-check
import React from 'react';
import { resolveMiniappCapsuleState } from './surface-drivers.mjs';
import './surface-chrome.css';

/**
 * 小程序右上角官方胶囊按钮安全禁区轮廓与控件遮挡碰撞告警角标。
 * 全部外观通过 `.device-miniapp-*` 与 `tokens.css` 语义变量驱动，零硬编码色值。
 */
export function MiniappCapsuleOverlay(/** @type {any} */ { board, viewport = null, device = undefined, service = null }) {
  const state = resolveMiniappCapsuleState(board, { viewport, device, service });
  if (!state.enabled || !state.rect) return null;

  const { rect, collisions, hasCollision, collisionCount } = state;
  const collisionLabel = hasCollision
    ? `胶囊禁区遮挡 ${collisionCount} 个控件：${collisions.slice(0, 3).map((/** @type {any} */ item) => item.text || item.nodeId).join('、')}`
    : '小程序右上角胶囊安全禁区';

  const badgeTop = rect.y + rect.h + 4;
  const badgeRight = Math.max(4, (state.viewport?.w ?? 375) - (rect.x + rect.w));

  return (
    <div className="device-miniapp-chrome" data-overlay="true" data-miniapp-capsule-layer="true">
      <div
        className="device-miniapp-capsule"
        data-miniapp-capsule="true"
        data-collision={hasCollision ? 'true' : undefined}
        role="img"
        aria-label={collisionLabel}
        title={collisionLabel}
        style={{
          left: rect.x,
          top: rect.y,
          width: rect.w,
          height: rect.h,
        }}
      >
        <span className="device-miniapp-capsule-dots" aria-hidden="true">•••</span>
        <span className="device-miniapp-capsule-divider" aria-hidden="true" />
        <span className="device-miniapp-capsule-ring" aria-hidden="true">◎</span>
      </div>
      {hasCollision && (
        <span
          className="device-miniapp-collision-badge"
          data-testid="miniapp-capsule-collision-badge"
          role="status"
          aria-label={collisionLabel}
          title={collisionLabel}
          style={{
            top: badgeTop,
            right: badgeRight,
          }}
        >
          {`遮挡 ${collisionCount}`}
        </span>
      )}
    </div>
  );
}
