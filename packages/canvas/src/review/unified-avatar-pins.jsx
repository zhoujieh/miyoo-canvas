import React, { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { MiYooProvider, Text, canvasTheme } from '../ui/controls';
import { Glyph } from '../ui/icons';
import { MotionList } from '../ui/motion';
import { themeStore } from '../workspace/theme.mjs';
import { clearDeletedStylePreview, lookupBoard, mountedFrames } from '../inspector/draft-playback.mjs';
import { resolveAuthorIdentity } from './review-author.mjs';
import { ReviewAvatar } from './review-author-popover';
import { PIN_SIZE, resolveDensePinLayouts } from './review-geometry.mjs';
import { PIN_LIFECYCLES, PIN_PLACEMENTS } from './unified-avatar-pin-model.mjs';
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
 * 「按住对比改前」样式瞬时回放：
 * - active=true（onPointerDown）：临时向内桥写入 `before` 样式值；
 * - active=false（onPointerUp/Leave/Cancel）：立即发送 `null` 撤除临时规则恢复真代码渲染。
 */
export function applyHoldCompareStyle({ bridges, boards, item, active }) {
  if (!bridges || !item || item.kind !== 'style' || !item.sceneId || !item.selector || !item.prop) return false;
  if (!active) {
    clearDeletedStylePreview({ bridges, boards, item });
    return true;
  }
  const isShared = (item.scopeMode === 'rule' || item.scopeMode === 'fallback')
    && Boolean(item.ruleSelector || item.fallbackSignature);
  const sharedPayload = isShared ? {
    ...(item.ruleSelector ? { ruleSelector: item.ruleSelector } : {}),
    ...(item.fallbackSignature ? { fallbackSignature: item.fallbackSignature } : {}),
  } : {};
  const targetRoute = item.route || '/';
  let sent = false;
  for (const frame of mountedFrames(bridges, item.sceneId)) {
    if ((frame.state?.route || '/') !== targetRoute) continue;
    frame.request?.(BRIDGE_COMMANDS.APPLY_STYLES, {
      selector: item.selector,
      route: frame.state?.route ?? item.route,
      patch: { [item.prop]: item.before ?? null },
      ...sharedPayload,
      highlightShared: false,
    }).catch(() => {});
    sent = true;
  }
  if (isShared) {
    const originBoard = lookupBoard(boards, item.sceneId);
    const serviceId = item.serviceId ?? originBoard?.source?.service ?? null;
    for (const [bId, bFrame] of bridges.entries()) {
      if (bId === item.sceneId || !bFrame?.ready) continue;
      const bBoard = lookupBoard(boards, bId);
      if ((bBoard?.source?.service ?? null) !== serviceId) continue;
      bFrame.request(BRIDGE_COMMANDS.APPLY_STYLES, {
        selector: item.selector,
        route: bFrame.state.route,
        patch: { [item.prop]: item.before ?? null },
        ...sharedPayload,
        highlightShared: false,
      }).catch(() => {});
    }
  }
  return sent;
}

function projectUnifiedPinToScreen(pin, area, bridges) {
  if (!pin || !area || !pin.sceneId) return null;
  const esc = CSS.escape(pin.sceneId);

  if (pin.placement === PIN_PLACEMENTS.SECTION) {
    const titleCapsule = area.querySelector(`[data-section="${esc}"] .section-title-capsule`);
    const rect = titleCapsule?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    return { x: Math.round(rect.right + 16), y: Math.round(rect.top + rect.height / 2), anchorVisible: true };
  }

  if (pin.placement === PIN_PLACEMENTS.BOARD) {
    const heading = area.querySelector(`[data-board="${esc}"] .board-heading`)
      ?? area.querySelector(`[data-board="${esc}"] .board-surface`);
    const rect = heading?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    return { x: Math.round(rect.right - 16), y: Math.round(rect.top + 14), anchorVisible: true };
  }

  // 元素级：优先读内桥投影点，未命中时退化到画板外壳右上角（并标记 anchorVisible: false 以供点击触发 RESTORE_ANCHOR_V2）
  const content = area.querySelector(`[data-board="${esc}"] .device-stack-layer[data-stack-top="true"] .device-layer-body`)
    ?? area.querySelector(`[data-board="${esc}"] .device-content`);
  const rect = content?.getBoundingClientRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;

  const bridge = bridges?.get?.(pin.sceneId);
  const currentRoute = bridge?.state?.route ?? null;
  const routeMatches = !pin.route || !currentRoute || pin.route === currentRoute;
  const noteId = pin.annotationIds?.[0] ?? null;
  const anchored = noteId ? bridge?.anchorPoints?.[noteId] : null;

  if (routeMatches && anchored && Number.isFinite(anchored.x) && Number.isFinite(anchored.y) && anchored.width > 0 && anchored.height > 0) {
    const x = rect.left + (anchored.x / anchored.width) * rect.width;
    const y = rect.top + (anchored.y / anchored.height) * rect.height;
    return { x: Math.round(x), y: Math.round(y), anchorVisible: true };
  }

  if (routeMatches && pin.point && Number.isFinite(pin.point.x) && Number.isFinite(pin.point.y)) {
    const x = rect.left + Math.max(0, Math.min(1, pin.point.x)) * rect.width;
    const y = rect.top + Math.max(0, Math.min(1, pin.point.y)) * rect.height;
    return { x: Math.round(x), y: Math.round(y), anchorVisible: true };
  }

  // 页面未命中该锚点（例如位于二级页或未打开弹窗）：落画板右上角外壳处提醒，点击触发 RESTORE_ANCHOR_V2
  return { x: Math.round(rect.right - 16), y: Math.round(rect.top - 14), anchorVisible: false };
}

/**
 * 统一头像钉静态/Portal 渲染层（支持 SSR 渲染与屏幕像素级定位 + 扇形避让 + 生命周期动效）。
 */
export function UnifiedAvatarPinStage({
  pins = EMPTY,
  projectedPoints = null,
  activePinId = null,
  authorProfile = null,
  zoom = 1,
  onHoverPin = null,
  onClickPin = null,
}) {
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

  if (!layouts.length) return null;

  return (
    <div className="unified-pin-layer" data-testid="unified-avatar-pin-layer" aria-label="统一协作头像钉">
      <MotionList
        items={layouts}
        itemKey={layout => layout.key}
        motion="pin"
        renderItem={layout => {
          const entry = layout.lead;
          const pin = entry?.pin;
          if (!pin) return null;
          const isWorking = pin.lifecycle === PIN_LIFECYCLES.WORKING;
          const isAwaiting = pin.lifecycle === PIN_LIFECYCLES.AWAITING_VERIFY;
          const identity = resolveAuthorIdentity(
            { author: pin.author ?? authorProfile?.name, 'x-author-avatar': pin.authorAvatar },
            authorProfile,
          );
          const screenPoint = { x: Math.round(layout.displayX), y: Math.round(layout.displayY) };
          return (
            <button
              key={layout.key}
              type="button"
              className="unified-avatar-pin"
              data-testid="unified-avatar-pin"
              data-pin-id={pin.id}
              data-anchor-id={pin.anchorId}
              data-pin-placement={pin.placement}
              data-pin-lifecycle={pin.lifecycle}
              data-pin-count={pin.unverifiedCount}
              aria-label={`${pin.unverifiedCount} 条待处理修改（${isWorking ? 'AI 处理中' : isAwaiting ? '待验收' : '草稿'}）`}
              style={{
                transform: `translate3d(${Math.round(layout.displayX - PIN_SIZE / 2)}px, ${Math.round(layout.displayY - PIN_SIZE / 2)}px, 0)`,
                ...(pin.agentColor ? { '--agent-color': pin.agentColor } : null),
              }}
              onPointerEnter={() => onHoverPin?.(pin, screenPoint, entry.anchorVisible)}
              onClick={event => {
                event.stopPropagation();
                onClickPin?.(pin, screenPoint, entry.anchorVisible);
              }}
            >
              {isWorking && <span className="unified-avatar-pin-ring" aria-hidden="true" />}
              {pin.kinds?.includes('comment') ? (
                <ReviewAvatar name={identity.name} avatar={identity.avatar} src={identity.src} size={24} />
              ) : (
                <Glyph name={pin.kinds?.includes('style') ? 'SlidersHorizontal' : 'Sparkles'} size={14} />
              )}
              {(pin.unverifiedCount > 1 || isAwaiting) && (
                <span className="unified-avatar-pin-badge" data-testid="unified-pin-badge">
                  {pin.unverifiedCount > 1 ? pin.unverifiedCount : '✓'}
                </span>
              )}
            </button>
          );
        }}
      />
    </div>
  );
}

/**
 * 挂载至 `document.body` Portal 的实时投影统一头像钉层。
 */
export function UnifiedAvatarPinsPortal({
  visible = true,
  area = null,
  bridges = null,
  pins = EMPTY,
  activePinId = null,
  authorProfile = null,
  onHoverPin = null,
  onClickPin = null,
}) {
  const [projected, setProjected] = useState(() => ({ points: new Map(), zoom: 1 }));
  const latestRef = useRef({ pins, area, bridges });
  latestRef.current = { pins, area, bridges };

  useLayoutEffect(() => {
    if (!visible || !pins.length || typeof document === 'undefined') {
      setProjected(prev => (prev.points.size ? { points: new Map(), zoom: 1 } : prev));
      return undefined;
    }
    let rafId = 0;
    let lastSig = '';
    const measure = () => {
      const { pins: curPins, area: curArea, bridges: curBridges } = latestRef.current;
      const plane = curArea?.current ?? document.querySelector('.canvas-plane');
      const nextPoints = new Map();
      const zoom = Number(plane?.style?.getPropertyValue('--miyoo-camera-zoom')) || 1;
      if (plane) {
        for (const pin of curPins) {
          const pt = projectUnifiedPinToScreen(pin, plane, curBridges);
          if (pt) nextPoints.set(pin.id, pt);
        }
      }
      const sig = JSON.stringify([zoom, [...nextPoints.entries()]]);
      if (sig !== lastSig) {
        lastSig = sig;
        setProjected({ points: nextPoints, zoom });
      }
      rafId = requestAnimationFrame(measure);
    };
    measure();
    return () => cancelAnimationFrame(rafId);
  }, [visible, pins.length]);

  const themeSnapshot = useSyncExternalStore(
    themeStore ? themeStore.subscribe : () => () => {},
    themeStore ? themeStore.getSnapshot : () => ({ mode: 'light' }),
    () => ({ mode: 'light' }),
  );
  const themeMode = themeSnapshot?.mode === 'dark' ? 'dark' : 'light';

  if (!visible || !pins.length || typeof document === 'undefined') return null;

  return createPortal(
    <MiYooProvider theme={canvasTheme} mode={themeMode}>
      <UnifiedAvatarPinStage
        pins={pins}
        projectedPoints={projected.points}
        activePinId={activePinId}
        authorProfile={authorProfile}
        zoom={projected.zoom}
        onHoverPin={onHoverPin}
        onClickPin={onClickPin}
      />
    </MiYooProvider>,
    document.body,
  );
}

/**
 * 评论/指令条目「按住对比改前」落点小图浮层（松手即退）。
 */
export function HoldCompareOverlay({ activeCompare = null }) {
  if (!activeCompare || !activeCompare.imageUrl || typeof document === 'undefined') return null;
  return createPortal(
    <div className="unified-pin-compare-overlay" data-testid="unified-hold-compare-overlay" role="status">
      <Text type="caption" weight="semibold">改前对比（松手恢复真页面）</Text>
      <img className="unified-pin-compare-img" src={activeCompare.imageUrl} alt="改前快照对比" />
    </div>,
    document.body,
  );
}
