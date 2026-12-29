// @ts-check
import { normalizeAnchorRouteKey } from '@miyoo/schema/element-anchor';

export const PIN_SIZE = 34;
export const COMMENT_CURSOR_SAFE_MARGIN_PX = 20;
export const COMMENT_SAFE_ZONE_SELECTORS = [
  '[data-testid="unified-avatar-pin"]',
  '.unified-avatar-pin',
  '[data-testid="free-canvas-parked-pin"]',
  '[data-testid="inline-parked-pin"]',
  '[data-draft-pin]',
  '[data-testid="companion-entry-portal"]',
  '.companion-entry-portal',
  '.canvas-inline-surface',
  '.empty-canvas-chat-composer',
  '[data-testid="companion-agent-popover"]',
  '.slash-command-menu',
].join(', ');

/**
 * 判断视口坐标是否落在任一矩形外扩 `margin` 像素后的安全缓冲区内。
 */
export function isPointInCommentSafeZone(/** @type {any} */ point, /** @type {any} */ rects = [], margin = COMMENT_CURSOR_SAFE_MARGIN_PX) {
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
  if (!Array.isArray(rects) || rects.length === 0) return false;
  const pad = Number.isFinite(margin) && margin >= 0 ? margin : COMMENT_CURSOR_SAFE_MARGIN_PX;
  for (let i = 0; i < rects.length; i += 1) {
    const r = rects[i];
    if (!r || !Number.isFinite(r.left) || !Number.isFinite(r.top)) continue;
    const right = Number.isFinite(r.right) ? r.right : (Number.isFinite(r.width) ? r.left + r.width : NaN);
    const bottom = Number.isFinite(r.bottom) ? r.bottom : (Number.isFinite(r.height) ? r.top + r.height : NaN);
    if (!(right > r.left) || !(bottom > r.top)) continue;
    if (point.x >= r.left - pad && point.x <= right + pad && point.y >= r.top - pad && point.y <= bottom + pad) {
      return true;
    }
  }
  return false;
}

/**
 * 采集当前文档中所有头像钉、评论/Chat 输入框、会话卡及浮层菜单的可见视口矩形。
 */
export function collectCommentSafeZoneRects(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc || typeof doc.querySelectorAll !== 'function') return [];
  const nodes = doc.querySelectorAll(COMMENT_SAFE_ZONE_SELECTORS);
  const rects = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i];
    if (!el || typeof el.getBoundingClientRect !== 'function') continue;
    const rect = el.getBoundingClientRect();
    if (rect && rect.width > 0 && rect.height > 0) rects.push(rect);
  }
  return rects;
}

/**
 * 便捷判定：给定视口坐标是否处于评论模式安全缓冲区内。
 */
export function isClientPointInCommentSafeZone(
  /** @type {any} */ point,
  doc = typeof document !== 'undefined' ? document : null,
  margin = COMMENT_CURSOR_SAFE_MARGIN_PX,
) {
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
  return isPointInCommentSafeZone(point, collectCommentSafeZoneRects(doc), margin);
}
export const COMPOSER_WIDTH = 320;
export const VOICE_COMPOSER_WIDTH = 220;
export const COMPOSER_MIN_HEIGHT = 44;
export const CARD_WIDTH = 320;

export const clamp = (/** @type {any} */ value, /** @type {any} */ low, /** @type {any} */ high) => {
  if (high < low) return low;
  return Math.max(low, Math.min(value, high));
};

// 所有量均为屏幕 CSS 像素。返回一次性平移量，绝不修改画板坐标或缩放。
export function markerCameraShift(/** @type {any} */ point, /** @type {any} */ bounds) {
  const { left, right, top, bottom } = bounds;
  const w = right - left, h = bottom - top;
  const last = right - 8 - (PIN_SIZE / 2 + 10) - COMPOSER_WIDTH;
  const center = left + w / 2;
  const goal = Math.min(center, Math.max(left + PIN_SIZE / 2 + 8, last));
  const inX = Math.abs(point.x - center) <= w * .3 && point.x <= last;
  const dy = top + h / 2 - point.y;
  return { dx: inX ? 0 : goal - point.x, dy: Math.abs(dy) <= h * .15 ? 0 : dy };
}

function rectOverlapArea(/** @type {any} */ a, /** @type {any} */ b) {
  if (!a || !b) return 0;
  const xOverlap = Math.max(0, Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left));
  const yOverlap = Math.max(0, Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top));
  return xOverlap * yOverlap;
}

/**
 * 为落点旁的输入条或评论卡片计算最小平移/翻转位置，避免遮挡目标元素与视口边界。
 */
export function computeInlineSurfacePosition(/** @type {any} */ {
  point,
  bounds,
  surfaceWidth = COMPOSER_WIDTH,
  surfaceHeight = COMPOSER_MIN_HEIGHT,
  targetRect = null,
  pinSize = PIN_SIZE,
  gap = 10,
  padding = 8,
}) {
  const safeBounds = {
    left: bounds?.left ?? 0,
    top: bounds?.top ?? 0,
    right: bounds?.right ?? 1280,
    bottom: bounds?.bottom ?? 720,
  };
  const availableWidth = Math.max(0, safeBounds.right - safeBounds.left - padding * 2);
  const availableHeight = Math.max(0, safeBounds.bottom - safeBounds.top - padding * 2);
  const width = Math.min(surfaceWidth, availableWidth);
  const minLeft = safeBounds.left + padding;
  const maxLeft = Math.max(minLeft, safeBounds.right - width - padding);
  const minTop = safeBounds.top + padding;
  const maxTop = Math.max(minTop, safeBounds.bottom - Math.min(surfaceHeight, availableHeight) - padding);

  const halfPin = pinSize / 2;
  const pinRect = {
    left: point.x - halfPin,
    top: point.y - halfPin,
    width: pinSize,
    height: pinSize,
  };

  const candidates = [
    {
      placement: 'right',
      left: point.x + halfPin + gap,
      top: point.y - Math.min(surfaceHeight, availableHeight) / 2,
    },
    {
      placement: 'left',
      left: point.x - halfPin - gap - width,
      top: point.y - Math.min(surfaceHeight, availableHeight) / 2,
    },
    {
      placement: 'bottom',
      left: point.x - width / 2,
      top: point.y + halfPin + gap,
    },
    {
      placement: 'top',
      left: point.x - width / 2,
      top: point.y - halfPin - gap - surfaceHeight,
    },
  ];

  /** @type {any} */
  let best = null;
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    const clampedLeft = clamp(candidate.left, minLeft, maxLeft);
    const clampedTop = clamp(candidate.top, minTop, maxTop);
    const box = { left: clampedLeft, top: clampedTop, width, height: surfaceHeight };
    const shift = Math.hypot(clampedLeft - candidate.left, clampedTop - candidate.top);
    const pinOverlap = rectOverlapArea(box, pinRect);
    const targetOverlap = targetRect ? rectOverlapArea(box, targetRect) : 0;
    // 优先保证不遮挡落点头像和目标元素，其次选平移距离和默认方向（right -> left -> bottom -> top）最小的候选。
    const score = pinOverlap * 1000 + targetOverlap * 100 + shift * 2 + index * 0.5;
    if (!best || score < best.score) {
      best = {
        left: clampedLeft,
        top: clampedTop,
        width,
        maxHeight: availableHeight,
        placement: candidate.placement,
        flipped: candidate.placement === 'left',
        shifted: shift > 0.5,
        score,
      };
    }
  }

  return {
    left: best.left,
    top: best.top,
    width: best.width,
    maxHeight: best.maxHeight,
    placement: best.placement,
    flipped: best.flipped,
    shifted: best.shifted,
  };
}

/**
 * 密集气泡避让与低缩放聚簇：
 * - 低缩放（zoom < clusterZoomThreshold）时将邻近非激活标记聚簇，保持可读性；
 * - 常规缩放下对距离过近的头像标记计算确定性径向避让偏移，避免完全重叠遮盖。
 */
/** @returns {any} */
export function resolveDensePinLayouts(/** @type {any} */ pins, /** @type {any} */ {
  pinSize = PIN_SIZE,
  minSpacing = 32,
  zoom = 1,
  activeId = null,
  clusterZoomThreshold = 1,
} = {}) {
  if (!Array.isArray(pins) || !pins.length) return [];

  if (zoom < clusterZoomThreshold) {
    const groups = [];
    const remaining = [...pins];
    while (remaining.length) {
      const group = [remaining.shift()];
      const first = group[0];
      if (first.id !== activeId) {
        for (const member of group) {
          for (let i = remaining.length - 1; i >= 0; i -= 1) {
            const candidate = remaining[i];
            if (candidate.id !== activeId && candidate.scene === member.scene
              && Math.hypot(candidate.x - member.x, candidate.y - member.y) < pinSize) {
              group.push(remaining.splice(i, 1)[0]);
            }
          }
        }
      }
      const x = group.reduce((sum, item) => sum + item.x, 0) / group.length;
      const y = group.reduce((sum, item) => sum + item.y, 0) / group.length;
      groups.push({
        type: group.length > 1 ? 'cluster' : 'pin',
        key: group.map(item => item.id).sort().join(','),
        items: group,
        lead: group[0],
        x,
        y,
        displayX: x,
        displayY: y,
        avoided: false,
      });
    }
    // 激活项保留精确落点；同点其余评论组成的簇也要避开它。
    if (activeId && groups.some(group => group.lead.id === activeId)) {
      const positions = resolveDensePinLayouts(groups.map(group => ({
        id: group.key, x: group.x, y: group.y,
      })), { minSpacing, pinSize, activeId, zoom: 1 });
      const byKey = new Map(groups.map(group => [group.key, group]));
      return positions.map((/** @type {any} */ { key, displayX, displayY, avoided }) => ({
        ...byKey.get(key), displayX, displayY, avoided,
      }));
    }
    return groups;
  }

  const placed = /** @type {any[]} */ ([]);
  const sorted = [...pins].sort((a, b) => {
    if (a.id === activeId) return -1;
    if (b.id === activeId) return 1;
    return (a.y - b.y) || (a.x - b.x) || String(a.id).localeCompare(String(b.id));
  });

  for (const pin of sorted) {
    let displayX = pin.x;
    let displayY = pin.y;
    let avoided = false;

    if (pin.id !== activeId) {
      const collides = (/** @type {any} */ cx, /** @type {any} */ cy) => placed.some(other => Math.hypot(other.displayX - cx, other.displayY - cy) < minSpacing);
      if (collides(displayX, displayY)) {
        const goldenAngle = 2.399963229728653;
        for (let step = 1; step <= 12 * placed.length + 24; step += 1) {
          const radius = minSpacing * Math.sqrt(step * 0.5 + 0.75);
          const angle = step * goldenAngle;
          const nextX = pin.x + Math.cos(angle) * radius;
          const nextY = pin.y + Math.sin(angle) * radius;
          if (!collides(nextX, nextY)) {
            displayX = nextX;
            displayY = nextY;
            avoided = true;
            break;
          }
        }
      }
    }

    placed.push({
      type: 'pin',
      key: pin.id,
      items: [pin],
      lead: pin,
      x: pin.x,
      y: pin.y,
      displayX,
      displayY,
      avoided,
    });
  }

  return placed;
}

// 只覆盖头像与卡片之间的缝隙，和两端重叠 1px，避免斜向移动穿透画板。
export function hoverBridge(/** @type {any} */ point, /** @type {any} */ pos, /** @type {any} */ height) {
  const edge = PIN_SIZE / 2;
  const x = point.x - pos.left, y = point.y - pos.top;
  if (pos.placement === 'right' || pos.placement === 'left') {
    const right = pos.placement === 'right';
    const start = right ? x + 1 : pos.width - 1;
    const end = right ? 1 : x - 1;
    const top = Math.min(0, y - edge);
    const span = end - start;
    const bottom = Math.max(height, y + edge) - top;
    const center = y - top;
    const near = right ? 0 : span;
    const far = right ? span : 0;
    const bend = near + (right ? 24 : -24);
    return {
      left: start, width: span, top, height: bottom,
      clipPath: `path('M${near} 0 H${far} V${bottom} H${near} V${center + 13} Q${bend} ${center} ${near} ${center - 13} Z')`,
    };
  }
  const bottom = pos.placement === 'bottom';
  const start = bottom ? y + edge - 3 : height - 1;
  const end = bottom ? 1 : y - edge + 3;
  return { top: start, height: end - start, left: Math.min(0, x - edge), right: Math.min(0, pos.width - x - edge) };
}

export function waitForFrame(/** @type {any} */ bridges, /** @type {any} */ scene, /** @type {any} */ route = undefined, /** @type {any} */ previousKey = undefined) {
  const normalizedTarget = route ? normalizeAnchorRouteKey(route) : '';
  function ready() {
    const frame = bridges.get(scene);
    if (!frame?.ready) return null;
    if (previousKey && previousKey === frame.documentKey) return null;
    if (normalizedTarget) {
      const liveRoute = frame.state?.route ? normalizeAnchorRouteKey(frame.state.route) : '';
      if (liveRoute !== normalizedTarget) return null;
    }
    return frame;
  }
  const frame = ready();
  if (frame) return Promise.resolve(frame);
  return new Promise(resolve => {
    function finish(/** @type {any} */ resolvedFrame) {
      clearTimeout(timer);
      unsubscribe();
      resolve(resolvedFrame);
    }
    const unsubscribe = bridges.subscribe(() => {
      const next = ready();
      if (next) finish(next);
    });
    const timer = setTimeout(() => finish(null), 2000);
  });
}

export function filterVisibleReviewItems(/** @type {any} */ stored = [], /** @type {any} */ changeItemsByAnnotationId = null) {
  return (stored ?? []).filter((/** @type {any} */ item) => {
    const sheetItem = changeItemsByAnnotationId?.get(item.id);
    if (sheetItem) {
      if (sheetItem.status === 'verified' || sheetItem.removedFromSource) return false;
      if (sheetItem.legacyResolved) return false;
      return true;
    }
    return item.status !== 'resolved' && item['x-verified'] !== true && item.verificationStatus !== 'verified';
  });
}

export function parkDraftEntry(/** @type {any} */ prevParked = [], /** @type {any} */ draftEntry, /** @type {any} */ resolvedText, /** @type {any} */ { savedId = null, stored = [] } = {}) {
  if (!draftEntry?.id || draftEntry.type !== 'add' || !String(resolvedText ?? '').trim()) return prevParked;
  if (draftEntry.id === savedId || stored.some((/** @type {any} */ item) => item.id === draftEntry.id)) return prevParked;
  const { hoverPreview: _hp, ...rest } = draftEntry;
  const nextEntry = { ...rest, targetKind: draftEntry.targetKind === 'free-canvas' ? 'free-canvas' : 'board-element', text: resolvedText };
  return prevParked.some((/** @type {any} */ item) => item.id === nextEntry.id)
    ? prevParked.map((/** @type {any} */ item) => (item.id === nextEntry.id ? nextEntry : item))
    : [...prevParked, nextEntry];
}

export function createFreeCanvasDraft(/** @type {any} */ { worldPoint = null, clientPoint = null, sceneId = null, fallbackSceneId = null, text = '' } = {}) {
  const roundPt = (/** @type {any} */ pt) => (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y) ? { x: Math.round(pt.x), y: Math.round(pt.y) } : null);
  return {
    type: 'add',
    targetKind: 'free-canvas',
    id: `free-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    sceneId: sceneId ?? fallbackSceneId ?? null,
    worldPoint: roundPt(worldPoint),
    clientPoint: roundPt(clientPoint),
    text: String(text ?? ''),
    hoverPreview: false,
  };
}
