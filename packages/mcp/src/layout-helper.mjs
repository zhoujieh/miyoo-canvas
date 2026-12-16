import { devicePresets } from '../../canvas/src/board/devices.mjs';
import { findFlowPlacement } from '../../canvas/src/flow/flow-layout.mjs';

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
  const inheritedOrientation = !board?.device &&
    (canvas?.defaults?.orientation === 'landscape' || canvas?.defaults?.orientation === 'portrait')
    ? canvas.defaults.orientation
    : defaultOrientation;
  const requestedOrientation = board?.context?.orientation === 'landscape' || board?.context?.orientation === 'portrait'
    ? board.context.orientation
    : inheritedOrientation;
  const orientation = orientationLocked ? defaultOrientation : requestedOrientation;
  const rotated = orientation !== defaultOrientation;
  return {
    w: rotated ? resolved.h : resolved.w,
    h: rotated ? resolved.w : resolved.h,
  };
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

  return findFlowPlacement({
    boardId,
    w,
    h,
    siblings,
    links: canvas?.links,
    colGap: COL_GAP,
    rowGap: ROW_GAP,
    headingHeight: HEADING_HEIGHT,
    maxRowWidth: MAX_ROW_WIDTH,
  });
}
