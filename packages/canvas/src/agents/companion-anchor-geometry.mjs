// @ts-check
import { deriveBoardPointFromAnchor } from '@miyoo/schema/element-anchor';
import { PIN_DROP_CENTER_OFFSET, canvasAnchorStore, projectBoardRectToScreen } from '../canvas/canvas-anchor-store.mjs';
import { canvasCameraStore, worldRectToScreen, worldToScreen } from '../canvas/canvas-camera-store.mjs';
import { COMPANION_ANCHOR_KINDS } from './companion-entry-model.mjs';

export const LEFT_NAV_PANEL_SELECTOR = ':is(.workspace-left-shell, .desktop-panel--left, #desktop-scenes)';
export const LEFT_NAV_PANEL_VISIBLE_SELECTOR = ':is(.workspace-left-shell, .desktop-panel--left, #desktop-scenes):not([inert]):not([hidden])';
export const INSPECTOR_PANEL_SELECTOR = ':is(.workspace-right-pane, #canvas-inspector)';

export const COMPANION_CHROME_SELECTORS = Object.freeze({
  inspector: ':is(.workspace-right-pane, #canvas-inspector):not([inert]):not([hidden])',
  toolbar: '.canvas-controls',
  leftPanel: LEFT_NAV_PANEL_VISIBLE_SELECTOR,
  bottomBar: '.workspace-statusbar',
});

/** @param {any} value */
function escapeAttr(value) {
  const str = String(value ?? '');
  return typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(str) : str.replace(/"/g, '\\"');
}

/** @param {any} rect */
export function toPlainRect(rect) {
  if (!rect || typeof rect !== 'object') return null;
  const left = Number(rect.left ?? rect.x);
  const top = Number(rect.top ?? rect.y);
  const width = Number(rect.width ?? rect.w ?? (Number(rect.right) - left));
  const height = Number(rect.height ?? rect.h ?? (Number(rect.bottom) - top));
  if (![left, top, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  return { left, top, right: left + width, bottom: top + height, width, height };
}

/** @param {any} rects */
function unionRects(rects) {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const raw of rects) {
    const r = toPlainRect(raw);
    if (!r) continue;
    left = Math.min(left, r.left);
    top = Math.min(top, r.top);
    right = Math.max(right, r.right);
    bottom = Math.max(bottom, r.bottom);
  }
  if (!Number.isFinite(left)) return null;
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

/**
 * 将画布世界坐标 `(worldX, worldY)` 通过相机 Store 或 `.canvas-plane` CSS 变量投影到屏幕坐标。
 */
export function projectWorldPointToScreen(
  /** @type {any} */ worldPoint,
  plane = typeof document !== 'undefined' ? document.querySelector('.canvas-plane') : null,
  /** @type {any} */ { camera = null, planeRect = null } = {},
) {
  if (!worldPoint || !Number.isFinite(worldPoint.x) || !Number.isFinite(worldPoint.y)) return null;
  const rect = planeRect ?? plane?.getBoundingClientRect?.() ?? null;
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) return null;
  if (camera) {
    const pt = worldToScreen(worldPoint, camera, rect);
    return pt ? { x: Math.round(pt.x), y: Math.round(pt.y) } : null;
  }
  if (!plane) return null;
  const camX = parseFloat(/** @type {HTMLElement} */ (plane).style?.getPropertyValue?.('--miyoo-camera-x')) || 0;
  const camY = parseFloat(/** @type {HTMLElement} */ (plane).style?.getPropertyValue?.('--miyoo-camera-y')) || 0;
  const zoom = parseFloat(/** @type {HTMLElement} */ (plane).style?.getPropertyValue?.('--miyoo-camera-zoom')) || 1;
  return {
    x: Math.round(rect.left + camX + worldPoint.x * zoom),
    y: Math.round(rect.top + camY + worldPoint.y * zoom),
  };
}

/** @param {any} draft @param {any} bridges @param {any} [opts] */
function measureCommentDraftPoint(draft, bridges, { anchorStore = null, camera = null, planeRect = null } = {}) {
  const boardId = draft?.anchor?.scene;
  if (!boardId) return null;
  const anchored = bridges?.get?.(boardId)?.anchorPoints?.[draft.id];
  const hasLiveAnchor = Boolean(anchored && Number.isFinite(anchored.x) && Number.isFinite(anchored.y) && anchored.width > 0 && anchored.height > 0);
  const pt = draft.anchor.point ?? { x: 0.5, y: 0.5 };
  const nx = hasLiveAnchor ? (anchored.x / anchored.width) : Math.max(0, Math.min(1, pt.x));
  const ny = hasLiveAnchor ? (anchored.y / anchored.height) : Math.max(0, Math.min(1, pt.y));

  // 优先走 canvasAnchorStore 纯代数世界投影（零 DOM 查询）
  const contentWorld = anchorStore?.getBoardContentRect?.(boardId, bridges) ?? null;
  if (contentWorld && camera && planeRect) {
    const projected = worldToScreen(
      { x: contentWorld.x + nx * contentWorld.w, y: contentWorld.y + ny * contentWorld.h },
      camera,
      planeRect,
    );
    if (projected) {
      return {
        x: Math.round(projected.x + PIN_DROP_CENTER_OFFSET.ox),
        y: Math.round(projected.y + PIN_DROP_CENTER_OFFSET.oy),
      };
    }
  }

  if (typeof document === 'undefined') return null;
  const esc = escapeAttr(boardId);
  const content = document.querySelector(`[data-board="${esc}"] .device-stack-layer[data-stack-top="true"] .device-layer-body`)
    ?? document.querySelector(`[data-board="${esc}"] .device-content`);
  const rect = content?.getBoundingClientRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  return {
    x: Math.round(rect.left + nx * rect.width + PIN_DROP_CENTER_OFFSET.ox),
    y: Math.round(rect.top + ny * rect.height + PIN_DROP_CENTER_OFFSET.oy),
  };
}

/**
 * 采集左侧场景菜单中当前场景行的可见 DOM 矩形（优先按 data-scene-order-id 命中，回退 aria-current="true"），
 * 优先查询真实左栏壳 `.workspace-left-shell`（兼容 `.desktop-panel--left` 与旧 `#desktop-scenes` 单测桩）。
 */
export function measureSceneNavItemRect(/** @type {any} */ sceneId, doc = typeof document !== 'undefined' ? document : null) {
  if (!doc) return null;
  const panel = /** @type {any} */ (
    doc.querySelector?.(LEFT_NAV_PANEL_VISIBLE_SELECTOR)
    ?? doc.querySelector?.('#desktop-scenes:not([inert]):not([hidden])')
    ?? doc.querySelector?.('.desktop-panel--left:not([inert]):not([hidden])')
    ?? null
  );
  if (
    !panel
    || panel.inert
    || panel.hidden
    || panel.hasAttribute?.('inert')
    || panel.hasAttribute?.('hidden')
    || panel.getAttribute?.('data-collapsed') === 'true'
  ) {
    return null;
  }
  const panelRect = panel.getBoundingClientRect?.();
  if (!panelRect || !(panelRect.width > 0) || !(panelRect.height > 0)) return null;
  const pLeft = Number(panelRect.left) || 0;
  const pTop = Number(panelRect.top) || 0;
  const pRight = Number.isFinite(panelRect.right) ? panelRect.right : (pLeft + panelRect.width);
  const pBottom = Number.isFinite(panelRect.bottom) ? panelRect.bottom : (pTop + panelRect.height);
  if (pRight <= 0) return null;

  const esc = sceneId ? escapeAttr(sceneId) : '';
  const scenesContainer = typeof panel.querySelector === 'function' ? panel.querySelector('.workspace-left-scenes') : null;
  const queryTarget = typeof scenesContainer?.querySelector === 'function'
    ? scenesContainer
    : (typeof panel.querySelector === 'function' ? panel : doc);
  const itemNode = (esc
    ? (queryTarget.querySelector?.(`[data-scene-order-id="${esc}"]`)
      ?? (queryTarget !== panel && typeof panel.querySelector === 'function' ? panel.querySelector(`[data-scene-order-id="${esc}"]`) : null)
      ?? (queryTarget !== doc ? doc.querySelector?.(`${LEFT_NAV_PANEL_SELECTOR} [data-scene-order-id="${esc}"]`) : null)
      ?? (queryTarget !== doc ? doc.querySelector?.(`#desktop-scenes [data-scene-order-id="${esc}"]`) : null))
    : null)
    ?? queryTarget.querySelector?.('.scene-nav-item[aria-current="true"]')
    ?? (queryTarget !== panel && typeof panel.querySelector === 'function' ? panel.querySelector('.scene-nav-item[aria-current="true"]') : null)
    ?? (queryTarget !== doc ? doc.querySelector?.(`${LEFT_NAV_PANEL_SELECTOR} .scene-nav-item[aria-current="true"]`) : null)
    ?? (queryTarget !== doc ? doc.querySelector?.('#desktop-scenes .scene-nav-item[aria-current="true"]') : null);
  const rect = itemNode?.getBoundingClientRect?.();
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) return null;

  const left = Number(rect.left) || 0;
  const top = Number(rect.top) || 0;
  const right = Number.isFinite(rect.right) ? rect.right : (left + rect.width);
  const bottom = Number.isFinite(rect.bottom) ? rect.bottom : (top + rect.height);
  if (Math.min(bottom, pBottom) <= Math.max(top, pTop) || Math.min(right, pRight) <= Math.max(left, pLeft)) {
    return null;
  }
  return {
    left: Math.round(left),
    top: Math.round(top),
    right: Math.round(right),
    bottom: Math.round(bottom),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

/**
 * 生成锚点几何签名，避免坐标未变化时重复派发 SET_ANCHOR。
 */
export function companionAnchorSignature(/** @type {any} */ anchor) {
  if (!anchor || typeof anchor !== 'object') return '';
  const fmtRect = (/** @type {any} */ r) => (r ? `${Math.round(r.left ?? 0)},${Math.round(r.top ?? 0)},${Math.round(r.width ?? 0)},${Math.round(r.height ?? 0)}` : '');
  const fmtPt = (/** @type {any} */ p) => (p ? `${Math.round(p.x ?? 0)},${Math.round(p.y ?? 0)}` : '');
  return [
    anchor.kind ?? '',
    anchor.sceneId ?? '',
    anchor.boardId ?? '',
    Array.isArray(anchor.boardIds) ? anchor.boardIds.join(',') : '',
    anchor.sectionId ?? '',
    anchor.selector ?? '',
    anchor.draftId ?? '',
    anchor.elementOutOfView ? '1' : '0',
    anchor.preferSceneNavDock ? '1' : '0',
    fmtRect(anchor.rect),
    fmtRect(anchor.boardRect),
    fmtRect(anchor.sceneNavItemRect),
    fmtPt(anchor.point),
  ].join('|');
}

/**
 * 判断本次锚点测量是否需要同步进随行 AI 状态机（含首次打开自动展开判定）。
 */
export function shouldSyncCompanionAnchor(/** @type {any} */ {
  anchor = null,
  hasCurrentAnchor = false,
  nextSig = '',
  lastSig = '',
  currentSceneId = null,
  recentlyCreatedSceneId = null,
  lastAutoExpandedKey = '',
}) {
  if (nextSig === lastSig && !(hasCurrentAnchor && !anchor)) {
    return { shouldDispatch: false, autoExpandComposer: false, nextAutoExpandedKey: lastAutoExpandedKey };
  }
  let expandKey = '';
  if (anchor?.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT && anchor.draftId) {
    expandKey = `comment:${anchor.draftId}`;
  } else if (
    (anchor?.kind === COMPANION_ANCHOR_KINDS.EMPTY_SCENE || anchor?.kind === COMPANION_ANCHOR_KINDS.SCENE_CREATED)
    && recentlyCreatedSceneId
    && recentlyCreatedSceneId === currentSceneId
  ) {
    expandKey = `scene:${currentSceneId}`;
  }
  const autoExpandComposer = Boolean(expandKey && expandKey !== lastAutoExpandedKey);
  return {
    shouldDispatch: true,
    autoExpandComposer,
    nextAutoExpandedKey: expandKey,
  };
}

/** @param {any} rect @param {any} viewport */
function normalizeElementPoint(rect, viewport) {
  if (!rect || !viewport || !(viewport.w > 0) || !(viewport.h > 0)) return null;
  if (![rect.x, rect.y, rect.w, rect.h].every(Number.isFinite)) return null;
  return {
    x: Math.max(0, Math.min(1, (rect.x + rect.w / 2) / viewport.w)),
    y: Math.max(0, Math.min(1, (rect.y + rect.h / 2) / viewport.h)),
  };
}

/**
 * 判断给定屏幕坐标是否位于任意统一头像钉中心 `radius` 像素范围内。
 */
export function isPointNearUnifiedPin(/** @type {any} */ point, /** @type {any} */ pinPoints = [], radius = 48) {
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
  if (!Array.isArray(pinPoints) || !pinPoints.length) return false;
  for (const pin of pinPoints) {
    if (!pin) continue;
    const cx = Number.isFinite(pin.x) ? pin.x : (Number.isFinite(pin.left) && Number.isFinite(pin.width) ? pin.left + pin.width / 2 : NaN);
    const cy = Number.isFinite(pin.y) ? pin.y : (Number.isFinite(pin.top) && Number.isFinite(pin.height) ? pin.top + pin.height / 2 : NaN);
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) continue;
    if (Math.hypot(point.x - cx, point.y - cy) <= radius) return true;
  }
  return false;
}

/** @param {any} ctx */
function measureElementAnchor(ctx) {
  const { styles, currentSceneId, hasActiveElementPin, hasActiveElementBoardPin, bridges, anchorStore, camera, resolvedPlaneRect } = ctx;
  if (!styles?.element || !styles.selectedPage?.sceneId) return null;
  if (hasActiveElementPin) return null;
  const boardId = styles.selectedPage.sceneId;
  const viewport = bridges?.get?.(boardId)?.state?.viewport;
  let boardRect = (anchorStore && camera && resolvedPlaneRect)
    ? toPlainRect(anchorStore.projectBoardToScreen(boardId, camera, resolvedPlaneRect))
    : null;
  let elementRect = null;
  if (boardRect && styles.anchorRect && viewport?.w > 0 && viewport?.h > 0) {
    const worldBox = anchorStore.resolveElementWorldBox({ boardId, elementRect: styles.anchorRect, viewport, bridges });
    elementRect = worldBox ? toPlainRect(worldRectToScreen(worldBox, camera, resolvedPlaneRect)) : null;
  }
  if (!boardRect && typeof document !== 'undefined') {
    const esc = escapeAttr(boardId);
    const boardNode = document.querySelector(`[data-board="${esc}"] .board-surface`)
      ?? document.querySelector(`[data-board="${esc}"] .device-content`);
    boardRect = toPlainRect(boardNode?.getBoundingClientRect?.());
    const contentNode = document.querySelector(`[data-board="${esc}"] .device-content`);
    const contentRect = toPlainRect(contentNode?.getBoundingClientRect?.()) ?? boardRect;
    if (contentRect && styles.anchorRect && viewport?.w > 0 && viewport?.h > 0) {
      const sx = contentRect.width / viewport.w;
      const sy = contentRect.height / viewport.h;
      elementRect = toPlainRect({
        left: contentRect.left + styles.anchorRect.x * sx,
        top: contentRect.top + styles.anchorRect.y * sy,
        width: styles.anchorRect.w * sx,
        height: styles.anchorRect.h * sy,
      });
    }
  }
  if (!elementRect && hasActiveElementBoardPin) return null;
  const elementAnchor = styles.element.anchor ?? null;
  const anchorId = styles.element.anchorId ?? elementAnchor?.anchorId ?? null;
  const normalizedPoint = deriveBoardPointFromAnchor(elementAnchor)
    ?? normalizeElementPoint(styles.anchorRect ?? styles.element.rect, viewport ?? styles.selectedPage.device)
    ?? elementAnchor?.element?.point;
  return {
    kind: COMPANION_ANCHOR_KINDS.ELEMENT,
    sceneId: currentSceneId,
    boardId,
    route: styles.selectedPage.route ?? '/',
    serviceId: styles.selectedPage.serviceId ?? null,
    selector: styles.element.selector,
    elementText: styles.element.text ?? null,
    tag: styles.element.tag ?? null,
    anchor: elementAnchor,
    anchorId,
    point: normalizedPoint,
    rect: elementRect,
    boardRect,
    elementOutOfView: !elementRect,
  };
}

/** @param {any} ctx */
function measureSelectionAnchor(ctx) {
  const { selectedSection, hasActiveSectionPin, selectedBoardIds, hasActiveBoardPin, currentSceneId, anchorStore, camera, resolvedPlaneRect } = ctx;
  if (selectedSection) {
    if (hasActiveSectionPin) return null;
    let rect = (anchorStore && camera && resolvedPlaneRect)
      ? toPlainRect(anchorStore.projectSectionToScreen(selectedSection, camera, resolvedPlaneRect))
      : null;
    if (!rect && typeof document !== 'undefined') {
      const esc = escapeAttr(selectedSection);
      const sectionEl = document.querySelector(`[data-section="${esc}"]`);
      const surfaceEl = sectionEl?.querySelector?.('[data-section-surface], .section-surface') ?? null;
      rect = toPlainRect(sectionEl?.getBoundingClientRect?.()) ?? toPlainRect(surfaceEl?.getBoundingClientRect?.());
    }
    if (rect) {
      return { kind: COMPANION_ANCHOR_KINDS.SECTION, sceneId: currentSceneId, sectionId: selectedSection, rect };
    }
  }
  if (selectedBoardIds.length > 0) {
    if (hasActiveBoardPin) return null;
    const rects = selectedBoardIds.map((/** @type {any} */ id) => {
      if (anchorStore && camera && resolvedPlaneRect) {
        const projected = anchorStore.projectBoardToScreen(id, camera, resolvedPlaneRect);
        if (projected) return projected;
      }
      if (typeof document === 'undefined') return null;
      return document.querySelector(`[data-board="${escapeAttr(id)}"] .board-surface`)?.getBoundingClientRect() ?? null;
    });
    const merged = unionRects(rects);
    if (merged) {
      return {
        kind: selectedBoardIds.length > 1 ? COMPANION_ANCHOR_KINDS.BOARDS : COMPANION_ANCHOR_KINDS.BOARD,
        sceneId: currentSceneId,
        boardId: selectedBoardIds[0],
        boardIds: selectedBoardIds,
        rect: merged,
      };
    }
  }
  return undefined;
}

/**
 * 统一解析随行 AI 入口的目标锚点（优先走 `canvasAnchorStore + canvasCameraStore` 纯代数投影，零全屏 DOM 扫描）。
 */
export function measureDomAnchor(/** @type {any} */ params) {
  const {
    currentSceneId,
    sceneBoards = [],
    selectedBoardIds = [],
    selectedSection = null,
    styles = null,
    review = null,
    freeCanvasDraft = null,
    hasActiveElementPin = false,
    hasActiveElementBoardPin = false,
    hasActiveSectionPin = false,
    hasActiveBoardPin = false,
    hasActiveScenePin = false,
    bridges = null,
    recentlyCreatedSceneId = null,
    sceneEntryVisible = false,
    suppressEmptySceneEntry = false,
    canCollaborateAgent = true,
    mode = 'preview',
    anchorStore = null,
    cameraStore = null,
    planeRect = null,
  } = params;
  const camera = cameraStore?.getSnapshot?.() ?? null;
  const resolvedPlaneRect = planeRect ?? (cameraStore?.getPlane?.()?.getBoundingClientRect?.() ?? null);

  if (canCollaborateAgent && freeCanvasDraft?.id) {
    const pt = (freeCanvasDraft.worldPoint && camera && resolvedPlaneRect)
      ? worldToScreen(freeCanvasDraft.worldPoint, camera, resolvedPlaneRect)
      : (projectWorldPointToScreen(freeCanvasDraft.worldPoint) ?? freeCanvasDraft.clientPoint ?? null);
    if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
      return {
        kind: COMPANION_ANCHOR_KINDS.COMMENT_DRAFT,
        freeCanvas: true,
        sceneId: freeCanvasDraft.sceneId ?? currentSceneId,
        boardId: null,
        draftId: freeCanvasDraft.id,
        worldPoint: freeCanvasDraft.worldPoint ?? null,
        point: { x: Math.round(pt.x + PIN_DROP_CENTER_OFFSET.ox), y: Math.round(pt.y + PIN_DROP_CENTER_OFFSET.oy) },
      };
    }
  }
  if (canCollaborateAgent && review?.draft?.type === 'add') {
    const pt = measureCommentDraftPoint(review.draft, bridges, { anchorStore, camera, planeRect: resolvedPlaneRect });
    if (pt) {
      return {
        kind: COMPANION_ANCHOR_KINDS.COMMENT_DRAFT,
        freeCanvas: false,
        sceneId: currentSceneId,
        boardId: review.draft.anchor?.scene ?? null,
        draftId: review.draft.id,
        point: pt,
      };
    }
  }
  if (mode === 'comment' || mode === 'zoom') return null;

  if (styles?.element && styles.selectedPage?.sceneId) {
    return measureElementAnchor({
      styles, currentSceneId, hasActiveElementPin, hasActiveElementBoardPin, bridges, anchorStore, camera, resolvedPlaneRect,
    });
  }
  const selectionAnchor = measureSelectionAnchor({
    selectedSection, hasActiveSectionPin, selectedBoardIds, hasActiveBoardPin, currentSceneId, anchorStore, camera, resolvedPlaneRect,
  });
  if (selectionAnchor !== undefined) return selectionAnchor;

  if (currentSceneId && !String(currentSceneId).startsWith(':') && (sceneBoards.length === 0 || sceneEntryVisible)) {
    if (hasActiveScenePin) return null;
    if (suppressEmptySceneEntry && sceneBoards.length === 0) return null;
    const sceneNavItemRect = measureSceneNavItemRect(currentSceneId);
    const hasBoards = sceneBoards.length > 0;
    return {
      kind: recentlyCreatedSceneId === currentSceneId
        ? COMPANION_ANCHOR_KINDS.SCENE_CREATED
        : COMPANION_ANCHOR_KINDS.EMPTY_SCENE,
      sceneId: currentSceneId,
      ...(hasBoards ? { preferSceneNavDock: true } : {}),
      ...(sceneNavItemRect ? { sceneNavItemRect } : {}),
    };
  }
  return null;
}

export function readCompanionViewportRect() {
  if (typeof window === 'undefined') return { left: 0, top: 0, width: 1280, height: 720 };
  return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
}

/** @param {string} selector @param {any} doc */
function readChromeElementRect(selector, doc) {
  if (!doc) return null;
  const node = doc.querySelector(selector);
  if (!node) return null;
  const rect = node.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 ? rect : null;
}

/**
 * 采集工作区四周固定工具栏与状态栏的避障矩形（底栏对应真实 DOM 类名 `.workspace-statusbar`）。
 */
export function readCompanionChromeRects(doc = typeof document !== 'undefined' ? document : null) {
  return {
    inspectorRect: readChromeElementRect(COMPANION_CHROME_SELECTORS.inspector, doc),
    toolbarRect: readChromeElementRect(COMPANION_CHROME_SELECTORS.toolbar, doc),
    leftPanelRect: readChromeElementRect(COMPANION_CHROME_SELECTORS.leftPanel, doc),
    bottomBarRect: readChromeElementRect(COMPANION_CHROME_SELECTORS.bottomBar, doc),
  };
}

/**
 * 采集当前场景画板、标题栏与操作栏禁区矩形：
 * - 优先使用 `canvasAnchorStore` + `camera` + `planeRect` 纯代数投影（零 Reflow）；
 * - 仅在未传入或未同步 `anchorStore` 时回退 DOM 查询。
 */
export function collectCompanionLiveObstacles(/** @type {any} */ anchor = null, /** @type {any} */ docOrOptions = typeof document !== 'undefined' ? document : null) {
  const isOptionsObj = Boolean(
    docOrOptions && typeof docOrOptions === 'object'
    && ('anchorStore' in docOrOptions || 'camera' in docOrOptions || 'planeRect' in docOrOptions || 'doc' in docOrOptions),
  );
  const anchorStore = isOptionsObj ? (docOrOptions.anchorStore ?? null) : null;
  const camera = isOptionsObj ? (docOrOptions.camera ?? null) : null;
  const planeRect = isOptionsObj ? (docOrOptions.planeRect ?? null) : null;
  const doc = isOptionsObj
    ? (docOrOptions.doc !== undefined ? docOrOptions.doc : (typeof document !== 'undefined' ? document : null))
    : docOrOptions;

  const activeBoardIds = new Set();
  if (anchor?.boardId) activeBoardIds.add(anchor.boardId);
  if (Array.isArray(anchor?.boardIds)) anchor.boardIds.forEach((/** @type {any} */ id) => { if (id) activeBoardIds.add(id); });

  const sceneBoards = anchorStore?.getSceneBoardRects?.() ?? [];
  if (anchorStore && camera && planeRect && sceneBoards.length > 0) {
    const list = [];
    for (const board of sceneBoards) {
      const r = toPlainRect(projectBoardRectToScreen(board, camera, planeRect));
      if (!r) continue;
      const isActive = activeBoardIds.has(board.id);
      list.push({ ...r, kind: isActive ? 'active-board' : 'neighbor-board', boardId: board.id });
      if (activeBoardIds.size === 0 || isActive) {
        list.push({ left: r.right + 6, top: r.top, right: r.right + 42, bottom: r.top + 76, width: 36, height: 76, kind: 'board-actions', boardId: board.id });
      }
    }
    for (const pt of anchorStore.projectVisiblePinPoints?.(camera, planeRect) ?? []) {
      if (Number.isFinite(pt?.x) && Number.isFinite(pt?.y)) {
        list.push({ left: pt.x - 24, top: pt.y - 24, right: pt.x + 24, bottom: pt.y + 24, width: 48, height: 48, kind: 'pin' });
      }
    }
    return list;
  }

  if (!doc) return [];
  const list = [];
  for (const el of doc.querySelectorAll?.('[data-testid="unified-avatar-pin"]') ?? []) {
    const r = toPlainRect(el.getBoundingClientRect?.());
    if (r) list.push({ left: r.left - 7, top: r.top - 7, right: r.right + 7, bottom: r.bottom + 7, width: r.width + 14, height: r.height + 14, kind: 'pin' });
  }
  for (const el of doc.querySelectorAll?.('[data-board] .board-surface') ?? []) {
    const r = toPlainRect(el.getBoundingClientRect?.());
    if (!r) continue;
    const boardId = el.closest?.('[data-board]')?.dataset?.board ?? null;
    const isActive = Boolean(boardId && activeBoardIds.has(boardId));
    list.push({ ...r, kind: isActive ? 'active-board' : 'neighbor-board', boardId });
  }
  for (const el of doc.querySelectorAll?.('.board-title-actions') ?? []) {
    const r = toPlainRect(el.getBoundingClientRect?.());
    if (!r) continue;
    const boardId = el.closest?.('[data-board]')?.dataset?.board ?? null;
    if (activeBoardIds.size > 0 && boardId && !activeBoardIds.has(boardId)) continue;
    list.push({ ...r, kind: 'board-actions', boardId });
  }
  return list;
}

/**
 * 组装单帧只读布局快照（复用缓存 `planeRect` / `chromeRects` + `canvasAnchorStore` 纯代数避障，相机移动期 0 Reflow）。
 */
export function measureCompanionLayoutSnapshot(
  /** @type {any} */ anchor = null,
  /** @type {any} */ {
    doc = typeof document !== 'undefined' ? document : null,
    plane = null,
    planeRect = null,
    chromeRects = null,
    viewportRect = null,
    anchorStore = canvasAnchorStore,
    cameraStore = canvasCameraStore,
  } = {},
) {
  const targetPlane = plane ?? cameraStore?.getPlane?.() ?? doc?.querySelector?.('.canvas-plane') ?? null;
  const resolvedPlaneRect = planeRect ?? toPlainRect(targetPlane?.getBoundingClientRect?.());
  const resolvedChrome = chromeRects ?? readCompanionChromeRects(doc);
  const resolvedViewport = viewportRect ?? readCompanionViewportRect();
  const camera = cameraStore?.getSnapshot?.() ?? null;
  return {
    viewportRect: resolvedViewport,
    planeRect: resolvedPlaneRect,
    chromeRects: resolvedChrome,
    liveObstacles: collectCompanionLiveObstacles(anchor, {
      anchorStore,
      camera,
      planeRect: resolvedPlaneRect,
      doc,
    }),
    cameraMoving: Boolean(camera?.moving || targetPlane?.hasAttribute?.('data-camera-moving')),
  };
}

/** @param {any} snapshot */
export function companionLayoutSnapshotSignature(snapshot) {
  if (!snapshot) return '';
  const fmt = (/** @type {any} */ r) => (r ? `${Math.round(r.left ?? 0)},${Math.round(r.top ?? 0)},${Math.round(r.width ?? 0)},${Math.round(r.height ?? 0)}` : '');
  const chrome = snapshot.chromeRects ?? {};
  return JSON.stringify([
    fmt(snapshot.viewportRect),
    fmt(snapshot.planeRect),
    fmt(chrome.inspectorRect),
    fmt(chrome.toolbarRect),
    fmt(chrome.leftPanelRect),
    fmt(chrome.bottomBarRect),
    snapshot.cameraMoving ? 1 : 0,
    (snapshot.liveObstacles ?? []).map((/** @type {any} */ o) => `${o.kind}:${o.boardId ?? ''}:${fmt(o)}`),
  ]);
}
