import { COMPANION_ANCHOR_KINDS } from './companion-entry-model.mjs';
import { createEventDrivenPinScheduler } from '../review/unified-avatar-pins';

function escapeAttr(value) {
  const str = String(value ?? '');
  return typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(str) : str.replace(/"/g, '\\"');
}

function toPlainRect(rect) {
  if (!rect || typeof rect !== 'object') return null;
  const left = Number(rect.left ?? rect.x);
  const top = Number(rect.top ?? rect.y);
  const width = Number(rect.width ?? rect.w ?? (Number(rect.right) - left));
  const height = Number(rect.height ?? rect.h ?? (Number(rect.bottom) - top));
  if (![left, top, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  return { left, top, right: left + width, bottom: top + height, width, height };
}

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
 * 将画布世界坐标 `(worldX, worldY)` 通过 `.canvas-plane` 的实时相机 CSS 变量投影到屏幕坐标。
 */
export function projectWorldPointToScreen(worldPoint, plane = typeof document !== 'undefined' ? document.querySelector('.canvas-plane') : null) {
  if (!worldPoint || !plane || !Number.isFinite(worldPoint.x) || !Number.isFinite(worldPoint.y)) return null;
  const rect = plane.getBoundingClientRect?.();
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  const camX = parseFloat(plane.style?.getPropertyValue?.('--miyoo-camera-x')) || 0;
  const camY = parseFloat(plane.style?.getPropertyValue?.('--miyoo-camera-y')) || 0;
  const zoom = parseFloat(plane.style?.getPropertyValue?.('--miyoo-camera-zoom')) || 1;
  return {
    x: Math.round(rect.left + camX + worldPoint.x * zoom),
    y: Math.round(rect.top + camY + worldPoint.y * zoom),
  };
}

function measureCommentDraftPoint(draft, bridges) {
  if (!draft?.anchor?.scene || typeof document === 'undefined') return null;
  const esc = CSS.escape(draft.anchor.scene);
  const content = document.querySelector(`[data-board="${esc}"] .device-stack-layer[data-stack-top="true"] .device-layer-body`)
    ?? document.querySelector(`[data-board="${esc}"] .device-content`);
  const rect = content?.getBoundingClientRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  const anchored = bridges?.get?.(draft.anchor.scene)?.anchorPoints?.[draft.id];
  if (anchored && Number.isFinite(anchored.x) && Number.isFinite(anchored.y) && anchored.width > 0 && anchored.height > 0) {
    return {
      x: Math.round(rect.left + (anchored.x / anchored.width) * rect.width),
      y: Math.round(rect.top + (anchored.y / anchored.height) * rect.height),
    };
  }
  const pt = draft.anchor.point ?? { x: 0.5, y: 0.5 };
  return {
    x: Math.round(rect.left + Math.max(0, Math.min(1, pt.x)) * rect.width),
    y: Math.round(rect.top + Math.max(0, Math.min(1, pt.y)) * rect.height),
  };
}

/**
 * 采集左侧场景菜单中当前场景行的可见 DOM 矩形（优先按 data-scene-order-id 命中，回退 aria-current="true"），
 * 并校验在 `#desktop-scenes` 可见范围内。
 */
export function measureSceneNavItemRect(sceneId, doc = typeof document !== 'undefined' ? document : null) {
  if (!doc) return null;
  const panel = doc.querySelector?.('#desktop-scenes:not([inert]):not([hidden])')
    ?? doc.querySelector?.('.desktop-panel--left:not([inert]):not([hidden])')
    ?? null;
  if (!panel || panel.inert || panel.hidden || panel.hasAttribute?.('inert') || panel.hasAttribute?.('hidden')) {
    return null;
  }
  const panelRect = panel.getBoundingClientRect?.();
  if (!panelRect || !(panelRect.width > 0) || !(panelRect.height > 0)) return null;
  const pLeft = Number(panelRect.left) || 0;
  const pTop = Number(panelRect.top) || 0;
  const pRight = Number.isFinite(panelRect.right) ? panelRect.right : (pLeft + panelRect.width);
  const pBottom = Number.isFinite(panelRect.bottom) ? panelRect.bottom : (pTop + panelRect.height);
  if (pRight <= 0) return null;

  const esc = sceneId
    ? (typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(String(sceneId)) : String(sceneId).replace(/"/g, '\\"'))
    : '';
  const queryTarget = typeof panel.querySelector === 'function' ? panel : doc;
  const itemNode = (esc
    ? (queryTarget.querySelector?.(`[data-scene-order-id="${esc}"]`)
      ?? (queryTarget !== doc ? doc.querySelector?.(`#desktop-scenes [data-scene-order-id="${esc}"]`) : null))
    : null)
    ?? queryTarget.querySelector?.('.scene-nav-item[aria-current="true"]')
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
export function companionAnchorSignature(anchor) {
  if (!anchor || typeof anchor !== 'object') return '';
  const fmtRect = r => (r ? `${Math.round(r.left ?? 0)},${Math.round(r.top ?? 0)},${Math.round(r.width ?? 0)},${Math.round(r.height ?? 0)}` : '');
  const fmtPt = p => (p ? `${Math.round(p.x ?? 0)},${Math.round(p.y ?? 0)}` : '');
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
    fmtRect(anchor.titleRect),
    fmtRect(anchor.sceneNavItemRect),
    fmtPt(anchor.point),
  ].join('|');
}

/**
 * 判断是否需要派发 SET_ANCHOR（仅在签名真正变化时派发，严禁因 autoExpand 恒为 true 反复派发导致 React #185）。
 */
export function shouldSyncCompanionAnchor({
  nextSig = '',
  lastSig = '',
  anchor = null,
  recentlyCreatedSceneId = null,
  currentSceneId = null,
  lastAutoExpandedKey = '',
}) {
  if (nextSig === lastSig) {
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

function normalizeElementPoint(rect, viewport) {
  if (!rect || !viewport || !(viewport.w > 0) || !(viewport.h > 0)) return null;
  if (![rect.x, rect.y, rect.w, rect.h].every(Number.isFinite)) return null;
  return {
    x: Math.max(0, Math.min(1, (rect.x + rect.w / 2) / viewport.w)),
    y: Math.max(0, Math.min(1, (rect.y + rect.h / 2) / viewport.h)),
  };
}

/**
 * 从当前 DOM 测量随行 AI 入口的目标锚点（统一规则：选择了内容就出现入口，空白/手势时隐藏，无右下角待机位）：
 * ① 按 C 评论打点（COMMENT_DRAFT）；
 * ② 按 V 选中页面内元素（ELEMENT：选中即在元素/鼠标附近出现；改完属性继续在元素原地落聚合头像气泡）；
 * ③ 选中分组（SECTION）；
 * ④ 选中单块/多块画板（BOARD / BOARDS）；
 * ⑤ 新建场景失焦或 0 画板空场景（SCENE_CREATED / EMPTY_SCENE）；
 * 其余情况（点击空白取消选中、按 C 等待落点）返回 null 优雅隐藏。
 */
/**
 * 判断给定屏幕坐标是否位于任意统一头像钉中心 `radius` 像素范围内（用于抑制头像钉附近冒出随行 AI 圆球）。
 */
export function isPointNearUnifiedPin(point, pinPoints = [], radius = 48) {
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

export function measureDomAnchor({
  currentSceneId,
  sceneBoards = [],
  selectedBoardIds = [],
  selectedSection = null,
  styles = null,
  review = null,
  freeCanvasDraft = null,
  hasActiveElementPin = false,
  suppressForPinHover = false,
  bridges = null,
  recentlyCreatedSceneId = null,
  sceneEntryVisible = false,
  canCollaborateAgent = true,
  mode = 'preview',
}) {
  if (typeof document === 'undefined') return null;

  // 1a) 本地协作模式下按 C 点击画布空白处/画板外任意位置：就在点击的画布坐标原地展开单行极简胶囊
  if (canCollaborateAgent && freeCanvasDraft?.id) {
    const plane = document.querySelector('.canvas-plane');
    const pt = projectWorldPointToScreen(freeCanvasDraft.worldPoint, plane) ?? freeCanvasDraft.clientPoint ?? null;
    if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
      return {
        kind: COMPANION_ANCHOR_KINDS.COMMENT_DRAFT,
        freeCanvas: true,
        sceneId: freeCanvasDraft.sceneId ?? currentSceneId,
        boardId: null,
        draftId: freeCanvasDraft.id,
        worldPoint: freeCanvasDraft.worldPoint ?? null,
        point: pt,
      };
    }
  }

  // 1b) 本地协作模式下按 C 在画板内打点：就在点击落点原地展开单行极简胶囊
  if (canCollaborateAgent && review?.draft?.type === 'add') {
    const pt = measureCommentDraftPoint(review.draft, bridges);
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

  // 2) Hover / 点击统一头像钉或指针仍停留在头像钉附近 48px 内时，随行入口严格保持抑制隐藏
  if (suppressForPinHover) {
    return null;
  }

  // 2b) 按 C 处于评论模式尚未落点或处于 Z 框选放大模式时隐藏
  if (mode === 'comment' || mode === 'zoom') {
    return null;
  }

  // 3) 按 V 选中页面内元素：若该元素已改属性并在原地落气泡，则随行圆球让位绝不重叠打架
  if (styles?.element && styles.selectedPage?.sceneId) {
    if (hasActiveElementPin) {
      return null;
    }
    const boardId = styles.selectedPage.sceneId;
    const esc = CSS.escape(boardId);
    const boardNode = document.querySelector(`[data-board="${esc}"] .board-surface`)
      ?? document.querySelector(`[data-board="${esc}"] .device-content`);
    const boardRect = toPlainRect(boardNode?.getBoundingClientRect?.());
    const contentNode = document.querySelector(`[data-board="${esc}"] .device-content`);
    const contentRect = toPlainRect(contentNode?.getBoundingClientRect?.()) ?? boardRect;
    const viewport = bridges?.get?.(boardId)?.state?.viewport;
    let elementRect = null;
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
    const elementAnchor = styles.element.anchor ?? null;
    const anchorId = styles.element.anchorId ?? elementAnchor?.anchorId ?? null;
    const normalizedPoint = elementAnchor?.element?.point
      ?? normalizeElementPoint(styles.anchorRect ?? styles.element.rect, viewport ?? styles.selectedPage.device);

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

  // 4) 选中分组 Section：采集整个分组容器 `[data-section="${esc}"]` 的完整外框，严禁只采顶部标题胶囊
  if (selectedSection) {
    const esc = escapeAttr(selectedSection);
    const sectionEl = document.querySelector(`[data-section="${esc}"]`);
    const surfaceEl = sectionEl?.querySelector?.('[data-section-surface], .section-surface') ?? null;
    const rect = toPlainRect(sectionEl?.getBoundingClientRect?.()) ?? toPlainRect(surfaceEl?.getBoundingClientRect?.());
    if (rect) {
      const titleRect = toPlainRect(
        sectionEl?.querySelector?.('.section-title-capsule')?.getBoundingClientRect?.()
        ?? document.querySelector(`[data-section="${esc}"] .section-title-capsule`)?.getBoundingClientRect?.(),
      );
      return {
        kind: COMPANION_ANCHOR_KINDS.SECTION,
        sceneId: currentSceneId,
        sectionId: selectedSection,
        rect,
        ...(titleRect ? { titleRect } : {}),
      };
    }
  }

  // 4) 选中单块或多块画板
  if (selectedBoardIds.length > 0) {
    const rects = selectedBoardIds.map(id => {
      const esc = escapeAttr(id);
      return document.querySelector(`[data-board="${esc}"] .board-surface`)?.getBoundingClientRect() ?? null;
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

  // 5) 0 画板空场景、刚新建场景失焦、或显式激活的场景级入口（即使场景已有画板也可在左侧菜单右缘唤出）
  if (currentSceneId && !String(currentSceneId).startsWith(':') && (sceneBoards.length === 0 || sceneEntryVisible)) {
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

  // 6) 无明确目标（点空白/纯浏览）→ 返回 null 优雅隐藏，绝不落右下角待机位
  return null;
}

/**
 * 监听画布相机变换（含初始 fitView 完成）、ResizeObserver、窗口缩放、画板移动结束与滚轮缩放，
 * 合并调度单帧 rAF 重测 anchor.rect（画面静止时 0 轮询），彻底消除首屏 fitView 坐标滞后。
 */
export function observeCompanionPlaneLayout({
  plane,
  win = typeof window !== 'undefined' ? window : null,
  bridges = null,
  getAnchor = null,
  onGestureChange,
  onRemeasure,
  MutationObserverCtor = typeof MutationObserver === 'function' ? MutationObserver : null,
  ResizeObserverCtor = typeof ResizeObserver === 'function' ? ResizeObserver : null,
  scheduleFrame,
  cancelFrame,
  wheelIdleMs = 180,
}) {
  if (!plane) return () => {};
  let wheelTimer = null;
  let lastBusy = false;
  let layoutDirty = false;
  let observedFlowViewport = null;

  const isPlaneBusy = () => Boolean(
    plane.hasAttribute?.('data-board-moving')
    || plane.hasAttribute?.('data-marquee')
    || plane.hasAttribute?.('data-space-pan')
    || plane.hasAttribute?.('data-camera-moving'),
  );

  const scheduler = createEventDrivenPinScheduler(
    () => {
      if (isPlaneBusy()) return;
      const bumpLayout = layoutDirty;
      layoutDirty = false;
      const snapshot = measureCompanionLayoutSnapshot(typeof getAnchor === 'function' ? getAnchor() : null);
      snapshot.cameraMoving = Boolean(plane.hasAttribute?.('data-camera-moving'));
      onRemeasure?.({ bumpLayout, snapshot });
    },
    scheduleFrame || cancelFrame ? { scheduleFrame, cancelFrame } : undefined,
  );

  const scheduleLayoutRemeasure = () => {
    layoutDirty = true;
    scheduler.schedule();
  };

  let mutObserver = null;
  const attachFlowViewport = () => {
    if (!mutObserver || typeof plane.querySelector !== 'function') return;
    const vp = plane.querySelector('.react-flow__viewport');
    if (vp && vp !== observedFlowViewport) {
      observedFlowViewport = vp;
      mutObserver.observe(vp, { attributes: true, attributeFilter: ['style'] });
    }
  };

  const leftPanelEl = typeof document !== 'undefined' ? document.querySelector?.('#desktop-scenes') : null;
  if (MutationObserverCtor) {
    mutObserver = new MutationObserverCtor(() => {
      attachFlowViewport();
      const busy = isPlaneBusy();
      if (busy !== lastBusy) {
        lastBusy = busy;
        onGestureChange?.(busy);
      }
      if (!busy) scheduleLayoutRemeasure();
    });
    mutObserver.observe(plane, {
      attributes: true,
      attributeFilter: ['style', 'data-board-moving', 'data-marquee', 'data-space-pan', 'data-camera-moving'],
    });
    if (leftPanelEl && leftPanelEl !== plane) {
      mutObserver.observe(leftPanelEl, {
        attributes: true,
        attributeFilter: ['inert', 'hidden', 'style'],
      });
    }
    attachFlowViewport();
  }

  let resizeObserver = null;
  if (ResizeObserverCtor) {
    resizeObserver = new ResizeObserverCtor(scheduleLayoutRemeasure);
    resizeObserver.observe(plane);
    if (leftPanelEl && leftPanelEl !== plane) {
      resizeObserver.observe(leftPanelEl);
    }
  }

  const onWheel = () => {
    if (!lastBusy) {
      lastBusy = true;
      onGestureChange?.(true);
    }
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(() => {
      lastBusy = false;
      onGestureChange?.(false);
      scheduleLayoutRemeasure();
    }, wheelIdleMs);
  };

  plane.addEventListener?.('wheel', onWheel, { passive: true });
  win?.addEventListener?.('resize', scheduleLayoutRemeasure, { passive: true });
  const unsubBridge = bridges?.subscribe?.(() => scheduler.schedule());

  return () => {
    scheduler.dispose();
    mutObserver?.disconnect?.();
    resizeObserver?.disconnect?.();
    plane.removeEventListener?.('wheel', onWheel);
    win?.removeEventListener?.('resize', scheduleLayoutRemeasure);
    unsubBridge?.();
    clearTimeout(wheelTimer);
  };
}

/**
 * 采集画布当前可见画板、操作按钮与标题栏禁区矩形，供随行定位求解器避障。
 */
export function collectCompanionLiveObstacles(anchor = null, doc = typeof document !== 'undefined' ? document : null) {
  if (!doc) return [];
  const activeBoardIds = new Set();
  if (anchor?.boardId) activeBoardIds.add(anchor.boardId);
  if (Array.isArray(anchor?.boardIds)) anchor.boardIds.forEach(id => { if (id) activeBoardIds.add(id); });
  const list = [];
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
  for (const el of doc.querySelectorAll?.('.board-heading') ?? []) {
    const r = toPlainRect(el.getBoundingClientRect?.());
    const row = toPlainRect(el.querySelector?.('.board-title-row')?.getBoundingClientRect?.());
    const merged = row ? unionRects([r, row]) : r;
    if (!merged) continue;
    const boardId = el.closest?.('[data-board]')?.dataset?.board ?? null;
    if (activeBoardIds.size > 0 && boardId && !activeBoardIds.has(boardId)) continue;
    list.push({ ...merged, kind: 'board-heading', boardId });
  }
  for (const el of doc.querySelectorAll?.('.section-title-capsule') ?? []) {
    const r = toPlainRect(el.getBoundingClientRect?.());
    if (r) list.push({ ...r, kind: 'section-actions' });
  }
  for (const el of doc.querySelectorAll?.('.section-title-actions') ?? []) {
    const r = toPlainRect(el.getBoundingClientRect?.());
    if (r) list.push({ ...r, kind: 'section-actions' });
  }
  return list;
}

export const COMPANION_CHROME_SELECTORS = Object.freeze({
  inspector: '#canvas-inspector:not([inert]):not([hidden])',
  toolbar: '.canvas-controls',
  leftPanel: '.desktop-panel--left:not([inert]):not([hidden])',
  bottomBar: '.workspace-statusbar',
});

export function readCompanionViewportRect() {
  if (typeof window === 'undefined') return { left: 0, top: 0, width: 1280, height: 720 };
  return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
}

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
 * 在单帧 `rAF` 调度器内一次性采集视口、四周工具栏与画布实时禁区，供 Render 期纯只读消费（零强制 Reflow）。
 */
export function measureCompanionLayoutSnapshot(anchor = null, doc = typeof document !== 'undefined' ? document : null) {
  const plane = doc?.querySelector?.('.canvas-plane') ?? null;
  return {
    viewportRect: readCompanionViewportRect(),
    chromeRects: readCompanionChromeRects(doc),
    liveObstacles: collectCompanionLiveObstacles(anchor, doc),
    cameraMoving: Boolean(plane?.hasAttribute?.('data-camera-moving')),
  };
}

export function companionLayoutSnapshotSignature(snapshot) {
  if (!snapshot) return '';
  const fmt = r => (r ? `${Math.round(r.left ?? 0)},${Math.round(r.top ?? 0)},${Math.round(r.width ?? 0)},${Math.round(r.height ?? 0)}` : '');
  const chrome = snapshot.chromeRects ?? {};
  return JSON.stringify([
    fmt(snapshot.viewportRect),
    fmt(chrome.inspectorRect),
    fmt(chrome.toolbarRect),
    fmt(chrome.leftPanelRect),
    fmt(chrome.bottomBarRect),
    snapshot.cameraMoving ? 1 : 0,
    (snapshot.liveObstacles ?? []).map(o => `${o.kind}:${o.boardId ?? ''}:${fmt(o)}`),
  ]);
}
