// @ts-check
import React, { useLayoutEffect, useRef, useState } from 'react';
import { animate } from 'motion/mini';
import { animate as animateMotionValue, AnimatePresence, LayoutGroup, motion, useMotionValue, useReducedMotion, useSpring, useTransform } from 'motion/react';
import { BOARD_SWAP_SPRING, createWorldSpringController } from './spring-world.mjs';
import './motion.css';

/** @public */
export {
  SETTINGS_MOTION_SPEC,
  SettingsCategoryStage,
} from './settings-stack.jsx';
/** @public */
export { animateMotionValue, AnimatePresence, BOARD_SWAP_SPRING, createWorldSpringController, LayoutGroup, motion, useMotionValue, useReducedMotion, useSpring, useTransform };

export const SHARED_LAYOUT_SPRING = {
  type: 'spring',
  stiffness: 380,
  damping: 32,
  mass: 0.8,
};

/**
 * Motion 官方共享布局表面原语（统一在 ui/motion 内管理内联 borderRadius 以支持 FLIP 反缩放校正）。
 */
/** @public */
export function SharedLayoutSurface(/** @type {any} */ {
  as = 'div',
  layoutId,
  radius,
  transition,
  reduced = false,
  style,
  children,
  ...props
}) {
  const Component = as === 'button' ? motion.button : motion.div;
  const resolvedStyle = radius !== undefined ? { ...style, borderRadius: radius } : style;
  const resolvedTransition = transition ?? (reduced
    ? { duration: MOTION_DURATION.reduced }
    : { layout: SHARED_LAYOUT_SPRING });
  return (
    <Component
      layoutId={reduced ? undefined : layoutId}
      transition={resolvedTransition}
      style={resolvedStyle}
      {...props}
    >
      {children}
    </Component>
  );
}

/**
 * 统一 fixed 浮层共享布局根（LayoutGroup + layoutRoot），供单 Portal 内跨态一对一 layoutId 交棒。
 */
/** @public */
export function SharedLayoutOverlayRoot(/** @type {any} */ { id, className, children }) {
  return (
    <LayoutGroup id={id}>
      <motion.div layoutRoot className={className}>
        {children}
      </motion.div>
    </LayoutGroup>
  );
}

export const MOTION_DURATION = /** @type {Record<string, any>} */ ({
  fast: 0.12,
  base: 0.18,
  slow: 0.28,
  exit: 0.12,
  reduced: 0.06,
});

export const MOTION_EASE = {
  out: /** @type {[number, number, number, number]} */ ([0.2, 0.8, 0.2, 1]),
  in: /** @type {[number, number, number, number]} */ ([0.4, 0, 1, 1]),
  inOut: /** @type {[number, number, number, number]} */ ([0.4, 0, 0.2, 1]),
};

export const MOTION_PRESETS = {
  dialog: { from: { y: 20, scale: 0.985 }, to: { y: 0, scale: 1 } },
  drawerEnd: { from: { x: '100%' }, to: { x: '0%' } },
  drawerStart: { from: { x: '-110%' }, to: { x: '0%' } },
  panelLeft: { from: { x: '-110%' }, to: { x: '0%' } },
  panelRight: { from: { x: 8 }, to: { x: 0 } },
  panelFloating: { from: { y: 6, scale: 0.98 }, to: { y: 0, scale: 1 } },
  sheet: { from: { x: 8, scale: 0.98 }, to: { x: 0, scale: 1 } },
  menuAbove: { from: { y: 6, scale: 0.96 }, to: { y: 0, scale: 1 } },
  menuAboveStart: { from: { y: 6, scale: 0.96 }, to: { y: 0, scale: 1 } },
  menuStart: { from: { x: 6, scale: 0.96 }, to: { x: 0, scale: 1 } },
  menuBelow: { from: { y: -6, scale: 0.96 }, to: { y: 0, scale: 1 } },
  tooltip: { from: { y: 2, scale: 0.98 }, to: { y: 0, scale: 1 } },
};

/**
 * 统一浮层/面板入退场过渡：入场首帧 opacity: 1 直出、仅位移/微缩（180ms ease-out），
 * 退场同步淡出（120ms ease-in）；减敏模式关闭位移与微缩，退化为短淡入淡出。
 */
export function getOverlayTransition(/** @type {any} */ open, /** @type {any} */ { reduced = false, pace = 'base' } = {}) {
  if (reduced) {
    return { duration: MOTION_DURATION.reduced, ease: open ? MOTION_EASE.out : MOTION_EASE.in };
  }
  if (open) {
    return {
      default: { duration: MOTION_DURATION[pace] ?? MOTION_DURATION.base, ease: MOTION_EASE.out },
      opacity: { duration: 0 },
    };
  }
  return { duration: MOTION_DURATION.exit, ease: MOTION_EASE.in };
}

/**
 * 生成由 ui/motion 接管的面板 motion.* props（不抢定位 translate 与拖拽改宽）。
 */
export function getPanelMotionProps(/** @type {any} */ open, /** @type {any} */ { reduced = false, preset = MOTION_PRESETS.panelRight, pace = 'base' } = {}) {
  const enter = { opacity: 1, ...preset.to };
  const exit = reduced ? { opacity: 0, ...preset.to } : { opacity: 0, ...preset.from };
  return {
    initial: false,
    animate: open ? enter : exit,
    transition: getOverlayTransition(open, { reduced, pace }),
  };
}

/**
 * 受 ui/motion 统一托管入退场的桌面面板容器（首帧 opacity: 1，不抢定位 translate 与拖拽改宽）。
 */
export function MotionPanel(/** @type {any} */ { panelRef, visible, preset = MOTION_PRESETS.panelRight, pace = 'base', children, ...props }) {
  const reduced = Boolean(useReducedMotion());
  const panelMotion = getPanelMotionProps(visible, { reduced, preset, pace });
  return <motion.div ref={panelRef} data-motion-managed="" inert={!visible} {...panelMotion} {...props}>
    {children}
  </motion.div>;
}

export const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const token = (/** @type {any} */ element, /** @type {any} */ name) => getComputedStyle(element).getPropertyValue('--' + name).trim();
const milliseconds = (/** @type {any} */ element, /** @type {any} */ name) => {
  const time = token(element, 'motion-' + name);
  return parseFloat(time) * (time.endsWith('ms') ? 1 : 1000);
};

// Mini 只管理显式交给它的属性。stop 将中间值写回，反向时无需还原起点。
const Showing = React.createContext(true);
function play(/** @type {any} */ node, /** @type {any} */ target, pace = 'base') {
  const duration = milliseconds(node, pace) / 1000;
  const ease = /** @type {[number, number, number, number]} */ (token(node, 'ease-out').match(/-?[.\d]+/g)?.map(Number) ?? [0.2, 0.8, 0.2, 1]);
  return animate(node, target, { duration, ease });
}

export function Presence(/** @type {any} */ { show, as: Element = 'div', motion = 'fade', initial = true, ref: forwardedRef, children, ...props }) {
  const node = useRef(/** @type {any} */ (null));
  const lastChildren = useRef(children);
  const mini = ['anchor', 'fade', 'fast', 'notice'].includes(motion);
  useLayoutEffect(() => { if (show) lastChildren.current = children; }, [show, children]);
  const [present, setPresent] = useState(show);
  if (show && !present) setPresent(true);
  useLayoutEffect(() => {
    const el = node.current;
    if (!present || !el) return;
    if (!mini) {
      if (show) return;
      const timer = setTimeout(() => setPresent(false), milliseconds(el, motion === 'content' && !reducedMotion() ? 'base' : 'exit'));
      return () => clearTimeout(timer);
    }
    const first = !el.style.opacity;
    if (first && show && el.dataset.motionInitial === 'false') {
      el.style.opacity = '1';
      return;
    }
    const isGlassSurface = el.classList.contains('ui-glass')
      || motion === 'anchor'
      || Boolean(el.querySelector?.('.ui-glass, .workspace-pill'));
    const fast = reducedMotion() || motion === 'fast' || !show;
    if (show && isGlassSurface) {
      el.style.opacity = '1';
      if (reducedMotion()) {
        el.style.transform = '';
        return;
      }
      if (motion === 'notice') {
        if (first) el.style.transform = 'translateY(-8px)';
        const animation = play(el, { transform: 'translateY(0px)' }, 'base');
        return () => animation.stop();
      }
      if (motion === 'fast') {
        if (first) el.style.transform = 'scale(0.96)';
        const animation = play(el, { transform: 'scale(1)' }, 'fast');
        return () => animation.stop();
      }
      return;
    }
    if (first) el.style.opacity = '0';
    /** @type {Record<string, any>} */
    const target = { opacity: show ? 1 : 0 };
    if (motion === 'notice' && !reducedMotion()) {
      if (first) el.style.transform = 'translateY(-8px)';
      target.transform = show ? 'translateY(0px)' : 'translateY(-8px)';
    }
    const animation = play(el, target, fast ? 'fast' : 'base');
    let current = true;
    if (!show) animation.then(() => { if (current) setPresent(false); });
    return () => { current = false; animation.stop(); };
  }, [show, present, motion, mini]);
  if (!present) return null;
  const content = show ? children : lastChildren.current;
  return <Element ref={(/** @type {any} */ el) => { node.current = el; if (typeof forwardedRef === 'function') forwardedRef(el); else if (forwardedRef && typeof forwardedRef === 'object') forwardedRef.current = el; }} data-motion-presence={motion} data-motion-mini={mini || undefined}
    data-motion-initial={initial ? undefined : false} data-motion-exit={!show || undefined}
    inert={!show || undefined} {...props}>
    {motion === 'anchor' ? <Showing.Provider value={show}>{content}</Showing.Provider> : content}
  </Element>;
}

// 固定内层排版宽度，只改变同一个磨砂外框的裁剪边界。输入与焦点不等动画结束。
export function ExpandingSurface(/** @type {any} */ { width, capsule, preview, onMeasure, children, ...props }) {
  const outer = useRef(/** @type {any} */ (null));
  const inner = useRef(/** @type {any} */ (null));
  const showing = React.useContext(Showing);
  useLayoutEffect(() => {
    const node = outer.current;
    const body = inner.current;
    /** @type {any} */ let animation;
    /** @type {any} */ let previous;
    const resize = (/** @type {any} */ height) => {
      if (height === previous) return;
      previous = height;
      // 定位和外框动画共享内层的一次测量，不再从动画写入后的页面同步读第二遍。
      if (showing) onMeasure?.(height);
      animation?.stop();
      const radius = token(node, capsule ? 'rounded-capsule' : 'rounded-lg');
      const target = {
        width: (showing ? width : 0) + 'px',
        height: (showing ? height : 28) + 'px',
        borderRadius: radius,
      };
      if (reducedMotion()) Object.assign(node.style, target);
      else {
        // 胶囊令牌远大于实际高度，按可见半径插值，结束后恢复令牌。
        const from = Math.min(parseFloat(getComputedStyle(node).borderTopLeftRadius), node.offsetHeight / 2);
        const to = Math.min(parseFloat(radius), parseFloat(target.height) / 2);
        const current = play(node, { ...target, borderRadius: [from + 'px', to + 'px'] },
          !showing || preview ? 'fast' : 'base');
        animation = current;
        current.then(() => { if (current === animation) node.style.borderRadius = radius; });
      }
    };
    resize(body.offsetHeight);
    const observer = new ResizeObserver((/** @type {any} */ [entry]) =>
      resize(Math.round(entry.borderBoxSize?.[0]?.blockSize ?? body.offsetHeight)));
    observer.observe(body, { box: 'border-box' });
    return () => { observer.disconnect(); animation?.stop(); animation = null; };
  }, [showing, width, capsule, preview, onMeasure]);
  return <div ref={outer} data-motion-surface="" {...props}>
    <div ref={inner} style={{ width, maxHeight: 'inherit' }}>{children}</div>
  </div>;
}

/**
 * 使用 motion 原生 animate 平滑过渡输入条（如回复框）单行/多行形变与圆角变化。
 */
export function useSurfaceShapeMotion(/** @type {any} */ ref, /** @type {any} */ { isMultiline = false, expandedRadius = '16px', collapsedToken = 'rounded-capsule', enabled = true } = {}) {
  const prevMultiline = useRef(isMultiline);
  const prevHeight = useRef(0);
  const animating = useRef(false);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!enabled || !node || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => {
      if (!animating.current && node.offsetHeight > 0) prevHeight.current = node.offsetHeight;
    });
    observer.observe(node, { box: 'border-box' });
    return () => observer.disconnect();
  }, [ref, enabled]);
  useLayoutEffect(() => {
    if (!enabled) return undefined;
    const node = ref.current;
    if (!node) return undefined;
    const nextHeight = node.offsetHeight;
    const wasMultiline = prevMultiline.current;
    const lastHeight = prevHeight.current;
    prevMultiline.current = isMultiline;
    prevHeight.current = nextHeight;
    if (!lastHeight || (wasMultiline === isMultiline && lastHeight === nextHeight)) return undefined;
    const collapsedRadius = token(node, collapsedToken);
    const fromRadius = wasMultiline ? expandedRadius : collapsedRadius;
    const targetRadius = isMultiline ? expandedRadius : collapsedRadius;
    if (reducedMotion()) {
      node.style.height = '';
      node.style.borderRadius = targetRadius;
      return undefined;
    }
    let cancelled = false;
    animating.current = true;
    const animation = play(node, {
      height: [`${lastHeight}px`, `${nextHeight}px`],
      borderRadius: [fromRadius, targetRadius],
    }, 'base');
    animation.then(() => {
      if (!cancelled && ref.current === node) {
        animating.current = false;
        prevHeight.current = node.offsetHeight;
        node.style.height = '';
        node.style.borderRadius = '';
      }
    });
    return () => {
      cancelled = true;
      animating.current = false;
      animation.stop();
      node.style.height = '';
      node.style.borderRadius = '';
    };
  }, [ref, isMultiline, expandedRadius, collapsedToken, enabled]);
}

// 非模态浮层面板高度平滑过渡：观测固定头、可折叠区、列表自然高度与底栏，
// 受 max-height 钳制并在任意高度变化时使用项目 Motion 令牌自然减速过渡。
/** @param {any} panelRef @param {any[]} partRefs @param {{ enabled?: boolean }} [options] */
export function useAnimatedPanelHeight(panelRef, partRefs, options = {}) {
  const { enabled = true } = options;
  const partRefsRef = useRef(partRefs);
  partRefsRef.current = partRefs;
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    if (!enabled) { panel.style.height = ''; return; }
    if (typeof ResizeObserver === 'undefined') return;
    /** @type {any} */
    let animation = /** @type {any} */ (null);
    /** @type {number | null} */
    let previous = /** @type {any} */ (null);

    const measureTarget = () => {
      const frameY = Math.max(0, panel.offsetHeight - panel.clientHeight);
      let natural = frameY;
      for (const ref of partRefsRef.current) if (ref?.current) natural += ref.current.offsetHeight;
      natural = Math.ceil(natural);
      const rawMaxH = getComputedStyle(panel).maxHeight;
      const maxH = typeof rawMaxH === 'string' && /px$/i.test(rawMaxH.trim()) ? parseFloat(rawMaxH) : NaN;
      return Number.isFinite(maxH) && maxH > 0 ? Math.min(natural, Math.floor(maxH)) : natural;
    };

    const sync = (immediate = false) => {
      const target = measureTarget();
      if (target <= 0 || target === previous) return;
      const isInitial = previous === null;
      previous = target;
      animation?.stop();
      animation = null;
      if (isInitial || immediate || reducedMotion()) {
        panel.style.height = target + 'px';
        return;
      }
      const current = play(panel, { height: target + 'px' }, 'base');
      animation = current;
      current.then(() => {
        if (animation === current) animation = null;
      });
    };

    sync(true);
    const observer = new ResizeObserver(() => sync(false));
    for (const ref of partRefsRef.current) {
      if (ref?.current) observer.observe(ref.current, { box: 'border-box' });
    }
    const onResize = () => sync(true);
    window.addEventListener('resize', onResize);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', onResize);
      animation?.stop();
      animation = null;
    };
  }, [panelRef, enabled]);
}

export function usePinLanding(/** @type {any} */ ref, /** @type {any} */ id) {
  useLayoutEffect(() => {
    if (!id || !ref.current || reducedMotion()) return;
    const animation = play(ref.current, { borderBottomLeftRadius: ['1px', '50%'] }, 'base');
    return () => animation.stop();
  }, [ref, id]);
}

export function useArrival(/** @type {any} */ ref, /** @type {any} */ key, /** @type {any} */ from, pace = 'fast', lastChild = false) {
  useLayoutEffect(() => {
    const node = lastChild ? ref.current?.lastElementChild : ref.current;
    if (!node || !key || reducedMotion()) return;
    const animation = play(node, { opacity: [0.55, 1], transform: [from, 'none'] }, pace);
    return () => animation.stop();
  }, [ref, key, from, pace, lastChild]);
}

export function Collapse(/** @type {any} */ { open, children, ...props }) {
  const node = useRef(/** @type {any} */ (null));
  const [leaving, setLeaving] = useState(open);
  if (open && !leaving) setLeaving(true);
  useLayoutEffect(() => {
    if (open || !leaving) return;
    const timer = setTimeout(() => setLeaving(false), milliseconds(node.current, reducedMotion() ? 'fast' : 'base'));
    return () => clearTimeout(timer);
  }, [open, leaving]);
  return <div ref={node} data-motion-collapse="" data-motion-collapsed={!open || undefined}
    hidden={!open && !leaving} inert={!open || undefined} {...props}>
    <div className="ui-motion-collapse-content">{children}</div>
  </div>;
}

/** @public */
export function Crossfade(/** @type {any} */ { as: Element = 'div', children, ...props }) {
  return <Element data-motion-crossfade="" {...props}>{children}</Element>;
}

export function MotionList(/** @type {any} */ { items, renderItem, itemKey, motion = 'row', animateInitial = motion !== 'row', as, canExit = () => true, ...props }) {
  const mounted = useRef(false);
  const previous = useRef(/** @type {Map<any, any>} */ (new Map()));
  const [, settle] = useState(0);
  const current = new Map(items.map((/** @type {any} */ item) => [itemKey(item), renderItem(item)]));
  const initial = mounted.current || animateInitial;
  const reduced = items.length > 100 || previous.current.size > 100;
  const leaving = reduced ? [] : [...previous.current].filter((/** @type {any} */ [id]) => !current.has(id) && canExit(id));
  const entries = [...current];
  for (const entry of leaving) {
    const index = [...previous.current.keys()].indexOf(entry[0]);
    entries.splice(index, 0, entry);
  }
  const isLeaving = leaving.length > 0;
  useLayoutEffect(() => {
    mounted.current = true;
    if (!isLeaving) {
      previous.current = current;
      return;
    }
    const timer = setTimeout(() => {
      previous.current = current;
      settle(value => value + 1);
    }, milliseconds(document.documentElement, 'exit'));
    return () => clearTimeout(timer);
  });
  if (reduced) return entries.map((/** @type {any} */ [id, content]) => <React.Fragment key={id}>{content}</React.Fragment>);
  return entries.map((/** @type {any} */ [id, content]) => <Presence key={id} as={as} show={current.has(id)} motion={motion} initial={initial} {...props}>
    {content}
  </Presence>);
}

export function animateOffset(/** @type {any} */ element, /** @type {any} */ x, /** @type {any} */ y, ease = 'ease-in-out') {
  if (!element || reducedMotion() || (!x && !y)) return;
  return element.animate([
    { transform: `translate(${x}px, ${y}px)` },
    { transform: 'translate(0px, 0px)' },
  ], { duration: milliseconds(element, 'slow'), easing: token(element, ease), composite: 'add' });
}

export function createPositionTransition() {
  /** @type {any} */ let previous;
  /** @type {any} */ let animation;
  return {
    snapshot(/** @type {any} */ node) { previous = node?.getBoundingClientRect(); },
    play(/** @type {any} */ node) {
      if (!previous || !node) return;
      animation?.cancel();
      const next = node.getBoundingClientRect();
      animation = animateOffset(node, previous.x - next.x, previous.y - next.y);
      previous = null;
    },
  };
}

// Invert the time curve so the camera uses the same timing token as CSS.
function bezier(/** @type {any} */ value) {
  const [x1, y1, x2, y2] = value.match(/-?(?:\d*\.)?\d+/g).map(Number);
  const sample = (/** @type {any} */ t, /** @type {any} */ a, /** @type {any} */ b) => 3 * t * (1 - t) * ((1 - t) * a + t * b) + t ** 3;
  return (/** @type {any} */ progress) => {
    let left = 0, right = 1;
    for (let index = 0; index < 12; index++) {
      const middle = (left + right) / 2;
      if (sample(middle, x1, x2) < progress) left = middle;
      else right = middle;
    }
    return sample((left + right) / 2, y1, y2);
  };
}

export function animateCamera(/** @type {any} */ adapter, /** @type {any} */ target, /** @type {any} */ frame, /** @type {any} */ surface, done = () => {}, /** @type {any} */ options = {}) {
  cancelAnimationFrame(frame.current);
  if (reducedMotion()) {
    delete surface.dataset.cameraMoving;
    adapter.setCamera(target);
    done();
    return;
  }
  const root = document.documentElement;
  const duration = milliseconds(root, options.pace ?? 'slow');
  const timing = bezier(token(root, options.ease ?? 'ease-in-out'));
  const previous = adapter.getCamera();
  surface.dataset.cameraMoving = '';
  const start = performance.now();
  function paint(/** @type {any} */ now) {
    const elapsed = Math.max(0, now - start);
    if (elapsed >= duration) {
      adapter.setCamera(target);
      frame.current = requestAnimationFrame(() => {
        delete surface.dataset.cameraMoving;
        done();
      });
      return;
    }
    const t = timing(elapsed / duration);
    const s = previous.s + (target.s - previous.s) * t;
    adapter.setCamera({
      x: (previous.x * previous.s * (1 - t) + target.x * target.s * t) / s,
      y: (previous.y * previous.s * (1 - t) + target.y * target.s * t) / s,
      s,
    });
    frame.current = requestAnimationFrame(paint);
  }
  frame.current = requestAnimationFrame(paint);
}

/** @public */
export const sortablePosition = (/** @type {any} */ offset, /** @type {any} */ transition) => ({
  transform: offset ? `translate3d(0, ${offset.y}px, 0)` : undefined,
  transition: transition && !reducedMotion() ? 'transform var(--motion-base) var(--ease-in-out)' : undefined,
});

/** @public */
export function useSelectionMarker(/** @type {any} */ region, /** @type {any} */ selected) {
  const previous = useRef(/** @type {any} */ (null));
  useLayoutEffect(() => {
    const row = region.current?.querySelector('.scene-nav-item[data-selected]');
    const next = row?.getBoundingClientRect();
    const before = previous.current;
    previous.current = next;
    if (!next || !before || reducedMotion()) return;
    const x = before.x - next.x;
    const y = before.y - next.y;
    if (!x && !y) return;
    row.style.setProperty('--marker-x', x + 'px');
    row.style.setProperty('--marker-y', y + 'px');
    row.classList.add('ui-motion-marker');
    return () => row.classList.remove('ui-motion-marker');
  }, [region, selected]);
}

const POINTER_WAKE_DISTANCE = 3;
const POINTER_STOP_DELAY_MS = 100;
const POINTER_MAX_TILT_DEG = 15;
const POINTER_VELOCITY_REF = 680;
const POINTER_MAX_SCALE_DELTA = 0.065;
const POINTER_OMEGA = 22;
const POINTER_ZETA = 0.8;

/**
 * 创建评论指针速度驱动轻倾与轻阻尼回正控制器。
 * 静止时 rAF 休眠并清空内层 transform；移动时按速度轻倾，停下后轻阻尼单次前点回正。
 */
export function createPointerMotionController(/** @type {any} */ {
  now = () => performance.now(),
  scheduleFrame = (/** @type {any} */ cb) => requestAnimationFrame(cb),
  cancelFrame = (/** @type {any} */ id) => cancelAnimationFrame(id),
  isReducedMotion = reducedMotion,
} = {}) {
  let element = /** @type {any} */ (null);
  let rafId = /** @type {any} */ (null);
  let sleeping = true;
  let stopped = false;
  let hasNodded = false;
  let anchorPoint = /** @type {any} */ (null);
  let lastPoint = /** @type {any} */ (null);
  let lastSampleTime = 0;
  let lastMoveTime = 0;
  let lastFrameTime = 0;
  let vx = 0;
  let vy = 0;
  let lastVx = 0;
  let angle = 0;
  let angleVel = 0;
  let nodTarget = 0;
  let scaleY = 1;
  let scaleVel = 0;

  const clearTransform = () => {
    if (element) element.style.transform = '';
  };

  const stopLoop = () => {
    if (rafId !== null) {
      cancelFrame(rafId);
      rafId = null;
    }
  };

  const reset = () => {
    stopLoop();
    sleeping = true;
    stopped = false;
    hasNodded = false;
    anchorPoint = null;
    lastPoint = null;
    lastSampleTime = 0;
    lastMoveTime = 0;
    lastFrameTime = 0;
    vx = 0;
    vy = 0;
    lastVx = 0;
    angle = 0;
    angleVel = 0;
    nodTarget = 0;
    scaleY = 1;
    scaleVel = 0;
    clearTransform();
  };

  const step = (/** @type {any} */ frameTime) => {
    rafId = null;
    if (isReducedMotion()) {
      reset();
      return;
    }
    const currentNow = now();
    const dtMs = Math.min(32, Math.max(1, (frameTime ?? currentNow) - lastFrameTime));
    lastFrameTime = frameTime ?? currentNow;
    const dt = dtMs / 1000;
    const idleMs = currentNow - lastMoveTime;

    let targetAngle = 0;
    let targetScaleY = 1;

    if (idleMs >= POINTER_STOP_DELAY_MS) {
      if (!stopped) {
        stopped = true;
        if (!hasNodded && Math.abs(lastVx) > 60) {
          hasNodded = true;
          const nodSpeed = Math.min(1, Math.abs(lastVx) / 900);
          nodTarget = Math.sign(lastVx) * (1.8 + 1.2 * nodSpeed);
        }
        vx = 0;
        vy = 0;
      }
      if (
        nodTarget !== 0 &&
        ((Math.sign(angle) === Math.sign(nodTarget) && Math.abs(angle) >= Math.abs(nodTarget) * 0.75) ||
          idleMs > POINTER_STOP_DELAY_MS + 180)
      ) {
        nodTarget = 0;
      }
      targetAngle = nodTarget;
    } else {
      nodTarget = 0;
      if (idleMs > 32) {
        const decay = Math.exp(-dt / 0.06);
        vx *= decay;
        vy *= decay;
      }
      targetAngle = -POINTER_MAX_TILT_DEG * Math.tanh(vx / POINTER_VELOCITY_REF);
      targetScaleY = 1 + POINTER_MAX_SCALE_DELTA * Math.tanh(vy / 1000);
    }

    const accelAngle = POINTER_OMEGA * POINTER_OMEGA * (targetAngle - angle) - 2 * POINTER_ZETA * POINTER_OMEGA * angleVel;
    angleVel += accelAngle * dt;
    angle += angleVel * dt;

    const accelScale = POINTER_OMEGA * POINTER_OMEGA * (targetScaleY - scaleY) - 2 * POINTER_ZETA * POINTER_OMEGA * scaleVel;
    scaleVel += accelScale * dt;
    scaleY += scaleVel * dt;

    if (
      stopped &&
      nodTarget === 0 &&
      Math.abs(angle) < 0.05 &&
      Math.abs(angleVel) < 0.25 &&
      Math.abs(scaleY - 1) < 0.001 &&
      Math.abs(scaleVel) < 0.01
    ) {
      angle = 0;
      angleVel = 0;
      scaleY = 1;
      scaleVel = 0;
      sleeping = true;
      anchorPoint = lastPoint ? { x: lastPoint.x, y: lastPoint.y } : null;
      clearTransform();
      return;
    }

    const scaleX = 1 / scaleY;
    if (element) {
      element.style.transform = `rotate(${angle.toFixed(2)}deg) scale(${scaleX.toFixed(4)}, ${scaleY.toFixed(4)})`;
    }
    rafId = scheduleFrame(step);
  };

  const ensureLoop = () => {
    if (rafId !== null) return;
    lastFrameTime = now();
    rafId = scheduleFrame(step);
  };

  const update = (/** @type {any} */ point, active = true) => {
    if (!active || !point || !Number.isFinite(point.x) || !Number.isFinite(point.y) || isReducedMotion()) {
      reset();
      return;
    }
    const t = now();
    if (!anchorPoint) {
      anchorPoint = { x: point.x, y: point.y };
      lastPoint = { x: point.x, y: point.y };
      lastSampleTime = t;
      return;
    }
    if (sleeping) {
      const dist = Math.hypot(point.x - anchorPoint.x, point.y - anchorPoint.y);
      if (dist < POINTER_WAKE_DISTANCE) return;
      sleeping = false;
      stopped = false;
      hasNodded = false;
      const dt = Math.max(8, Math.min(32, t - lastSampleTime));
      vx = ((point.x - anchorPoint.x) / dt) * 1000;
      vy = ((point.y - anchorPoint.y) / dt) * 1000;
      lastVx = Math.abs(vx) > 20 ? vx : 0;
      lastPoint = { x: point.x, y: point.y };
      lastSampleTime = t;
      lastMoveTime = t;
      ensureLoop();
      return;
    }

    const dx = point.x - lastPoint.x;
    const dy = point.y - lastPoint.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 0.01) return;
    const dt = Math.max(4, Math.min(64, t - lastSampleTime));
    const instVx = (dx / dt) * 1000;
    const instVy = (dy / dt) * 1000;
    vx = vx * 0.35 + instVx * 0.65;
    vy = vy * 0.35 + instVy * 0.65;
    if (Math.abs(vx) > 20) lastVx = vx;
    lastPoint = { x: point.x, y: point.y };
    lastSampleTime = t;
    if (dist >= 0.2) {
      lastMoveTime = t;
      stopped = false;
      hasNodded = false;
    }
  };

  return {
    setElement(/** @type {any} */ nextElement) {
      if (element && element !== nextElement) clearTransform();
      element = nextElement ?? null;
    },
    update,
    reset,
    destroy: reset,
    getState: () => ({ sleeping, stopped, angle, scaleY, hasRaf: rafId !== null, anchorPoint }),
  };
}

/**
 * 为评论指针内层视觉壳绑定速度驱动轻倾动效。
 */
export function usePointerMotion(/** @type {any} */ ref, /** @type {any} */ point, active = true) {
  const controllerRef = useRef(/** @type {any} */ (null));
  if (!controllerRef.current) {
    controllerRef.current = createPointerMotionController();
  }
  const px = point?.x;
  const py = point?.y;
  useLayoutEffect(() => {
    const controller = controllerRef.current;
    controller.setElement(ref.current);
    controller.update(active && Number.isFinite(px) && Number.isFinite(py) ? { x: px, y: py } : null, active);
  }, [ref, active, px, py]);
  useLayoutEffect(() => () => controllerRef.current?.destroy(), []);
}
