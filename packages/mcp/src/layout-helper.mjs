import { devicePresets } from '../../canvas/src/board/devices.mjs';
import { boardLocalPosition } from '../../canvas/src/canvas/canvas-guides.mjs';
import { findFlowPlacement } from '../../canvas/src/flow/flow-layout.mjs';
import { createSceneModel } from '../../canvas/src/workspace/scene-model.mjs';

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
  const normalizedParent = parent ?? undefined;
  const filteredCanvas = {
    ...(canvas ?? {}),
    scenes: (canvas?.scenes ?? []).filter(scene => scene.id !== boardId),
  };
  const model = createSceneModel(filteredCanvas, layout ?? {}, profile?.devices ?? {});
  const siblings = [];
  for (const board of model.boards.values()) {
    if ((board.parent ?? undefined) !== normalizedParent) continue;
    const local = boardLocalPosition(model, board, board);
    siblings.push({ id: board.id, x: local.x, y: local.y, w: board.w, h: board.h });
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
