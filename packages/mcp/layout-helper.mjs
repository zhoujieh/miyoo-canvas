import { devicePresets } from '../canvas/src/board/devices.mjs';

export const COL_GAP = 160;
export const ROW_GAP = 120;
export const HEADING_HEIGHT = 44;
export const MAX_ROW_WIDTH = 2400;

export const DEVICE_PRESETS = devicePresets;

export function resolveBoardSize(board, canvas, profile) {
  const resolve = value => {
    if (value && typeof value === 'object' && Number.isFinite(value.w) && Number.isFinite(value.h)) {
      return { w: value.w, h: value.h };
    }
    if (typeof value === 'string') {
      if (Object.hasOwn(DEVICE_PRESETS, value)) return DEVICE_PRESETS[value];
      if (profile?.devices && Object.hasOwn(profile.devices, value)) return profile.devices[value];
    }
    return null;
  };
  const resolved = resolve(board?.device) ?? resolve(canvas?.defaults?.device) ?? DEVICE_PRESETS.phone;
  const isPc = resolved.kind === 'pc' || resolved.category === 'pc';
  const orientationLocked = Boolean(isPc || resolved.orientationLocked);
  const defaultOrientation = resolved.defaultOrientation === 'landscape' ? 'landscape' : 'portrait';
  const requestedOrientation = board?.context?.orientation === 'landscape' || board?.context?.orientation === 'portrait'
    ? board.context.orientation
    : defaultOrientation;
  const orientation = orientationLocked ? defaultOrientation : requestedOrientation;
  const rotated = orientation !== defaultOrientation;
  return {
    w: rotated ? resolved.h : resolved.w,
    h: rotated ? resolved.w : resolved.h,
  };
}

function boxesOverlap(a, b) {
  return a.x < b.x + b.w &&
    a.x + a.w > b.x &&
    a.y < b.y + b.h + HEADING_HEIGHT &&
    a.y + a.h + HEADING_HEIGHT > b.y;
}

export function computeAutoPosition({ boardId, parent, w, h, canvas, layout, profile }) {
  const nodes = layout?.nodes ?? {};
  const scenes = canvas?.scenes ?? [];
  const sameParent = scene => (scene.parent ?? undefined) === (parent ?? undefined);

  const siblings = [];
  for (const scene of scenes) {
    if (scene.id === boardId || !sameParent(scene)) continue;
    const pos = Object.hasOwn(nodes, scene.id) ? nodes[scene.id] : null;
    if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) continue;
    const size = resolveBoardSize(scene, canvas, profile);
    siblings.push({ id: scene.id, x: pos.x, y: pos.y, w: pos.w ?? size.w, h: pos.h ?? size.h });
  }

  const overlaps = (x, y) => siblings.some(sibling => boxesOverlap({ x, y, w, h }, sibling));

  // 若新板被连线指向且源板已有位置，优先摆在源板右侧。
  const incomingLinks = (canvas?.links ?? []).filter(link => link.to === boardId);
  for (const link of incomingLinks) {
    const sourceScene = scenes.find(scene => scene.id === link.from);
    const sourcePos = sourceScene && Object.hasOwn(nodes, sourceScene.id) ? nodes[sourceScene.id] : null;
    if (!sourceScene || !sourcePos || !Number.isFinite(sourcePos.x) || !Number.isFinite(sourcePos.y)) continue;
    const sourceSize = resolveBoardSize(sourceScene, canvas, profile);
    const sourceW = sourcePos.w ?? sourceSize.w;
    const sourceH = sourcePos.h ?? sourceSize.h;
    const candidateX = sourcePos.x + sourceW + COL_GAP;
    let candidateY = sourcePos.y;
    for (let guard = 0; guard < 100; guard++) {
      if (!overlaps(candidateX, candidateY)) {
        return { x: candidateX, y: candidateY };
      }
      candidateY += Math.max(h, sourceH) + HEADING_HEIGHT + ROW_GAP;
    }
  }

  if (!siblings.length) {
    return { x: 0, y: 0 };
  }

  const maxRowY = Math.max(...siblings.map(item => item.y));
  const rowItems = siblings.filter(item => Math.abs(item.y - maxRowY) < HEADING_HEIGHT + ROW_GAP);
  const baseRowY = Math.min(...rowItems.map(item => item.y));
  const rightmost = rowItems.reduce((best, item) => (item.x + item.w > best.x + best.w ? item : best), rowItems[0]);

  const nextX = rightmost.x + rightmost.w + COL_GAP;
  if (nextX + w <= MAX_ROW_WIDTH && !overlaps(nextX, baseRowY)) {
    return { x: nextX, y: baseRowY };
  }

  const maxBottom = Math.max(...siblings.map(item => item.y + item.h));
  let wrapY = maxBottom + HEADING_HEIGHT + ROW_GAP;
  let wrapX = 0;
  for (let guard = 0; guard < 100; guard++) {
    if (!overlaps(wrapX, wrapY)) return { x: wrapX, y: wrapY };
    wrapX += w + COL_GAP;
    if (wrapX + w > MAX_ROW_WIDTH) {
      wrapX = 0;
      wrapY += h + HEADING_HEIGHT + ROW_GAP;
    }
  }
  return { x: wrapX, y: wrapY };
}
