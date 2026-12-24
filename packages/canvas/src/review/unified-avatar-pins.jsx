import React, { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { MiYooProvider, canvasTheme } from '../ui/controls';
import { MiyooAvatar } from '../ui/miyoo-avatar';
import { MOTION_EASE, SHARED_LAYOUT_SPRING, SharedLayoutOverlayRoot, SharedLayoutSurface, motion, useReducedMotion } from '../ui/motion';
import { themeStore } from '../workspace/theme.mjs';
import { AgentAuroraGlow } from '../agents/agent-aurora-glow';
import { measureSceneNavItemRect, projectWorldPointToScreen } from '../agents/companion-anchor-dom.mjs';
import { clearDeletedStylePreview } from '../inspector/draft-playback.mjs';
import { resolveAuthorIdentity } from './review-author.mjs';
import { ReviewAvatar } from './review-author-popover';
import { PIN_SIZE, resolveDensePinLayouts } from './review-geometry.mjs';
import { PIN_LIFECYCLES, PIN_PLACEMENTS, derivePinVisualState } from './unified-avatar-pin-model.mjs';
import '../ui/companion-entry.css';

const EMPTY = Object.freeze([]);

/**
 * 撤除指定 `done` 态样式条目在画板内桥上的 `APPLY_STYLES` 临时草稿规则，确保 100% 呈现真代码编译效果。
 */
export function clearDoneStyleRulesOnBridges({ bridges, boards, items = [] }) {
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
export async function undoPendingStyleItems({ itemIds = [], pinId = null, changeSheet = null, styles = null, bridges = null, boards = null, unifiedPins = [] } = {}) {
  await styles?.flush?.();
  const allItems = changeSheet?.getLatestItems?.() ?? changeSheet?.state?.items ?? [];
  const idSet = new Set(Array.isArray(itemIds) ? itemIds.filter(Boolean) : []);
  const pinItems = pinId ? (unifiedPins.find(p => p.id === pinId)?.items ?? []) : [];
  const matched = idSet.size
    ? allItems.filter(item => item?.kind === 'style' && idSet.has(item.id))
    : pinItems.filter(item => item?.kind === 'style' && item.status === 'pending');
  const targets = matched.length ? matched : pinItems.filter(item => item?.kind === 'style' && (!idSet.size || idSet.has(item.id)));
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
      const remaining = latest.filter(e => e?.kind === 'style' && e.sceneId === sid && !removedIds.has(e.id) && e.status === 'pending' && !(e.deliveredRevision > 0));
      styles?.pruneDeliveredForScene?.(sid, remaining, { preserveDeleteHistory: true });
    }
  }
  return { ok: targets.length === 0 || removedIds.size > 0, removedCount: removedIds.size };
}

export function projectUnifiedPinToScreen(pin, area, bridges, doc = typeof document !== 'undefined' ? document : null) {
  if (!pin || !area) return null;

  if (pin.placement === PIN_PLACEMENTS.CANVAS) {
    const pt = projectWorldPointToScreen(pin.worldPoint ?? pin.point, area);
    if (!pt) return null;
    return { x: pt.x, y: pt.y, anchorVisible: true };
  }

  if (!pin.sceneId) return null;
  const esc = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(pin.sceneId)
    : String(pin.sceneId).replace(/"/g, '\\"');

  if (pin.placement === PIN_PLACEMENTS.SECTION) {
    const titleCapsule = area.querySelector(`[data-section="${esc}"] .section-title-capsule`);
    const rect = titleCapsule?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    return { x: Math.round(rect.right + 16), y: Math.round(rect.top + rect.height / 2), anchorVisible: true };
  }

  if (pin.placement === PIN_PLACEMENTS.BOARD) {
    // 画板级头像钉落在画板底部角落外侧：绝不遮挡 iframe，也彻底避开右上角 `(i)` / `←` 外置操作栏
    const surface = area.querySelector(`[data-board="${esc}"] .board-surface`)
      ?? area.querySelector(`[data-board="${esc}"] .device-content`);
    const rect = surface?.getBoundingClientRect();
    if (rect && rect.width > 0 && rect.height > 0) {
      return { x: Math.round(rect.right - 18), y: Math.round(rect.bottom + 14), anchorVisible: true };
    }
    // 场景级需求（targetType: 'scene', point: null）兜底投影：优先贴左侧场景菜单当前项外侧，其次回退当前场景画板/画布左上安全区，绝不因查不到 [data-board] 吞掉
    const isSceneLevel = pin.targetType === 'scene'
      || Boolean(pin.items?.some(item => item?.targetType === 'scene'));
    if (!isSceneLevel) return null;
    const navRect = measureSceneNavItemRect(pin.sceneId, doc);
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
    const fallbackSurface = area.querySelector('[data-board] .board-surface')
      ?? area.querySelector('[data-board] .device-content');
    const fallbackRect = fallbackSurface?.getBoundingClientRect?.();
    if (fallbackRect && fallbackRect.width > 0 && fallbackRect.height > 0) {
      return { x: Math.round(fallbackRect.right - 18), y: Math.round(fallbackRect.bottom + 14), anchorVisible: true };
    }
    const areaRect = area.getBoundingClientRect?.();
    if (areaRect && areaRect.width > 0 && areaRect.height > 0) {
      return { x: Math.round(areaRect.left + 32), y: Math.round(areaRect.top + 72), anchorVisible: true };
    }
    return null;
  }

  // 元素级：优先使用 ElementAnchorV2 实时锚点投影（覆盖 style / prompt / comment），其次使用归一化 point，未命中再退化至画板底部角落外侧
  const content = area.querySelector(`[data-board="${esc}"] .device-stack-layer[data-stack-top="true"] .device-layer-body`)
    ?? area.querySelector(`[data-board="${esc}"] .device-content`);
  const rect = content?.getBoundingClientRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;

  const bridge = bridges?.get?.(pin.sceneId);
  const currentRoute = bridge?.state?.route ?? null;
  const routeMatches = !pin.route || !currentRoute || pin.route === currentRoute;
  const noteId = pin.annotationIds?.[0] ?? null;
  const anchorPoints = bridge?.anchorPoints ?? null;
  const anchored = anchorPoints?.[pin.id]
    ?? (pin.anchorId ? anchorPoints?.[pin.anchorId] : null)
    ?? (noteId ? anchorPoints?.[noteId] : null);

  if (routeMatches && anchored && Number.isFinite(anchored.x) && Number.isFinite(anchored.y) && anchored.width > 0 && anchored.height > 0) {
    const x = rect.left + (anchored.x / anchored.width) * rect.width;
    const y = rect.top + (anchored.y / anchored.height) * rect.height;
    return { x: Math.round(x), y: Math.round(y), anchorVisible: true };
  }

  const normalizedPoint = pin.point ?? pin.anchor?.element?.point ?? null;
  if (routeMatches && normalizedPoint && Number.isFinite(normalizedPoint.x) && Number.isFinite(normalizedPoint.y)) {
    const x = rect.left + Math.max(0, Math.min(1, normalizedPoint.x)) * rect.width;
    const y = rect.top + Math.max(0, Math.min(1, normalizedPoint.y)) * rect.height;
    return { x: Math.round(x), y: Math.round(y), anchorVisible: true };
  }

  // 页面未命中该锚点（例如位于二级页或未打开弹窗）：落画板底部角落外侧提醒，避开右上角 `(i)`/`←`，点击触发 RESTORE_ANCHOR_V2
  return { x: Math.round(rect.right - 18), y: Math.round(rect.bottom + 14), anchorVisible: false };
}

/**
 * 同步元素级统一头像钉的 ElementAnchorV2 锚点至对应画板内桥，供实时元素投影使用。
 */
function syncUnifiedElementAnchors(pins, bridges, syncedMap) {
  if (!bridges || !Array.isArray(pins)) return;
  const byBoard = new Map();
  for (const pin of pins) {
    if (!pin || pin.placement !== PIN_PLACEMENTS.ELEMENT || !pin.sceneId || !pin.anchor) continue;
    const list = byBoard.get(pin.sceneId) ?? [];
    list.push({ id: pin.id, anchor: pin.anchor });
    byBoard.set(pin.sceneId, list);
  }
  for (const [boardId, notes] of byBoard.entries()) {
    const bridge = bridges.get?.(boardId);
    if (!bridge?.ready) {
      syncedMap.delete(boardId);
      continue;
    }
    const sig = `${bridge.documentKey || ''}:${JSON.stringify(notes.map(n => [n.id, n.anchor?.anchorId, n.anchor?.element?.selector]))}`;
    if (syncedMap.get(boardId) === sig) continue;
    syncedMap.set(boardId, sig);
    void bridge.request(BRIDGE_COMMANDS.SYNC_ANCHORS, { notes }).catch(() => {
      if (syncedMap.get(boardId) === sig) syncedMap.delete(boardId);
    });
  }
}

/**
 * 事件驱动单帧脏测量调度器：
 * - 严禁自递归 60fps `requestAnimationFrame` 空转；
 * - 仅在外部脏事件（相机变换、窗口尺寸、桥更新、数据变化）到来时合并调度 1 帧测量，画面静止时主线程 CPU 占用 0%。
 */
export function createEventDrivenPinScheduler(measure, {
  scheduleFrame = cb => requestAnimationFrame(cb),
  cancelFrame = id => cancelAnimationFrame(id),
} = {}) {
  let rafId = null;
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
 * 统一头像钉静态/Portal 渲染层（支持 SSR 渲染与屏幕像素级定位 + 扇形避让 + 生命周期动效）。
 */
export function UnifiedAvatarPinStage({
  pins = EMPTY,
  projectedPoints = null,
  activePinId = null,
  expandedPinId = null,
  authorProfile = null,
  zoom = 1,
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
  const prevExpandedRef = useRef(expandedPinId);
  const [collapsingPinId, setCollapsingPinId] = useState(null);
  const justCollapsedId = (!reduced && prevExpandedRef.current && prevExpandedRef.current !== expandedPinId)
    ? prevExpandedRef.current
    : null;
  const activeCollapsingPinId = justCollapsedId ?? collapsingPinId;

  useLayoutEffect(() => {
    const prev = prevExpandedRef.current;
    prevExpandedRef.current = expandedPinId;
    if (reduced || !prev || prev === expandedPinId) return undefined;
    setCollapsingPinId(prev);
    const timer = setTimeout(() => {
      setCollapsingPinId(cur => (cur === prev ? null : cur));
    }, 420);
    return () => clearTimeout(timer);
  }, [expandedPinId, reduced]);

  const positioned = useMemo(() => {
    const list = [];
    for (const pin of pins ?? EMPTY) {
      const pt = projectedPoints?.get?.(pin.id) ?? (Number.isFinite(pin.x) && Number.isFinite(pin.y) ? { x: pin.x, y: pin.y, anchorVisible: pin.anchorVisible !== false } : null);
      if (!pt) continue;
      list.push({ id: pin.id, x: pt.x, y: pt.y, pin, anchorVisible: pt.anchorVisible !== false });
    }
    return list;
  }, [pins, projectedPoints]);

  const layouts = useMemo(
    () => resolveDensePinLayouts(positioned, { pinSize: PIN_SIZE, zoom, activeId: activePinId }),
    [positioned, zoom, activePinId],
  );
  const visibleLayouts = useMemo(
    () => (expandedPinId ? layouts.filter(layout => layout.lead?.pin?.id !== expandedPinId) : layouts),
    [layouts, expandedPinId],
  );

  const currentIdentity = resolveAuthorIdentity({ author: authorProfile?.name }, authorProfile);
  const resolvedFreeDraftPt = freeCanvasDraft
    ? (freeDraftPoint ?? projectedPoints?.get?.(`free-draft:${freeCanvasDraft.id}`) ?? null)
    : null;
  const resolvedParkedFree = useMemo(() => {
    if (!Array.isArray(parkedFreeDrafts) || !parkedFreeDrafts.length) return EMPTY;
    const list = [];
    for (const entry of parkedFreeDrafts) {
      if (!entry?.id) continue;
      const pt = projectedPoints?.get?.(`free-parked:${entry.id}`)
        ?? (Number.isFinite(entry.x) && Number.isFinite(entry.y) ? { x: entry.x, y: entry.y } : null);
      if (pt) list.push({ entry, x: pt.x, y: pt.y });
    }
    return list;
  }, [parkedFreeDrafts, projectedPoints]);

  if (!layouts.length && !resolvedFreeDraftPt && !resolvedParkedFree.length) return null;

  return (
    <div className="unified-pin-layer" data-testid="unified-avatar-pin-layer" aria-label="统一协作头像钉">
      {visibleLayouts.map(layout => {
        const entry = layout.lead;
        const pin = entry?.pin;
        if (!pin) return null;
        const isWorking = pin.lifecycle === PIN_LIFECYCLES.WORKING;
        const isAwaiting = pin.lifecycle === PIN_LIFECYCLES.AWAITING_VERIFY;
        const isCollapsing = activeCollapsingPinId === pin.id;
        const visual = derivePinVisualState(pin);
        const identity = resolveAuthorIdentity(
          { author: pin.author ?? authorProfile?.name, 'x-author-avatar': pin.authorAvatar },
          authorProfile,
        );
        const screenPoint = { x: Math.round(layout.displayX), y: Math.round(layout.displayY) };
        const statusLabel = visual.status === 'needs-you'
          ? '等你拍板'
          : isWorking
            ? 'AI 处理中'
            : isAwaiting
              ? '待验收'
              : '草稿';
        return (
          <SharedLayoutSurface
            key={pin.id}
            as="button"
            type="button"
            layoutId={`miyoo-pin-surface-${pin.id}`}
            radius={PIN_SIZE}
            reduced={reduced}
            transition={reduced ? { duration: 0.06 } : { layout: SHARED_LAYOUT_SPRING }}
            className="unified-avatar-pin"
            data-testid="unified-avatar-pin"
            data-pin-id={pin.id}
            data-anchor-id={pin.anchorId}
            data-pin-placement={pin.placement}
            data-pin-lifecycle={pin.lifecycle}
            data-pin-visual={visual.mode}
            data-avatar-status={visual.status || undefined}
            data-pin-count={pin.unverifiedCount}
            data-pin-collapsing={isCollapsing ? 'true' : undefined}
            aria-label={`${pin.unverifiedCount} 条待处理修改（${statusLabel}）`}
            style={{
              left: `${Math.round(layout.displayX - PIN_SIZE / 2)}px`,
              top: `${Math.round(layout.displayY - PIN_SIZE / 2)}px`,
              ...(pin.agentColor ? { '--agent-color': pin.agentColor } : null),
            }}
            onLayoutAnimationComplete={isCollapsing ? () => setCollapsingPinId(cur => (cur === pin.id ? null : cur)) : undefined}
            onPointerEnter={() => {
              if (activeCollapsingPinId === pin.id) return;
              onHoverPin?.(pin, screenPoint, entry.anchorVisible);
            }}
            onPointerLeave={() => onLeavePin?.(pin, screenPoint)}
            onClick={event => {
              event.stopPropagation();
              setCollapsingPinId(null);
              onClickPin?.(pin, screenPoint, entry.anchorVisible);
            }}
          >
            {!isCollapsing && visual.status === 'working' && (
              <>
                <span className="unified-avatar-pin-ring" aria-hidden="true" />
                <span className="unified-avatar-pin-aurora" aria-hidden="true">
                  <AgentAuroraGlow active variant="toolbar" width={PIN_SIZE + 4} height={PIN_SIZE + 4} roundness={1} />
                </span>
              </>
            )}
            <motion.span
              className="unified-avatar-pin-avatar"
              layout={reduced ? undefined : 'position'}
              layoutAnchor={reduced ? undefined : { x: 0.5, y: 0.5 }}
              initial={isCollapsing && !reduced ? { opacity: 0 } : false}
              animate={{ opacity: 1 }}
              transition={reduced
                ? { duration: 0.06 }
                : { opacity: { delay: isCollapsing ? 0.08 : 0, duration: 0.14, ease: MOTION_EASE.out }, layout: SHARED_LAYOUT_SPRING }}
            >
              {visual.mode === 'avatar-ip' ? (
                <MiyooAvatar
                  size={20}
                  status={visual.status}
                  breathing={visual.status !== 'done'}
                  label="MiYoo AI"
                />
              ) : (
                <ReviewAvatar name={identity.name} avatar={identity.avatar} src={identity.src} size={24} />
              )}
            </motion.span>
            {!isCollapsing && pin.unverifiedCount > 1 && (
              <span className="unified-avatar-pin-badge" data-testid="unified-pin-badge">
                {pin.unverifiedCount}
              </span>
            )}
          </SharedLayoutSurface>
        );
      })}
      {freeCanvasDraft && resolvedFreeDraftPt && (
        <span
          className="canvas-screen-pin canvas-screen-pin-avatar"
          role="button"
          tabIndex={0}
          key={freeCanvasDraft.id}
          data-draft-pin=""
          aria-label="当前落点"
          data-testid="free-canvas-draft-pin"
          data-selected="true"
          data-hover-preview={freeCanvasDraft.hoverPreview ? 'true' : undefined}
          style={{ translate: `${resolvedFreeDraftPt.x}px ${resolvedFreeDraftPt.y}px` }}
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
      {resolvedParkedFree.map(({ entry, x, y }) => (
        <button
          key={entry.id}
          type="button"
          className="canvas-screen-pin canvas-screen-pin-avatar"
          aria-label="恢复未发送评论"
          data-testid="free-canvas-parked-pin"
          style={{ left: `${x}px`, top: `${y}px` }}
          onPointerEnter={() => onHoverFreeDraft?.(entry)}
          onPointerLeave={() => onLeaveFreeDraft?.(entry)}
          onPointerDown={event => {
            event.preventDefault();
            event.stopPropagation();
            onResumeFreeDraft?.(entry);
          }}
          onClick={event => {
            event.stopPropagation();
            onResumeFreeDraft?.(entry);
          }}
        >
          <ReviewAvatar name={currentIdentity.name} avatar={currentIdentity.avatar} src={currentIdentity.src} size={PIN_SIZE - 4} />
        </button>
      ))}
    </div>
  );
}

/**
 * 挂载至 `document.body` Portal 的实时投影统一头像钉层。
 */
export function UnifiedAvatarPinsPortal({
  visible = true,
  portal = true,
  area = null,
  bridges = null,
  pins = EMPTY,
  suppressedBoardIds = null,
  activePinId = null,
  expandedPinId = null,
  authorProfile = null,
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
    return (pins ?? EMPTY).filter(pin => (
      pin.hasPendingAsk
      || pin.placement === PIN_PLACEMENTS.CANVAS
      || pin.targetType === 'scene'
      || !pin.sceneId
      || !suppressedBoards.has(pin.sceneId)
    ));
  }, [pins, suppressedBoards]);

  const hasAnyPins = Boolean(filteredPins.length || freeCanvasDraft?.id || (parkedFreeDrafts?.length ?? 0) > 0);
  const [projected, setProjected] = useState(() => ({ points: new Map(), zoom: 1 }));
  const latestRef = useRef({ pins: filteredPins, area, bridges, freeCanvasDraft, parkedFreeDrafts });
  latestRef.current = { pins: filteredPins, area, bridges, freeCanvasDraft, parkedFreeDrafts };

  useLayoutEffect(() => {
    if (!visible || !hasAnyPins || typeof document === 'undefined') {
      setProjected(prev => (prev.points.size ? { points: new Map(), zoom: 1 } : prev));
      return undefined;
    }
    let lastSig = '';
    const syncedAnchors = new Map();
    const measure = () => {
      const {
        pins: curPins,
        area: curArea,
        bridges: curBridges,
        freeCanvasDraft: curFreeDraft,
        parkedFreeDrafts: curParkedFree,
      } = latestRef.current;
      syncUnifiedElementAnchors(curPins, curBridges, syncedAnchors);
      const plane = curArea?.current ?? document.querySelector('.canvas-plane');
      const nextPoints = new Map();
      const zoom = Number(plane?.style?.getPropertyValue('--miyoo-camera-zoom')) || 1;
      if (plane) {
        for (const pin of curPins) {
          const pt = projectUnifiedPinToScreen(pin, plane, curBridges);
          if (pt) nextPoints.set(pin.id, pt);
        }
        if (curFreeDraft?.id) {
          const pt = projectWorldPointToScreen(curFreeDraft.worldPoint, plane) ?? curFreeDraft.clientPoint ?? null;
          if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
            nextPoints.set(`free-draft:${curFreeDraft.id}`, { x: pt.x, y: pt.y, anchorVisible: true });
          }
        }
        for (const entry of curParkedFree ?? EMPTY) {
          if (!entry?.id) continue;
          const pt = projectWorldPointToScreen(entry.worldPoint, plane) ?? entry.clientPoint ?? null;
          if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
            nextPoints.set(`free-parked:${entry.id}`, { x: pt.x, y: pt.y, anchorVisible: true });
          }
        }
      }
      const sig = JSON.stringify([zoom, [...nextPoints.entries()]]);
      if (sig !== lastSig) {
        lastSig = sig;
        setProjected({ points: nextPoints, zoom });
      }
    };

    const scheduler = createEventDrivenPinScheduler(measure);
    measure();

    const unsubBridge = bridges?.subscribe?.(scheduler.schedule);
    const plane = area?.current ?? document.querySelector('.canvas-plane');
    const leftPanelEl = document.querySelector('#desktop-scenes');
    let mutObserver = null;
    if (plane && typeof MutationObserver === 'function') {
      mutObserver = new MutationObserver(scheduler.schedule);
      mutObserver.observe(plane, {
        attributes: true,
        attributeFilter: ['style', 'data-camera-moving', 'data-board-moving'],
      });
      if (leftPanelEl && leftPanelEl !== plane) {
        mutObserver.observe(leftPanelEl, {
          attributes: true,
          attributeFilter: ['inert', 'hidden', 'style'],
        });
      }
    }
    let resizeObserver = null;
    if (plane && typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(scheduler.schedule);
      resizeObserver.observe(plane);
      if (leftPanelEl && leftPanelEl !== plane) {
        resizeObserver.observe(leftPanelEl);
      }
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', scheduler.schedule, { passive: true });
    }
    return () => {
      scheduler.dispose();
      unsubBridge?.();
      mutObserver?.disconnect();
      resizeObserver?.disconnect();
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', scheduler.schedule);
      }
    };
  }, [visible, hasAnyPins, filteredPins, freeCanvasDraft, parkedFreeDrafts, area, bridges]);

  const themeSnapshot = useSyncExternalStore(
    themeStore ? themeStore.subscribe : () => () => {},
    themeStore ? themeStore.getSnapshot : () => ({ mode: 'light' }),
    () => ({ mode: 'light' }),
  );
  const themeMode = themeSnapshot?.mode === 'dark' ? 'dark' : 'light';

  if (!visible || !hasAnyPins || typeof document === 'undefined') return null;

  const stage = (
    <UnifiedAvatarPinStage
      pins={filteredPins}
      projectedPoints={projected.points}
      activePinId={activePinId}
      expandedPinId={expandedPinId}
      authorProfile={authorProfile}
      zoom={projected.zoom}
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

  if (!portal) return stage;

  return createPortal(
    <MiYooProvider theme={canvasTheme} mode={themeMode}>
      {stage}
    </MiYooProvider>,
    document.body,
  );
}

/**
 * 统一挂载至单一 `document.body` Portal + 单一 `LayoutGroup` + `layoutRoot` 的协作浮层容器。
 */
export function CompanionOverlayPortal({ id = 'miyoo-avatar-chat', children }) {
  const themeSnapshot = useSyncExternalStore(
    themeStore ? themeStore.subscribe : () => () => {},
    themeStore ? themeStore.getSnapshot : () => ({ mode: 'light' }),
    () => ({ mode: 'light' }),
  );
  const themeMode = themeSnapshot?.mode === 'dark' ? 'dark' : 'light';
  if (typeof document === 'undefined') return null;
  return createPortal(
    <MiYooProvider theme={canvasTheme} mode={themeMode}>
      <SharedLayoutOverlayRoot id={id} className="companion-overlay-root">
        {children}
      </SharedLayoutOverlayRoot>
    </MiYooProvider>,
    document.body,
  );
}
