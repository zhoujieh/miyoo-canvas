// @ts-check
import React, { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { BOARD_CORNER_PIN_OFFSET, canvasAnchorStore } from '../canvas/canvas-anchor-store.mjs';
import { canvasCameraStore, worldToScreen } from '../canvas/canvas-camera-store.mjs';
import { Tooltip } from '../ui/controls';
import { MiyooAvatar } from '../ui/miyoo-avatar';
import { MiyooStatusRing } from '../ui/miyoo-status-ring';
import { usePinLanding, useReducedMotion } from '../ui/motion';
import { measureSceneNavItemRect, projectWorldPointToScreen } from '../agents/companion-anchor-dom.mjs';
import { clearDeletedStylePreview } from '../inspector/draft-playback.mjs';
import { resolveAuthorIdentity } from './review-author.mjs';
import { ReviewAvatar } from './review-author-popover';
import { PIN_SIZE, resolveDensePinLayouts } from './review-geometry.mjs';
import { PIN_LIFECYCLES, PIN_PLACEMENTS, derivePinVisualState } from './unified-avatar-pin-model.mjs';
import { aggregateOffscreenBoardEntries, formatOffscreenPinHint } from './pin-interaction-matrix.mjs';
import '../ui/companion-entry.css';

const EMPTY = /** @type {readonly any[]} */ (Object.freeze([]));
const NOOP_SUBSCRIBE = () => () => {};
const PIN_AVOID_SPACING = PIN_SIZE + 2;
const ZOOM_SETTLE_EPSILON = 0.005;

function escapeAttr(/** @type {any} */ value) {
  const str = String(value ?? '');
  return typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(str)
    : str.replace(/"/g, '\\"');
}

function isSceneLevelPin(/** @type {any} */ pin) {
  return Boolean(
    pin?.targetType === 'scene'
    || pin?.items?.some?.((/** @type {any} */ item) => item?.targetType === 'scene'),
  );
}

/**
 * 撤除指定 `done` 态样式条目在画板内桥上的 `APPLY_STYLES` 临时草稿规则，确保 100% 呈现真代码编译效果。
 */
export function clearDoneStyleRulesOnBridges(/** @type {any} */ { bridges, boards, items = [] }) {
  if (!bridges || !Array.isArray(items) || !items.length) return 0;
  let cleared = 0;
  for (const item of items) {
    if (!item || item.kind !== 'style' || !item.sceneId || !item.selector || !item.prop) continue;
    clearDeletedStylePreview({ bridges, boards, item });
    cleared += 1;
  }
  return cleared;
}

/**
 * 原地撤销待发样式气泡：从修改单删除全部关联待发样式条目，并同步清除画板 iframe 内已应用的临时预览样式。
 */
export async function undoPendingStyleItems(/** @type {any} */ { itemIds = [], pinId = null, changeSheet = null, styles = null, bridges = null, boards = null, unifiedPins = [] } = {}) {
  await styles?.flush?.();
  const allItems = changeSheet?.getLatestItems?.() ?? changeSheet?.state?.items ?? [];
  const idSet = new Set(Array.isArray(itemIds) ? itemIds.filter(Boolean) : []);
  const pinItems = pinId ? (unifiedPins.find((/** @type {any} */ p) => p.id === pinId)?.items ?? []) : [];
  const matched = idSet.size
    ? allItems.filter((/** @type {any} */ item) => item?.kind === 'style' && idSet.has(item.id))
    : pinItems.filter((/** @type {any} */ item) => item?.kind === 'style' && item.status === 'pending');
  const targets = matched.length ? matched : pinItems.filter((/** @type {any} */ item) => item?.kind === 'style' && (!idSet.size || idSet.has(item.id)));
  const removedIds = new Set();
  const touchedScenes = new Set();
  for (const item of targets) {
    const ok = typeof changeSheet?.deleteStyleItem === 'function'
      ? await changeSheet.deleteStyleItem(item.id, { allowDelivered: false })
      : true;
    if (ok === false) continue;
    removedIds.add(item.id);
    if (item.sceneId) touchedScenes.add(item.sceneId);
    styles?.recordDeleteStyleItem?.(item);
    if (typeof styles?.clearDeletedStylePreview === 'function') styles.clearDeletedStylePreview(item);
    else clearDoneStyleRulesOnBridges({ bridges, boards, items: [item] });
  }
  if (touchedScenes.size) {
    const latest = changeSheet?.getLatestItems?.() ?? changeSheet?.state?.items ?? [];
    for (const sid of touchedScenes) {
      const remaining = latest.filter((/** @type {any} */ e) => e?.kind === 'style' && e.sceneId === sid && !removedIds.has(e.id) && e.status === 'pending' && !(e.deliveredRevision > 0));
      styles?.pruneDeliveredForScene?.(sid, remaining, { preserveDeleteHistory: true });
    }
  }
  return { ok: targets.length === 0 || removedIds.size > 0, removedCount: removedIds.size };
}

/**
 * 事件驱动单帧脏测量调度器：
 * - 严禁自递归 60fps `requestAnimationFrame` 空转；
 * - 仅在外部脏事件到来时合并调度 1 帧，画面静止时主线程 CPU 占用 0%。
 */
/** @public */
export function createEventDrivenPinScheduler(/** @type {any} */ measure, /** @type {any} */ {
  scheduleFrame = (/** @type {any} */ cb) => requestAnimationFrame(cb),
  cancelFrame = (/** @type {any} */ id) => cancelAnimationFrame(id),
} = {}) {
  let rafId = /** @type {any} */ (null);
  let disposed = false;

  const schedule = () => {
    if (disposed || rafId !== null) return;
    rafId = scheduleFrame(() => {
      rafId = null;
      if (!disposed) measure();
    });
  };

  const dispose = () => {
    disposed = true;
    if (rafId !== null) {
      cancelFrame(rafId);
      rafId = null;
    }
  };

  return { schedule, dispose, isPending: () => rafId !== null };
}

/**
 * 场景级需求（`targetType: 'scene', point: null`）兜底屏幕坐标解析：
 * 优先贴左侧场景菜单当前项右缘外侧，左侧栏折叠时回退画布左上安全区（绝不抢占画板右下角）。
 */
function resolveSceneDockScreenPoint(/** @type {any} */ pin, /** @type {any} */ area, /** @type {any} */ doc, /** @type {any} */ { planeRect = null } = {}) {
  if (!pin?.sceneId || String(pin.sceneId).startsWith(':')) return null; const navRect = measureSceneNavItemRect(pin.sceneId, doc);
  if (navRect) {
    const panel = doc?.querySelector?.('#desktop-scenes:not([inert]):not([hidden])')
      ?? doc?.querySelector?.('.desktop-panel--left:not([inert]):not([hidden])')
      ?? null;
    const panelRect = panel?.getBoundingClientRect?.();
    const anchorRight = (panelRect && panelRect.width > 0 && Number.isFinite(panelRect.right))
      ? Math.max(panelRect.right, navRect.right)
      : navRect.right;
    return {
      x: Math.round(anchorRight + 22),
      y: Math.round(navRect.top + navRect.height / 2),
      anchorVisible: true,
    };
  }
  const rect = planeRect ?? area?.getBoundingClientRect?.();
  if (rect && rect.width > 0 && rect.height > 0) {
    return { x: Math.round((rect.left ?? 0) + 32), y: Math.round((rect.top ?? 0) + 72), anchorVisible: true };
  }
  return null;
}

/**
 * 统一头像钉屏幕投影：优先走 `canvasAnchorStore + canvasCameraStore` 纯代数投影，
 * 场景级停靠钉走左栏/安全区兜底，未同步 Store 时向下兼容单测模拟 DOM。
 */
/** @public */
export function projectUnifiedPinToScreen(
  /** @type {any} */ pin,
  /** @type {any} */ area,
  /** @type {any} */ bridges,
  doc = typeof document !== 'undefined' ? document : null,
  /** @type {any} */ { anchorStore = canvasAnchorStore, cameraStore = canvasCameraStore, planeRect = null } = {},
) {
  if (!pin) return null;
  const resolvedPlaneRect = planeRect ?? area?.getBoundingClientRect?.() ?? null;
  const camera = cameraStore?.getSnapshot?.() ?? null;
  const algebraic = anchorStore?.projectPinToScreen?.(pin, camera, resolvedPlaneRect, bridges, {
    includeAvoidance: true,
    activeSceneOnly: true,
  });
  if (algebraic && Number.isFinite(algebraic.x) && Number.isFinite(algebraic.y)) {
    return { x: algebraic.x, y: algebraic.y, anchorVisible: algebraic.anchorVisible !== false };
  }

  if (pin.placement === PIN_PLACEMENTS.CANVAS) {
    const pt = projectWorldPointToScreen(pin.worldPoint ?? pin.point, area);
    return pt ? { x: pt.x, y: pt.y, anchorVisible: true } : null;
  }

  if (pin.placement === PIN_PLACEMENTS.BOARD && isSceneLevelPin(pin)) {
    return resolveSceneDockScreenPoint(pin, area, doc, { anchorStore, camera, planeRect: resolvedPlaneRect });
  }

  if (!area || !pin.sceneId) return null;
  const esc = escapeAttr(pin.sceneId);
  if (pin.placement === PIN_PLACEMENTS.BOARD) {
    const surface = area.querySelector?.(`[data-board="${esc}"] .board-surface`)
      ?? area.querySelector?.(`[data-board="${esc}"] .device-content`);
    const rect = surface?.getBoundingClientRect?.();
    if (rect && rect.width > 0 && rect.height > 0) {
      return {
        x: Math.round(rect.left + BOARD_CORNER_PIN_OFFSET.ox),
        y: Math.round(rect.top + BOARD_CORNER_PIN_OFFSET.oy),
        anchorVisible: true,
      };
    }
  }
  return null;
}

/**
 * 纯代数构建世界空间气泡渲染列表，并按稳态 `settledZoom` 计算一次密集避让偏移 `(avoidOx, avoidOy)`。
 * 平移或连续缩放期间不重算，彻底消灭缩放中途螺旋跳变。
 */
export function computeWorldPinEntries(/** @type {any} */ {
  pins = EMPTY,
  anchorStore = null,
  bridges = null,
  settledZoom = 1,
  activePinId = null,
  planeRect = null,
  camera = null,
  doc = typeof document !== 'undefined' ? document : null,
} = {}) {
  const worldCandidates = [];
  const planeCandidates = [];
  const planeDocked = new Map();
  const safeZoom = Number.isFinite(settledZoom) && settledZoom > 0 ? settledZoom : 1;

  for (const pin of pins ?? EMPTY) {
    if (!pin?.id) continue;
    const record = anchorStore?.resolvePinAnchor?.(pin, bridges, { activeSceneOnly: true }) ?? null;
    if (record) {
      worldCandidates.push({
        id: pin.id,
        pin,
        boardId: record.boardId ?? pin.sceneId ?? null,
        space: 'world',
        wx: record.wx,
        wy: record.wy,
        baseOx: record.ox ?? 0,
        baseOy: record.oy ?? 0,
        anchorVisible: record.anchorVisible !== false,
        isCrossRoute: Boolean(record.isCrossRoute),
        liveRoute: record.liveRoute ?? null, boardEntryRoute: record.boardEntryRoute ?? null,
        x: record.wx * safeZoom + (record.ox ?? 0),
        y: record.wy * safeZoom + (record.oy ?? 0),
      });
      continue;
    }
    if (pin.placement === PIN_PLACEMENTS.BOARD && isSceneLevelPin(pin)) {
      const dockPt = resolveSceneDockScreenPoint(pin, null, doc, { anchorStore, camera, planeRect });
      if (dockPt) {
        const ox = dockPt.x - (planeRect?.left ?? 0);
        const oy = dockPt.y - (planeRect?.top ?? 0);
        planeDocked.set(pin.id, { ox, oy, anchorVisible: true });
        planeCandidates.push({
          id: pin.id,
          pin,
          space: 'plane',
          wx: 0,
          wy: 0,
          ox,
          oy,
          anchorVisible: true,
        });
      }
    }
  }

  const { visible: visibleWorld, clustered: offscreenEntries } = aggregateOffscreenBoardEntries(worldCandidates);
  const avoidOffsets = new Map();
  let entries = [];
  if (visibleWorld.length > 1) {
    const layouts = resolveDensePinLayouts(visibleWorld, {
      pinSize: PIN_SIZE,
      minSpacing: PIN_AVOID_SPACING,
      zoom: safeZoom,
      activeId: activePinId,
      clusterZoomThreshold: 0,
    });
    for (const layout of layouts) {
      const item = layout.lead;
      if (!item) continue;
      const avoidOx = layout.displayX - item.x;
      const avoidOy = layout.displayY - item.y;
      if (avoidOx || avoidOy) avoidOffsets.set(item.id, { ox: avoidOx, oy: avoidOy });
      entries.push({ id: item.id, pin: item.pin, space: 'world', wx: item.wx, wy: item.wy, ox: item.baseOx + avoidOx, oy: item.baseOy + avoidOy, anchorVisible: item.anchorVisible });
    }
  } else {
    entries = visibleWorld.map(item => ({ id: item.id, pin: item.pin, space: 'world', wx: item.wx, wy: item.wy, ox: item.baseOx, oy: item.baseOy, anchorVisible: item.anchorVisible }));
  }
  if (offscreenEntries.length) entries.push(...offscreenEntries);
  if (planeCandidates.length) entries.push(...planeCandidates);
  return { entries, avoidOffsets, planeDocked };
}

function buildFallbackStageEntries(/** @type {any} */ pins, /** @type {any} */ projectedPoints, /** @type {any} */ zoom, /** @type {any} */ activePinId) {
  const positioned = [];
  for (const pin of pins ?? EMPTY) {
    if (!pin?.id) continue;
    const pt = projectedPoints?.get?.(pin.id);
    if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
      positioned.push({ id: pin.id, pin, space: 'plane', wx: 0, wy: 0, x: pt.x, y: pt.y, anchorVisible: pt.anchorVisible !== false });
    } else if (Number.isFinite(pin.wx) && Number.isFinite(pin.wy)) {
      positioned.push({
        id: pin.id,
        pin,
        space: 'world',
        wx: pin.wx,
        wy: pin.wy,
        baseOx: pin.ox ?? 0,
        baseOy: pin.oy ?? 0,
        x: pin.wx * zoom + (pin.ox ?? 0),
        y: pin.wy * zoom + (pin.oy ?? 0),
        anchorVisible: pin.anchorVisible !== false,
      });
    } else if (Number.isFinite(pin.x) && Number.isFinite(pin.y)) {
      positioned.push({ id: pin.id, pin, space: 'plane', wx: 0, wy: 0, x: pin.x, y: pin.y, anchorVisible: pin.anchorVisible !== false });
    }
  }
  if (!positioned.length) return EMPTY;
  const layouts = resolveDensePinLayouts(positioned, {
    pinSize: PIN_SIZE,
    minSpacing: PIN_AVOID_SPACING,
    zoom,
    activeId: activePinId,
    clusterZoomThreshold: 0,
  });
  return layouts.map((/** @type {any} */ layout) => {
    const item = layout.lead;
    if (item.space === 'world') {
      return {
        id: item.id,
        pin: item.pin,
        space: 'world',
        wx: item.wx,
        wy: item.wy,
        ox: (item.baseOx ?? 0) + (layout.displayX - item.x),
        oy: (item.baseOy ?? 0) + (layout.displayY - item.y),
        anchorVisible: item.anchorVisible,
      };
    }
    return {
      id: item.id,
      pin: item.pin,
      space: 'plane',
      wx: 0,
      wy: 0,
      ox: layout.displayX,
      oy: layout.displayY,
      anchorVisible: item.anchorVisible,
    };
  });
}

function pinCssVars(/** @type {any} */ wx, /** @type {any} */ wy, /** @type {any} */ ox, /** @type {any} */ oy, /** @type {any} */ agentColor = null) {
  return {
    '--pin-wx': `${wx}px`,
    '--pin-wy': `${wy}px`,
    '--pin-ox': `${ox}px`,
    '--pin-oy': `${oy}px`,
    ...(agentColor ? { '--agent-color': agentColor } : null),
  };
}

/**
 * 纯视图世界锚点气泡渲染层（无 `SharedLayoutSurface` / 无 `layoutId` / 无 `layout="position"`）：
 * - 通过 `--pin-wx / --pin-wy / --pin-ox / --pin-oy` 交由 GPU `translate3d(calc(...))` 同帧合成直驱；
 * - 展开对应 Chat 时原位保留气泡并标 `data-pin-expanded="true"` 高亮，绝不卸载重挂或弹簧飞移；
 * - 完整保留 34px 亮白光学隔离气泡、`MiyooStatusRing` 丝绸光效、`ReviewAvatar size={30}` 与 `MiyooAvatar size={26}`。
 */
export function WorldAvatarPinStage(/** @type {any} */ {
  entries = null,
  pins = EMPTY,
  projectedPoints = null,
  activePinId = null,
  expandedPinId = null,
  morphedPinId = null,
  authorProfile = null,
  zoom = 1,
  resolveEventScreenPoint = null,
  onPointerDownPin = null,
  onHoverPin = null,
  onLeavePin = null,
  onClickPin = null,
  freeCanvasDraft = null,
  freeDraftPoint = null,
  parkedFreeDrafts = EMPTY,
  onResumeFreeDraft = null,
  onHoverFreeDraft = null,
  onEnterFreeDraft = null,
  onLeaveFreeDraft = null,
  onLockFreeDraft = null,
}) {
  const reduced = Boolean(useReducedMotion());
  const resolvedEntries = useMemo(
    () => (Array.isArray(entries) ? entries : buildFallbackStageEntries(pins, projectedPoints, zoom, activePinId)),
    [entries, pins, projectedPoints, zoom, activePinId],
  );

  const currentIdentity = resolveAuthorIdentity({ author: authorProfile?.name }, authorProfile);

  const freeDraftAnchor = useMemo(() => {
    if (!freeCanvasDraft?.id) return null;
    if (freeCanvasDraft.worldPoint && Number.isFinite(freeCanvasDraft.worldPoint.x) && Number.isFinite(freeCanvasDraft.worldPoint.y)) {
      return { space: 'world', wx: freeCanvasDraft.worldPoint.x, wy: freeCanvasDraft.worldPoint.y, ox: 0, oy: 0 };
    }
    const pt = freeDraftPoint ?? projectedPoints?.get?.(`free-draft:${freeCanvasDraft.id}`) ?? freeCanvasDraft.clientPoint ?? null;
    if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
      return { space: 'plane', wx: 0, wy: 0, ox: pt.x, oy: pt.y };
    }
    return null;
  }, [freeCanvasDraft, freeDraftPoint, projectedPoints]);

  const resolvedParkedFree = useMemo(() => {
    if (!Array.isArray(parkedFreeDrafts) || !parkedFreeDrafts.length) return EMPTY;
    const list = [];
    for (const entry of parkedFreeDrafts) {
      if (!entry?.id) continue;
      if (entry.worldPoint && Number.isFinite(entry.worldPoint.x) && Number.isFinite(entry.worldPoint.y)) {
        list.push({ entry, space: 'world', wx: entry.worldPoint.x, wy: entry.worldPoint.y, ox: 0, oy: 0 });
        continue;
      }
      const pt = projectedPoints?.get?.(`free-parked:${entry.id}`)
        ?? (Number.isFinite(entry.x) && Number.isFinite(entry.y) ? { x: entry.x, y: entry.y } : entry.clientPoint ?? null);
      if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
        list.push({ entry, space: 'plane', wx: 0, wy: 0, ox: pt.x, oy: pt.y });
      }
    }
    return list;
  }, [parkedFreeDrafts, projectedPoints]);

  const freeDraftPinRef = useRef(/** @type {any} */ (null));
  usePinLanding(freeDraftPinRef, freeDraftAnchor && freeCanvasDraft?.id);

  if (!resolvedEntries.length && !freeDraftAnchor && !resolvedParkedFree.length) return null;

  const screenPointOf = (/** @type {any} */ entry) => {
    if (typeof resolveEventScreenPoint === 'function') {
      const pt = resolveEventScreenPoint(entry);
      if (pt) return pt;
    }
    return { x: Math.round(entry.ox), y: Math.round(entry.oy) };
  };
  const dropPinCenterOf = (/** @type {any} */ entry) => {
    const pt = screenPointOf(entry);
    return { x: pt.x + PIN_SIZE / 2, y: pt.y - PIN_SIZE / 2 };
  };

  return (
    <div className="world-anchor-layer unified-pin-layer" data-testid="unified-avatar-pin-layer" aria-label="统一协作头像钉">
      {resolvedEntries.map((/** @type {any} */ entry) => {
        const pin = entry.pin;
        if (!pin) return null;
        const isWorking = pin.lifecycle === PIN_LIFECYCLES.WORKING;
        const isAwaiting = pin.lifecycle === PIN_LIFECYCLES.AWAITING_VERIFY;
        const isError = pin.lifecycle === PIN_LIFECYCLES.ERROR || Boolean(pin.hasDeliveryError);
        const isExpanded = expandedPinId === pin.id;
        const isMorphed = Boolean(isExpanded || (morphedPinId && morphedPinId === pin.id));
        const visual = derivePinVisualState(pin);
        const identity = resolveAuthorIdentity(
          { author: pin.author ?? authorProfile?.name, 'x-author-avatar': pin.authorAvatar },
          authorProfile,
        );
        const statusLabel = visual.status === 'needs-you'
          ? '等你拍板'
          : isError
            ? '已退回'
            : isWorking
              ? 'AI 处理中'
              : isAwaiting
                ? '待验收'
                : '草稿';
        const isOffscreen = Boolean(entry.isOffscreenCluster || (entry.anchorVisible === false && pin.placement === PIN_PLACEMENTS.ELEMENT));
        const offscreenHint = isOffscreen ? formatOffscreenPinHint({ offscreenCount: entry.offscreenCount ?? 1 }) : null;
        const pinButton = (
          <button
            key={pin.id}
            type="button"
            className="unified-avatar-pin"
            data-testid="unified-avatar-pin"
            data-pin-id={pin.id}
            data-anchor-id={pin.anchorId}
            data-pin-placement={pin.placement}
            data-pin-space={entry.space}
            data-pin-lifecycle={pin.lifecycle}
            data-pin-visual={visual.mode}
            data-avatar-status={visual.status || undefined}
            data-pin-count={pin.unverifiedCount}
            data-offscreen-cluster={isOffscreen ? 'true' : undefined}
            data-offscreen-count={isOffscreen ? (entry.offscreenCount ?? 1) : undefined}
            data-selected={activePinId === pin.id ? 'true' : undefined}
            data-pin-expanded={isExpanded ? 'true' : undefined}
            data-pin-morphed={isMorphed ? 'true' : undefined}
            aria-label={offscreenHint ?? `${pin.unverifiedCount} 条待处理修改（${statusLabel}）`}
            style={/** @type {any} */ (pinCssVars(entry.wx, entry.wy, entry.ox, entry.oy, pin.agentColor))}
            onPointerEnter={isOffscreen ? undefined : (event => onHoverPin?.(pin, screenPointOf(entry), entry.anchorVisible, event))}
            onPointerLeave={isOffscreen ? undefined : (event => onLeavePin?.(pin, screenPointOf(entry), event))}
            onPointerDown={event => {
              event.stopPropagation();
              onPointerDownPin?.(pin, event);
            }}
            onClick={event => {
              event.stopPropagation();
              onClickPin?.(pin, screenPointOf(entry), isOffscreen ? false : entry.anchorVisible, event);
            }}
          >
            {visual.status && (
              <MiyooStatusRing variant="pin" status={visual.status} reduced={reduced} />
            )}
            <span className="unified-avatar-pin-avatar">
              {visual.mode === 'avatar-ip' ? (
                <MiyooAvatar
                  size={26}
                  status={visual.status}
                  breathing={visual.status !== 'done'}
                  label="MiYoo AI"
                />
              ) : (
                <ReviewAvatar name={identity.name} avatar={identity.avatar} src={identity.src} size={PIN_SIZE - 4} />
              )}
            </span>
            {!isOffscreen && pin.unverifiedCount > 1 && (
              <span className="unified-avatar-pin-badge" data-testid="unified-pin-badge">
                {pin.unverifiedCount}
              </span>
            )}
          </button>
        );
        return isOffscreen ? (
          <Tooltip key={pin.id} content={offscreenHint} placement="start" focusTrigger="always" hasHoverIndication={false}>
            {pinButton}
          </Tooltip>
        ) : pinButton;
      })}
      {freeCanvasDraft && freeDraftAnchor && (
        <span
          ref={freeDraftPinRef}
          className="canvas-screen-pin canvas-screen-pin-avatar"
          role="button"
          tabIndex={0}
          key={freeCanvasDraft.id}
          data-draft-pin=""
          data-pin-space={freeDraftAnchor.space}
          aria-label="当前落点"
          data-testid="free-canvas-draft-pin"
          data-selected="true"
          data-hover-preview={freeCanvasDraft.hoverPreview ? 'true' : undefined}
          style={/** @type {any} */ (pinCssVars(freeDraftAnchor.wx, freeDraftAnchor.wy, freeDraftAnchor.ox, freeDraftAnchor.oy))}
          onPointerEnter={() => onEnterFreeDraft?.(freeCanvasDraft)}
          onPointerLeave={() => onLeaveFreeDraft?.(freeCanvasDraft)}
          onPointerDown={event => {
            event.preventDefault();
            event.stopPropagation();
            onLockFreeDraft?.(freeCanvasDraft);
          }}
          onClick={event => {
            event.stopPropagation();
            onLockFreeDraft?.(freeCanvasDraft);
          }}
        >
          <ReviewAvatar name={currentIdentity.name} avatar={currentIdentity.avatar} src={currentIdentity.src} size={PIN_SIZE - 4} />
        </span>
      )}
      {resolvedParkedFree.map((/** @type {any} */ { entry, space, wx, wy, ox, oy }) => {
        const parkedEntry = { space, wx, wy, ox, oy };
        const isExpanded = expandedPinId === entry.id;
        const isMorphed = Boolean(isExpanded || (morphedPinId && morphedPinId === entry.id));
        return (
          <button
            key={entry.id}
            type="button"
            className="canvas-screen-pin canvas-screen-pin-avatar"
            data-pin-id={entry.id}
            data-pin-space={space}
            data-pin-expanded={isExpanded ? 'true' : undefined}
            data-pin-morphed={isMorphed ? 'true' : undefined}
            aria-label="恢复未发送评论"
            data-testid="free-canvas-parked-pin"
            style={/** @type {any} */ (pinCssVars(wx, wy, ox, oy))}
            onPointerEnter={event => onHoverFreeDraft?.(entry, dropPinCenterOf(parkedEntry), event)}
            onPointerLeave={event => onLeaveFreeDraft?.(entry, event)}
            onPointerDown={event => {
              event.stopPropagation();
              onPointerDownPin?.(entry, event);
            }}
            onClick={event => {
              event.stopPropagation();
              onResumeFreeDraft?.(entry, dropPinCenterOf(parkedEntry));
            }}
          >
            <ReviewAvatar name={currentIdentity.name} avatar={currentIdentity.avatar} src={currentIdentity.src} size={PIN_SIZE - 4} />
          </button>
        );
      })}
    </div>
  );
}

function buildElementAnchorsSignature(/** @type {any} */ pins, /** @type {any} */ anchorStore, /** @type {any} */ bridges) {
  let sig = '';
  for (const pin of pins) {
    if (pin.placement !== PIN_PLACEMENTS.ELEMENT) continue;
    const rec = anchorStore.resolvePinAnchor(pin, bridges, { activeSceneOnly: true });
    sig += rec ? `${pin.id}:${rec.wx.toFixed(2)},${rec.wy.toFixed(2)},${rec.anchorVisible ? 1 : 0};` : `${pin.id}:null;`;
  }
  return sig;
}

/**
 * 挂载在 `.canvas-plane` 内部的世界空间零延迟头像钉容器：
 * - 画布拖拽平移与连续缩放期间：**0 次 React Render、0 次 `getBoundingClientRect`、0 帧滞后**；
 * - 仅在缩放停稳（160ms idle）且存在多枚气泡时刷新一次避让偏移 `--pin-ox / --pin-oy`；
 * - 通过唯一 `BridgeAnchorHub` 同步元素级 `ElementAnchorV2` 锚点，卸载 live iframe 时稳守最后有效归一化坐标。
 */
export const WorldAvatarPinLayer = memo(function WorldAvatarPinLayer(/** @type {any} */ {
  visible = true,
  anchorStore = canvasAnchorStore,
  cameraStore = canvasCameraStore,
  bridges = null,
  planeRect = null,
  leftPanelRight = 0,
  pins = EMPTY,
  suppressedBoardIds = null,
  activePinId = null,
  expandedPinId = null,
  morphedPinId = null,
  authorProfile = null,
  onPointerDownPin = null,
  onHoverPin = null,
  onLeavePin = null,
  onClickPin = null,
  freeCanvasDraft = null,
  parkedFreeDrafts = EMPTY,
  onResumeFreeDraft = null,
  onHoverFreeDraft = null,
  onEnterFreeDraft = null,
  onLeaveFreeDraft = null,
  onLockFreeDraft = null,
}) {
  const suppressedBoards = useMemo(
    () => (suppressedBoardIds instanceof Set ? suppressedBoardIds : (suppressedBoardIds ? new Set(suppressedBoardIds) : null)),
    [suppressedBoardIds],
  );
  const filteredPins = useMemo(() => {
    if (!suppressedBoards?.size) return pins;
    return (pins ?? EMPTY).filter((/** @type {any} */ pin) => (
      pin.hasPendingAsk
      || pin.placement === PIN_PLACEMENTS.CANVAS
      || pin.targetType === 'scene'
      || !pin.sceneId
      || !suppressedBoards.has(pin.sceneId)
    ));
  }, [pins, suppressedBoards]);

  const hasAnyPins = Boolean(filteredPins.length || freeCanvasDraft?.id || (parkedFreeDrafts?.length ?? 0) > 0);
  const hasElementPins = useMemo(
    () => filteredPins.some((/** @type {any} */ pin) => pin?.placement === PIN_PLACEMENTS.ELEMENT),
    [filteredPins],
  );
  const hasSectionPins = useMemo(
    () => filteredPins.some((/** @type {any} */ pin) => pin?.placement === PIN_PLACEMENTS.SECTION),
    [filteredPins],
  );

  // 订阅世界几何锚点（仅在场景切板、画板拖放、分组变更时更新，相机平移/缩放 0 触发）
  const anchorSnapshot = useSyncExternalStore(
    visible && hasAnyPins && anchorStore ? anchorStore.subscribe : NOOP_SUBSCRIBE,
    () => anchorStore?.getSnapshot?.() ?? null,
    () => null,
  );

  const [settledZoom, setSettledZoom] = useState(() => cameraStore?.getSnapshot?.()?.zoom ?? 1);
  const settledZoomRef = useRef(settledZoom);
  settledZoomRef.current = settledZoom;
  const pinCountRef = useRef(filteredPins.length);
  pinCountRef.current = filteredPins.length;

  // 仅在缩放停稳（160ms idle）且存在多枚重叠风险气泡时刷新一次避让缩放系数
  useEffect(() => {
    if (!visible || !hasAnyPins || !cameraStore?.subscribeSettled) return undefined;
    return cameraStore.subscribeSettled((/** @type {any} */ snap) => {
      const nextZoom = snap?.zoom ?? 1;
      if (pinCountRef.current <= 1) return;
      if (Math.abs(nextZoom - settledZoomRef.current) > ZOOM_SETTLE_EPSILON) {
        settledZoomRef.current = nextZoom;
        setSettledZoom(nextZoom);
      }
    });
  }, [visible, hasAnyPins, cameraStore]);

  const [bridgeAnchorTick, setBridgeAnchorTick] = useState(0);
  const bridgeSigRef = useRef('');

  // 唯一 BridgeAnchorHub 元素锚点同步通道 + 仅在元素坐标真正变化时轻刷
  useEffect(() => {
    if (!visible || !hasElementPins || !bridges || !anchorStore) return undefined;
    const syncAndCheck = () => {
      anchorStore.syncBridgeAnchors(bridges, filteredPins);
      const nextSig = buildElementAnchorsSignature(filteredPins, anchorStore, bridges);
      if (nextSig !== bridgeSigRef.current) {
        bridgeSigRef.current = nextSig;
        setBridgeAnchorTick(t => t + 1);
      }
    };
    syncAndCheck();
    return bridges.subscribe?.(syncAndCheck);
  }, [visible, hasElementPins, bridges, anchorStore, filteredPins, anchorSnapshot]);

  // 分组标题宽仅在分组列表/标题变更时低频采一次，相机平移/缩放期 0 触发
  useLayoutEffect(() => {
    if (!visible || !hasSectionPins || !anchorStore || typeof document === 'undefined') return;
    const plane = cameraStore?.getPlane?.() ?? document.querySelector('.canvas-plane');
    if (!plane) return;
    for (const pin of filteredPins) {
      if (pin.placement !== PIN_PLACEMENTS.SECTION || !pin.sceneId) continue;
      const labelEl = plane.querySelector(`[data-section="${escapeAttr(pin.sceneId)}"] .section-title-label`);
      const rect = labelEl?.getBoundingClientRect?.();
      if (rect && rect.width > 0) {
        anchorStore.setSectionTitleMetrics(pin.sceneId, { width: Math.round(rect.width), centerOffset: 22 });
      }
    }
  }, [visible, hasSectionPins, anchorStore, cameraStore, filteredPins, anchorSnapshot]);

  const planeRectRef = useRef(planeRect);
  planeRectRef.current = planeRect;

  const computed = useMemo(() => {
    if (!visible || !hasAnyPins) return { entries: EMPTY, avoidOffsets: new Map(), planeDocked: new Map() };
    void anchorSnapshot;
    void bridgeAnchorTick;
    void leftPanelRight;
    return computeWorldPinEntries({
      pins: filteredPins,
      anchorStore,
      bridges,
      settledZoom,
      activePinId,
      planeRect,
      camera: cameraStore?.getSnapshot?.() ?? null,
    });
  }, [visible, hasAnyPins, filteredPins, anchorStore, bridges, settledZoom, activePinId, planeRect, leftPanelRight, cameraStore, anchorSnapshot, bridgeAnchorTick]);

  useLayoutEffect(() => {
    if (!anchorStore) return;
    anchorStore.setPinAvoidanceOffsets(computed.avoidOffsets);
    anchorStore.setPlaneDockedPins(computed.planeDocked);
    if (!visible || !hasAnyPins) {
      anchorStore.setVisiblePinEntries?.([]);
      return;
    }
    const nextVisible = computed.entries.map(e => ({ space: e.space, wx: e.wx, wy: e.wy, ox: e.ox, oy: e.oy }));
    for (const entry of parkedFreeDrafts ?? EMPTY) {
      if (entry?.worldPoint && Number.isFinite(entry.worldPoint.x) && Number.isFinite(entry.worldPoint.y)) {
        nextVisible.push({ space: 'world', wx: entry.worldPoint.x, wy: entry.worldPoint.y, ox: 0, oy: 0 });
      }
    }
    anchorStore.setVisiblePinEntries?.(nextVisible);
  }, [anchorStore, visible, hasAnyPins, computed.avoidOffsets, computed.planeDocked, computed.entries, parkedFreeDrafts]);

  useEffect(() => () => { anchorStore?.setVisiblePinEntries?.([]); }, [anchorStore]);

  const resolveEventScreenPoint = useMemo(() => (/** @type {any} */ entry) => {
    const curPlaneRect = planeRectRef.current
      ?? cameraStore?.getPlane?.()?.getBoundingClientRect?.()
      ?? (typeof document !== 'undefined' ? document.querySelector('.canvas-plane')?.getBoundingClientRect?.() : null)
      ?? { left: 0, top: 0 };
    if (entry.space === 'plane') {
      return { x: Math.round((curPlaneRect.left ?? 0) + entry.ox), y: Math.round((curPlaneRect.top ?? 0) + entry.oy) };
    }
    const cam = cameraStore?.getSnapshot?.() ?? { x: 0, y: 0, zoom: 1 };
    const pt = worldToScreen({ x: entry.wx, y: entry.wy }, cam, curPlaneRect, /** @type {any} */ ({ ox: entry.ox, oy: entry.oy }));
    return pt ? { x: Math.round(pt.x), y: Math.round(pt.y) } : null;
  }, [cameraStore]);

  if (!visible || !hasAnyPins) return null;

  return (
    <WorldAvatarPinStage
      entries={computed.entries}
      activePinId={activePinId}
      expandedPinId={expandedPinId}
      morphedPinId={morphedPinId}
      authorProfile={authorProfile}
      zoom={settledZoom}
      resolveEventScreenPoint={resolveEventScreenPoint}
      onPointerDownPin={onPointerDownPin}
      onHoverPin={onHoverPin}
      onLeavePin={onLeavePin}
      onClickPin={onClickPin}
      freeCanvasDraft={freeCanvasDraft}
      parkedFreeDrafts={parkedFreeDrafts}
      onResumeFreeDraft={onResumeFreeDraft}
      onHoverFreeDraft={onHoverFreeDraft}
      onEnterFreeDraft={onEnterFreeDraft}
      onLeaveFreeDraft={onLeaveFreeDraft}
      onLockFreeDraft={onLockFreeDraft}
    />
  );
});
