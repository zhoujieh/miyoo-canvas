// @ts-check
import React, { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion, useMotionValue, useSpring } from 'motion/react';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { AgentBrandGlyph, AgentCursorPointer } from '../ui/icons';
import {
  expandAgentCursorTargets,
  resolveAgentCursorPosition,
  resolveElementWorldBox,
} from './agent-presence';
import { agentDisplayColor } from './agent-palette.mjs';
import { resolveAgentBrand } from './agent-target.mjs';
import { canvasAnchorStore } from '../canvas/canvas-anchor-store.mjs';
import { canvasCameraStore } from '../canvas/canvas-camera-store.mjs';
import { PIN_SIZE } from '../review/review-geometry.mjs';
import '../ui/agent-presence.css';

const CURSOR_SPRING = { stiffness: 190, damping: 26, mass: 0.75, restDelta: 0.25 };
const ROTATION_SPRING = { damping: 60, stiffness: 300, mass: 0.6 };
const SCALE_SPRING = { damping: 35, stiffness: 500 };
const ANCHOR_VIRTUAL_RADIUS = 28;

export const CURSOR_POINTER_ANGLE_OFFSET = 135;
export const WANDERING_ACTIONS = new Set(['editing', 'thinking', 'generating', 'queued']);
export const CURSOR_EMOTIONAL_PHRASES = Object.freeze([
  '马上安排', '精细打磨', '微调像素', '灵感来了', '认真雕琢', '打磨细节', '立刻搞定', '润色一下',
]);

export function pickCursorEmotionalPhrase(/** @type {any} */ previous = null, random = Math.random) {
  const pool = previous ? CURSOR_EMOTIONAL_PHRASES.filter(item => item !== previous) : CURSOR_EMOTIONAL_PHRASES;
  const list = pool.length ? pool : CURSOR_EMOTIONAL_PHRASES;
  return list[Math.max(0, Math.min(list.length - 1, Math.floor(random() * list.length)))];
}

export function pickCursorTitlePosition(/** @type {any} */ {
  candidates = [], width = 0, height = 0, viewportWidth = 1280, viewportHeight = 800, pins = [], gap = 4,
} = {}) {
  const inViewport = (/** @type {any} */ [x, y]) => x >= 0 && x + width <= viewportWidth && y >= 0 && y + height <= viewportHeight;
  const clearOfPins = (/** @type {any} */ [x, y]) => pins.every((/** @type {any} */ pin) =>
    x + width <= pin.left - gap || x >= pin.right + gap || y + height <= pin.top - gap || y >= pin.bottom + gap,
  );
  return candidates.find((/** @type {any} */ pos) => inViewport(pos) && clearOfPins(pos)) ?? candidates.find(inViewport) ?? candidates[0] ?? null;
}

/**
 * 推导协作光标的三级漫游目标区域：
 * 1. element：命中有效 DOM 元素框（w >= 16 && h >= 16）
 * 2. anchor：无元素框但有评论/点击锚点或画板比例坐标（以锚点为中心构造 ±28px 虚拟操作区并裁切在画板内）
 * 3. board：无元素也无锚点但有 boardId（在画板主体区域 22%~78% × 22%~72% 温和巡游）
 */
export function resolveAgentWanderRegion(/** @type {any} */ { agent, board, elementBox = null } = {}) {
  if (elementBox && elementBox.w >= 16 && elementBox.h >= 16) {
    return {
      mode: 'element',
      box: { x: elementBox.x, y: elementBox.y, w: elementBox.w, h: elementBox.h },
      key: `element:${agent?.boardId || board?.id || ''}:${agent?.itemId || ''}:${agent?.selector || ''}`,
      anchorPoint: [elementBox.x + elementBox.w * 0.5, elementBox.y + elementBox.h * 0.5],
    };
  }
  if (!board || !(board.w > 0) || !(board.h > 0)) return null;

  const hasAnchor = Boolean(agent?.anchor && Number.isFinite(agent.anchor.x) && Number.isFinite(agent.anchor.y));
  const hasBoardRatio = Boolean(agent?.boardId && Number.isFinite(agent.x) && Number.isFinite(agent.y));
  if (hasAnchor || hasBoardRatio) {
    const rx = hasAnchor ? agent.anchor.x : agent.x;
    const ry = hasAnchor ? agent.anchor.y : agent.y;
    const ax = Math.max(board.x, Math.min(board.x + board.w, board.x + rx * board.w));
    const ay = Math.max(board.y, Math.min(board.y + board.h, board.y + ry * board.h));
    const pad = Math.min(4, board.w * 0.05, board.h * 0.05);
    const x1 = Math.max(board.x + pad, ax - ANCHOR_VIRTUAL_RADIUS);
    const y1 = Math.max(board.y + pad, ay - ANCHOR_VIRTUAL_RADIUS);
    const x2 = Math.min(board.x + board.w - pad, ax + ANCHOR_VIRTUAL_RADIUS);
    const y2 = Math.min(board.y + board.h - pad, ay + ANCHOR_VIRTUAL_RADIUS);
    const w = x2 - x1;
    const h = y2 - y1;
    if (w >= 16 && h >= 16) {
      return {
        mode: 'anchor',
        box: { x: x1, y: y1, w, h },
        key: `anchor:${agent?.boardId || board.id}:${agent?.itemId || ''}:${Math.round(ax)}:${Math.round(ay)}`,
        anchorPoint: [ax, ay],
      };
    }
  }

  if (board.w >= 40 && board.h >= 40) {
    return {
      mode: 'board',
      box: {
        x: board.x + board.w * 0.22,
        y: board.y + board.h * 0.22,
        w: board.w * 0.56,
        h: board.h * 0.50,
      },
      key: `board:${agent?.boardId || board.id}:${agent?.itemId || ''}`,
      anchorPoint: [board.x + board.w * 0.5, board.y + board.h * 0.46],
    };
  }
  return null;
}

export function pickElementWanderPoint(/** @type {any} */ elementBox, /** @type {any} */ previousRatio = null, random = Math.random) {
  if (!elementBox || !(elementBox.w >= 16) || !(elementBox.h >= 16)) return null;
  const minX = 0.18;
  const maxX = 0.82;
  const minY = 0.22;
  const maxY = 0.78;
  let rx = minX + random() * (maxX - minX);
  let ry = minY + random() * (maxY - minY);
  if (previousRatio && Number.isFinite(previousRatio.rx) && Number.isFinite(previousRatio.ry)) {
    for (let i = 0; i < 6; i += 1) {
      if (Math.hypot(rx - previousRatio.rx, ry - previousRatio.ry) >= 0.18) break;
      rx = minX + random() * (maxX - minX);
      ry = minY + random() * (maxY - minY);
    }
  }
  return {
    rx,
    ry,
    x: elementBox.x + elementBox.w * rx,
    y: elementBox.y + elementBox.h * ry,
  };
}

export function pickWanderPoint(/** @type {any} */ region, /** @type {any} */ previousRatio = null, random = Math.random) {
  const box = region?.box;
  if (!box || !(box.w >= 16) || !(box.h >= 16)) return null;
  if (region.mode === 'element') {
    return pickElementWanderPoint(box, previousRatio, random);
  }
  const bounds = region.mode === 'anchor'
    ? { minX: 0.18, maxX: 0.82, minY: 0.32, maxY: 0.68, minStep: 0.16 }
    : { minX: 0.10, maxX: 0.90, minY: 0.10, maxY: 0.90, minStep: 0.22 };
  let rx = bounds.minX + random() * (bounds.maxX - bounds.minX);
  let ry = bounds.minY + random() * (bounds.maxY - bounds.minY);
  if (previousRatio && Number.isFinite(previousRatio.rx) && Number.isFinite(previousRatio.ry)) {
    for (let i = 0; i < 6; i += 1) {
      if (Math.hypot(rx - previousRatio.rx, ry - previousRatio.ry) >= bounds.minStep) break;
      rx = bounds.minX + random() * (bounds.maxX - bounds.minX);
      ry = bounds.minY + random() * (bounds.maxY - bounds.minY);
    }
  }
  return {
    rx,
    ry,
    x: box.x + box.w * rx,
    y: box.y + box.h * ry,
  };
}

/**
 * 严格还原 Magic UI SmoothCursor 全向转向算法：
 * 根据瞬时位移速度向量 (vx, vy) 计算前进方向角，校准指针 SVG 默认朝向（offset = 135°），
 * 并对 angleDiff 做 [-180, 180] 归一化后累加到 accumulatedRotation，避免跨 ±180° 抽搐。
 */
export function computeSmoothCursorRotation(/** @type {any} */ {
  vx, vy, previousAngle = 0, accumulatedRotation = 0, offset = CURSOR_POINTER_ANGLE_OFFSET, minSpeed = 12,
} = {}) {
  if (!Number.isFinite(vx) || !Number.isFinite(vy) || Math.hypot(vx, vy) < minSpeed) {
    return { moving: false, angle: previousAngle, accumulatedRotation };
  }
  const currentAngle = Math.atan2(vy, vx) * (180 / Math.PI) + offset;
  let angleDiff = currentAngle - previousAngle;
  while (angleDiff > 180) angleDiff -= 360;
  while (angleDiff < -180) angleDiff += 360;
  return { moving: true, angle: currentAngle, accumulatedRotation: accumulatedRotation + angleDiff };
}

/**
 * 漫游态下仅当目标标识真正切换时才把光标飞向新锚点，避免 280ms 轮询/心跳打断正在漫游的光标。
 */
export function shouldSnapCursorToTarget(/** @type {any} */ { prevTargetKey, nextTargetKey, isWandering = false } = {}) {
  if (!isWandering) return true;
  return prevTargetKey !== nextTargetKey;
}

function readReducedMotion() {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * 对同一画板内距离过近（< minDistance）的多枚光标进行确定性环形避让分散，
 * 避免同画板多任务或多会话光标完全叠死；孤立光标保持原始坐标不变。
 */
export function resolveCursorOverlapOffsets(
  /** @type {any} */ cursors = [],
  /** @type {any} */ { minDistance = 36, spreadRadius = 28 } = {},
) {
  const result = new Map();
  if (!Array.isArray(cursors) || !cursors.length) return result;
  const byBoard = new Map();
  for (const cursor of cursors) {
    if (!cursor?.key || !Number.isFinite(cursor.x) || !Number.isFinite(cursor.y)) continue;
    const bucketKey = cursor.boardId || '';
    const bucket = byBoard.get(bucketKey);
    if (bucket) bucket.push(cursor);
    else byBoard.set(bucketKey, [cursor]);
  }
  for (const bucket of byBoard.values()) {
    const visited = new Set();
    for (let i = 0; i < bucket.length; i += 1) {
      if (visited.has(i)) continue;
      const cluster = [i];
      visited.add(i);
      for (let c = 0; c < cluster.length; c += 1) {
        const cur = bucket[cluster[c]];
        for (let j = 0; j < bucket.length; j += 1) {
          if (visited.has(j)) continue;
          const other = bucket[j];
          if (Math.hypot(other.x - cur.x, other.y - cur.y) < minDistance) {
            visited.add(j);
            cluster.push(j);
          }
        }
      }
      if (cluster.length === 1) {
        const only = bucket[cluster[0]];
        result.set(only.key, [only.x, only.y]);
        continue;
      }
      const centerX = cluster.reduce((sum, idx) => sum + bucket[idx].x, 0) / cluster.length;
      const centerY = cluster.reduce((sum, idx) => sum + bucket[idx].y, 0) / cluster.length;
      const count = cluster.length;
      const radius = Math.max(spreadRadius, (count * minDistance) / (2 * Math.PI));
      const startAngle = -Math.PI / 2;
      for (let k = 0; k < count; k += 1) {
        const item = bucket[cluster[k]];
        const angle = startAngle + (2 * Math.PI * k) / count;
        result.set(item.key, [
          centerX + Math.cos(angle) * radius,
          centerY + Math.sin(angle) * radius,
        ]);
      }
    }
  }
  return result;
}

function projectScreenPinRects(/** @type {any} */ originNode, /** @type {any} */ cameraStore, /** @type {any} */ anchorStore) {
  if (!anchorStore?.projectVisiblePinPoints) return [];
  const plane = cameraStore?.getPlane?.() ?? originNode?.closest?.('.canvas-plane') ?? null;
  const planeRect = plane?.getBoundingClientRect?.() ?? { left: 0, top: 0 };
  const pts = anchorStore.projectVisiblePinPoints(cameraStore?.getSnapshot?.() ?? null, planeRect);
  const half = PIN_SIZE / 2;
  return pts.map((/** @type {any} */ pt) => ({
    left: pt.x - half, right: pt.x + half, top: pt.y - half, bottom: pt.y + half,
  }));
}

function placeAgentCursorTitle(/** @type {any} */ { pointerNode, originNode, titleNode, cameraStore, anchorStore }) {
  if (!pointerNode || !originNode || !titleNode) return;
  const cursor = pointerNode.getBoundingClientRect();
  const origin = originNode.getBoundingClientRect();
  const w = titleNode.offsetWidth, h = titleNode.offsetHeight, gap = 6;
  const pins = projectScreenPinRects(originNode, cameraStore, anchorStore);
  const candidates = [
    ...[cursor.top + 4, cursor.bottom - h, cursor.top + (cursor.height - h) / 2]
      .flatMap(py => [[cursor.right + gap, py], [cursor.left - w - gap, py]]),
    ...[cursor.left + 8, cursor.right - w, cursor.left + (cursor.width - w) / 2]
      .flatMap(px => [[px, cursor.bottom + gap], [px, cursor.top - h - gap]]),
  ];
  const position = pickCursorTitlePosition({
    candidates, width: w, height: h,
    viewportWidth: typeof innerWidth === 'number' ? innerWidth : 1280,
    viewportHeight: typeof innerHeight === 'number' ? innerHeight : 800,
    pins, gap,
  });
  titleNode.style.visibility = '';
  if (position) {
    const [tx, ty] = position;
    titleNode.style.translate = `${tx - origin.left}px ${ty - origin.top}px`;
  }
}

const AgentCursor = memo(function AgentCursor(/** @type {any} */ {
  id, targetKey: cursorTargetKey = null, name: _name, brand, color, action, label, x, y,
  wanderRegion = null, cameraStore = canvasCameraStore, anchorStore = canvasAnchorStore,
}) {
  const element = useRef(/** @type {any} */ (null));
  const pointer = useRef(/** @type {any} */ (null));
  const title = useRef(/** @type {any} */ (null));
  const [reduced, setReduced] = useState(readReducedMotion);
  const [rippleTick, setRippleTick] = useState(0);
  const [phrase, setPhrase] = useState(() => pickCursorEmotionalPhrase());

  const rawX = useMotionValue(x);
  const rawY = useMotionValue(y);
  const springX = useSpring(rawX, CURSOR_SPRING);
  const springY = useSpring(rawY, CURSOR_SPRING);
  const rawRotation = useMotionValue(0);
  const springRotation = useSpring(rawRotation, ROTATION_SPRING);
  const rawScale = useMotionValue(1);
  const springScale = useSpring(rawScale, SCALE_SPRING);
  const previousAngleRef = useRef(0);
  const accumulatedRotationRef = useRef(0);

  const isWandering = WANDERING_ACTIONS.has(action) && Boolean(wanderRegion?.box);
  const targetKey = wanderRegion?.key ?? `point:${Math.round(x)}:${Math.round(y)}`;
  const customLabel = typeof label === 'string' ? label.trim() : '';
  const captionText = customLabel || phrase;
  const wanderRegionRef = useRef(wanderRegion);
  wanderRegionRef.current = wanderRegion;
  const wanderRatioRef = useRef(/** @type {any} */ (null));
  const lastTargetKeyRef = useRef(/** @type {any} */ (null));
  const lastPhraseKeyRef = useRef(`${targetKey}:${action || ''}`);
  const reducedRef = useRef(reduced);
  reducedRef.current = reduced;

  useEffect(() => {
    const nextPhraseKey = `${targetKey}:${action || ''}`;
    if (lastPhraseKeyRef.current !== nextPhraseKey) {
      lastPhraseKeyRef.current = nextPhraseKey;
      setPhrase(prev => pickCursorEmotionalPhrase(prev));
    }
  }, [targetKey, action]);

  useEffect(() => {
    if (!isWandering || reduced || customLabel) return undefined;
    let timer = /** @type {any} */ (null);
    let cancelled = false;
    function schedulePhrase() {
      if (cancelled) return;
      const delayMs = 3200 + Math.round(Math.random() * 800);
      timer = setTimeout(() => {
        if (cancelled) return;
        setPhrase(prev => pickCursorEmotionalPhrase(prev));
        schedulePhrase();
      }, delayMs);
    }
    schedulePhrase();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [isWandering, reduced, customLabel, targetKey]);

  useEffect(() => {
    if (typeof matchMedia !== 'function') return undefined;
    const media = matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => setReduced(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);

  useLayoutEffect(() => {
    const node = element.current;
    if (!node) return undefined;
    let settleTimer = /** @type {any} */ (null);
    let rafId = /** @type {any} */ (null);
    const placeNow = () => placeAgentCursorTitle({
      pointerNode: pointer.current, originNode: element.current, titleNode: title.current, cameraStore, anchorStore,
    });
    const schedulePlace = () => {
      if (rafId !== null || typeof requestAnimationFrame !== 'function') return;
      let syncRan = false;
      const id = requestAnimationFrame(() => { syncRan = true; rafId = null; placeNow(); });
      rafId = syncRan ? null : id;
    };
    /** @type {any} */ (node).__schedulePlace = schedulePlace;
    const paint = (/** @type {any} */ nx, /** @type {any} */ ny) => {
      if (element.current !== node || !Number.isFinite(nx) || !Number.isFinite(ny)) return;
      node.style.setProperty('--agent-world-x', `${nx}px`);
      node.style.setProperty('--agent-world-y', `${ny}px`);
    };
    const updateMotion = () => {
      if (reducedRef.current) { rawRotation.jump(0); rawScale.jump(1); return; }
      const next = computeSmoothCursorRotation({
        vx: springX.getVelocity(), vy: springY.getVelocity(),
        previousAngle: previousAngleRef.current, accumulatedRotation: accumulatedRotationRef.current,
      });
      if (next.moving) {
        previousAngleRef.current = next.angle;
        accumulatedRotationRef.current = next.accumulatedRotation;
        rawRotation.set(next.accumulatedRotation);
        rawScale.set(0.94);
        if (settleTimer) clearTimeout(settleTimer);
        settleTimer = setTimeout(() => { settleTimer = null; rawScale.set(1); }, 150);
      }
    };
    paint(springX.get(), springY.get());
    placeNow();
    const unsubX = springX.on('change', nx => { paint(nx, springY.get()); updateMotion(); schedulePlace(); });
    const unsubY = springY.on('change', ny => { paint(springX.get(), ny); updateMotion(); schedulePlace(); });
    const unsubCam = cameraStore?.subscribe?.(schedulePlace);
    const unsubAnc = anchorStore?.subscribe?.(schedulePlace);
    const titleEl = title.current;
    const planeEl = cameraStore?.getPlane?.() ?? node.closest?.('.canvas-plane') ?? null;
    let lastTitleSize = titleEl ? `${titleEl.offsetWidth}x${titleEl.offsetHeight}` : '';
    let lastPlaneSize = planeEl ? `${planeEl.clientWidth}x${planeEl.clientHeight}` : '';
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
      const nextTitle = titleEl ? `${titleEl.offsetWidth}x${titleEl.offsetHeight}` : '';
      const nextPlane = planeEl ? `${planeEl.clientWidth}x${planeEl.clientHeight}` : '';
      if (nextTitle !== lastTitleSize || nextPlane !== lastPlaneSize) {
        lastTitleSize = nextTitle; lastPlaneSize = nextPlane;
        schedulePlace();
      }
    }) : null;
    if (ro && titleEl) ro.observe(titleEl);
    if (ro && planeEl) ro.observe(planeEl);
    if (typeof window !== 'undefined') window.addEventListener('resize', schedulePlace);
    return () => {
      delete /** @type {any} */ (node).__schedulePlace;
      if (rafId !== null) cancelAnimationFrame(rafId);
      unsubX(); unsubY(); unsubCam?.(); unsubAnc?.(); ro?.disconnect();
      if (typeof window !== 'undefined') window.removeEventListener('resize', schedulePlace);
      if (settleTimer) clearTimeout(settleTimer);
    };
  }, [springX, springY, rawRotation, rawScale, cameraStore, anchorStore]);

  useLayoutEffect(() => {
    const prevCaption = /** @type {any} */ (title.current)?.__lastCaption;
    if (title.current) /** @type {any} */ (title.current).__lastCaption = captionText;
    if (prevCaption !== undefined && prevCaption !== captionText) {
      /** @type {any} */ (element.current)?.__schedulePlace?.();
    }
  }, [captionText]);

  useLayoutEffect(() => {
    const shouldSnap = shouldSnapCursorToTarget({
      prevTargetKey: lastTargetKeyRef.current,
      nextTargetKey: targetKey,
      isWandering,
    });
    lastTargetKeyRef.current = targetKey;
    if (!shouldSnap) return;
    wanderRatioRef.current = null;
    if (reduced) {
      rawX.jump(x);
      rawY.jump(y);
      springX.jump(x);
      springY.jump(y);
      rawRotation.jump(0);
      rawScale.jump(1);
      previousAngleRef.current = 0;
      accumulatedRotationRef.current = 0;
      const node = element.current;
      if (node) {
        node.style.setProperty('--agent-world-x', `${x}px`);
        node.style.setProperty('--agent-world-y', `${y}px`);
      }
      return;
    }
    rawX.set(x);
    rawY.set(y);
  }, [x, y, targetKey, isWandering, reduced, rawX, rawY, springX, springY, rawRotation, rawScale]);

  useEffect(() => {
    if (!isWandering || reduced) {
      wanderRatioRef.current = null;
      return undefined;
    }
    let timer = /** @type {any} */ (null);
    let rippleTimer = /** @type {any} */ (null);
    let cancelled = false;
    function scheduleNext() {
      if (cancelled) return;
      const mode = wanderRegionRef.current?.mode;
      const delayMs = mode === 'board'
        ? 1250 + Math.round(Math.random() * 750)
        : 900 + Math.round(Math.random() * 600);
      timer = setTimeout(() => {
        if (cancelled) return;
        const next = pickWanderPoint(wanderRegionRef.current, wanderRatioRef.current);
        if (next) {
          wanderRatioRef.current = { rx: next.rx, ry: next.ry };
          rawX.set(next.x);
          rawY.set(next.y);
          if (rippleTimer) clearTimeout(rippleTimer);
          rippleTimer = setTimeout(() => {
            if (!cancelled) setRippleTick(tick => tick + 1);
          }, 320);
        }
        scheduleNext();
      }, delayMs);
    }
    scheduleNext();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      if (rippleTimer) clearTimeout(rippleTimer);
    };
  }, [isWandering, reduced, id, targetKey, rawX, rawY]);

  return (
    <div
      ref={element}
      className="agent-cursor"
      data-agent-cursor={id}
      data-target-key={cursorTargetKey || undefined}
      data-action={action}
      data-agent-brand={brand || 'fallback'}
      data-wander-mode={wanderRegion?.mode || undefined}
      style={/** @type {any} */ ({ '--agent-color': color })}
    >
      <motion.div
        className="agent-cursor-body"
        initial={reduced ? { opacity: 1 } : { opacity: 0, scale: 0.84 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.88 }}
        transition={{ duration: reduced ? 0.08 : 0.18, ease: /** @type {[number, number, number, number]} */ ([0.22, 1, 0.36, 1]) }}
      >
        {rippleTick > 0 && !reduced ? (
          <span key={rippleTick} className="agent-cursor-ripple" data-agent-ripple="" aria-hidden="true" />
        ) : null}
        <motion.span
          className="agent-pointer-wrap"
          style={reduced ? undefined : { rotate: springRotation, scale: springScale }}
        >
          <AgentCursorPointer size={22} ref={pointer} className="agent-pointer" />
        </motion.span>
        <span className="agent-cursor-title" ref={title}>
          {brand
            ? <span className="agent-cursor-brand" aria-hidden="true"><AgentBrandGlyph brand={brand} size={13} /></span>
            : <i className="agent-status-dot" />}
          <span className="agent-cursor-phrase" data-agent-cursor-phrase="">{captionText}</span>
        </span>
      </motion.div>
    </div>
  );
});

function closeEnough(/** @type {any} */ a, /** @type {any} */ b, epsilon = 0.5) {
  if (a === b) return true;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return Math.abs(a - b) <= epsilon;
}

function boxesEqual(/** @type {any} */ prev, /** @type {any} */ next) {
  const prevKeys = Object.keys(prev);
  const nextKeys = Object.keys(next);
  if (prevKeys.length !== nextKeys.length) return false;
  for (const id of nextKeys) {
    const a = prev[id];
    const b = next[id];
    if (!a || !b) return false;
    if (
      a.active !== b.active
      || a.color !== b.color
      || a.boardId !== b.boardId
      || a.itemId !== b.itemId
      || a.selector !== b.selector
      || !closeEnough(a.box?.x, b.box?.x)
      || !closeEnough(a.box?.y, b.box?.y)
      || !closeEnough(a.box?.w, b.box?.w)
      || !closeEnough(a.box?.h, b.box?.h)
      || !closeEnough(a.box?.borderRadius, b.box?.borderRadius)
    ) {
      return false;
    }
  }
  return true;
}

export function useAgentElementBoxes(/** @type {any} */ { agents = [], scene, bridges, planeRef }) {
  const [boxes, setBoxes] = useState(/** @type {Record<string, any>} */ ({}));
  const boards = useMemo(() => new Map((scene?.boards ?? []).map((/** @type {any} */ board) => [board.id, board])), [scene?.boards]);
  const [bridgeTick, setBridgeTick] = useState(0);

  useEffect(() => {
    if (!bridges?.subscribe) return;
    return bridges.subscribe(() => setBridgeTick(v => v + 1));
  }, [bridges]);

  const activeTargets = useMemo(() => expandAgentCursorTargets(agents).filter(agent =>
    agent?.agentId && agent.boardId && agent.selector && agent.action !== 'done' && agent.action !== 'idle' && boards.has(agent.boardId)),
    [agents, boards]);

  useEffect(() => {
    if (!activeTargets.length || !bridges) {
      setBoxes(prev => {
        const keys = Object.keys(prev);
        if (!keys.length || keys.every(k => !prev[k].active)) return prev;
        const next = /** @type {Record<string, any>} */ ({});
        for (const k of keys) next[k] = { ...prev[k], active: false };
        return next;
      });
      return;
    }
    let cancelled = false;
    let inFlight = false;
    async function measureAll() {
      if (inFlight || cancelled) return;
      inFlight = true;
      try {
        const entries = await Promise.all(activeTargets.map(async agent => {
          const boxKey = agent.cursorKey ?? agent.agentId;
          const frame = bridges.get?.(agent.boardId);
          const board = boards.get(agent.boardId);
          if (!frame?.ready || !board) return [boxKey, null];
          const measured = await frame.request(BRIDGE_COMMANDS.MEASURE_ELEMENT, {
            selector: agent.selector,
            ...(agent.route ? { route: agent.route } : {}),
          }).catch((/** @type {unknown} */ err) => {
            console.debug?.('[agent-cursors] 测量元素失败', err);
            return null;
          });
          if (!measured?.rect || !measured?.viewport) return [boxKey, null];
          const plane = planeRef?.current ?? null;
          const contentNode = plane?.querySelector?.(`[data-board="${CSS.escape(agent.boardId)}"] .device-content`) ?? null;
          const box = resolveElementWorldBox({
            rect: measured.rect,
            viewport: measured.viewport,
            board,
            plane,
            contentNode,
            borderRadius: measured.borderRadius,
          });
          return [boxKey, box ? {
            agentId: agent.agentId,
            cursorKey: boxKey,
            color: agentDisplayColor(agent),
            boardId: agent.boardId,
            itemId: agent.itemId,
            selector: agent.selector,
            box,
            active: true,
          } : null];
        }));
        if (cancelled) return;
        setBoxes(prev => {
          const next = /** @type {Record<string, any>} */ ({});
          const activeIds = new Set();
          for (const [id, value] of entries) {
            if (value) {
              next[id] = value;
              activeIds.add(id);
            }
          }
          for (const [id, old] of Object.entries(prev)) {
            if (!activeIds.has(id) && old?.box) {
              next[id] = { ...old, active: false };
            }
          }
          return boxesEqual(prev, next) ? prev : next;
        });
      } finally {
        inFlight = false;
      }
    }
    void measureAll();
    const timer = setInterval(() => { void measureAll(); }, 280);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [activeTargets, bridges, boards, planeRef, bridgeTick]);

  return boxes;
}

export function AgentCursorsLayer(/** @type {any} */ {
  agents, scene, elementBoxes: elementBoxesProp = undefined, bridges = null, planeRef = null,
  cameraStore = canvasCameraStore, anchorStore = canvasAnchorStore,
}) {
  const internalBoxes = useAgentElementBoxes({
    agents: elementBoxesProp === undefined && bridges ? agents : [],
    scene,
    bridges,
    planeRef,
  });
  const elementBoxes = elementBoxesProp ?? internalBoxes;
  const boards = useMemo(() => new Map(scene.boards.map((/** @type {any} */ board) => [board.id, board])), [scene.boards]);
  const expanded = useMemo(() => expandAgentCursorTargets(agents), [agents]);
  if (!expanded.length) return null;
  const resolvedItems = [];
  for (const agent of expanded) {
    const cursorKey = agent.cursorKey ?? agent.agentId;
    const board = boards.get(agent.boardId);
    const boxEntry = elementBoxes?.[cursorKey] ?? elementBoxes?.[agent.agentId] ?? null;
    const activeBox = boxEntry?.active ? boxEntry.box : null;
    const point = resolveAgentCursorPosition({
      agent,
      scene,
      board,
      elementBox: boxEntry?.box ?? null,
    });
    if (!point) continue;
    const wanderRegion = resolveAgentWanderRegion({
      agent,
      board,
      elementBox: activeBox,
    });
    resolvedItems.push({ agent, cursorKey, board, point, wanderRegion });
  }
  if (!resolvedItems.length) return null;
  const spreadPoints = resolveCursorOverlapOffsets(
    resolvedItems.map(item => ({
      key: item.cursorKey,
      boardId: item.agent.boardId || '',
      x: item.point[0],
      y: item.point[1],
    })),
  );
  return (
    <div className="agent-cursors-layer" aria-hidden="true">
      <AnimatePresence initial={false}>
        {resolvedItems.map((/** @type {any} */ { agent, cursorKey, point, wanderRegion }) => {
          const finalPoint = spreadPoints.get(cursorKey) ?? point;
          const brand = agent.brand ?? resolveAgentBrand(agent).brand;
          const displayName = agent.displayName || agent.brandLabel || agent.name;
          return (
            <AgentCursor
              key={cursorKey}
              id={agent.agentId}
              targetKey={agent.targetKey}
              name={displayName}
              brand={brand}
              color={agentDisplayColor(agent)}
              action={agent.action}
              label={agent.label}
              x={finalPoint[0]}
              y={finalPoint[1]}
              wanderRegion={wanderRegion}
              cameraStore={cameraStore}
              anchorStore={anchorStore}
            />
          );
        })}
      </AnimatePresence>
    </div>
  );
}
