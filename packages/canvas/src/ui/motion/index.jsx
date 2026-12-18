import React, { useLayoutEffect, useRef, useState } from 'react';
import { animate } from 'motion/mini';
import './motion.css';

export const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const token = (element, name) => getComputedStyle(element).getPropertyValue('--' + name).trim();
const milliseconds = (element, name) => {
  const time = token(element, 'motion-' + name);
  return parseFloat(time) * (time.endsWith('ms') ? 1 : 1000);
};

// Mini 只管理显式交给它的属性。stop 将中间值写回，反向时无需还原起点。
const Showing = React.createContext(true);
function play(node, target, pace = 'base') {
  const duration = milliseconds(node, pace) / 1000;
  const ease = token(node, 'ease-out').match(/-?[.\d]+/g).map(Number);
  return animate(node, target, { duration, ease });
}

export function Presence({ show, as: Element = 'div', motion = 'fade', initial = true, children, ...props }) {
  const node = useRef(null);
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
    const fast = reducedMotion() || motion === 'fast' || !show;
    if (first) el.style.opacity = '0';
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
  return <Element ref={node} data-motion-presence={motion} data-motion-mini={mini || undefined}
    data-motion-initial={initial ? undefined : false} data-motion-exit={!show || undefined}
    inert={!show || undefined} {...props}>
    {motion === 'anchor' ? <Showing.Provider value={show}>{content}</Showing.Provider> : content}
  </Element>;
}

// 固定内层排版宽度，只改变同一个磨砂外框的裁剪边界。输入与焦点不等动画结束。
export function ExpandingSurface({ width, capsule, preview, onMeasure, children, ...props }) {
  const outer = useRef(null);
  const inner = useRef(null);
  const showing = React.useContext(Showing);
  useLayoutEffect(() => {
    const node = outer.current;
    const body = inner.current;
    let animation, previous;
    const resize = height => {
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
    const observer = new ResizeObserver(([entry]) =>
      resize(Math.round(entry.borderBoxSize?.[0]?.blockSize ?? body.offsetHeight)));
    observer.observe(body, { box: 'border-box' });
    return () => { observer.disconnect(); animation?.stop(); animation = null; };
  }, [showing, width, capsule, preview, onMeasure]);
  return <div ref={outer} data-motion-surface="" {...props}>
    <div ref={inner} style={{ width, maxHeight: 'inherit' }}>{children}</div>
  </div>;
}

// 非模态浮层面板高度平滑过渡：观测固定头、可折叠区、列表自然高度与底栏，
// 受 max-height 钳制并在任意高度变化时使用项目 Motion 令牌自然减速过渡。
export function useAnimatedPanelHeight(panelRef, partRefs) {
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel || typeof ResizeObserver === 'undefined') return;
    let animation = null;
    let previous = null;

    const measureTarget = () => {
      const frameY = Math.max(0, panel.offsetHeight - panel.clientHeight);
      let natural = frameY;
      for (const ref of partRefs) {
        const el = ref?.current;
        if (el) natural += el.offsetHeight;
      }
      natural = Math.ceil(natural);
      const maxH = parseFloat(getComputedStyle(panel).maxHeight);
      if (Number.isFinite(maxH) && maxH > 0) return Math.min(natural, Math.floor(maxH));
      return natural;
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
    for (const ref of partRefs) {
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
  }, [panelRef]);
}

export function usePinLanding(ref, id) {
  useLayoutEffect(() => {
    if (!id || !ref.current || reducedMotion()) return;
    const animation = play(ref.current, { borderBottomLeftRadius: ['1px', '50%'] }, 'fast');
    return () => animation.stop();
  }, [ref, id]);
}

export function useArrival(ref, key, from, pace = 'fast', lastChild = false) {
  useLayoutEffect(() => {
    const node = lastChild ? ref.current?.lastElementChild : ref.current;
    if (!node || !key || reducedMotion()) return;
    const animation = play(node, { opacity: [0.55, 1], transform: [from, 'none'] }, pace);
    return () => animation.stop();
  }, [ref, key, from, pace, lastChild]);
}

export function Collapse({ open, children, ...props }) {
  const node = useRef(null);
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

export function Crossfade({ as: Element = 'div', children, ...props }) {
  return <Element data-motion-crossfade="" {...props}>{children}</Element>;
}

export function MotionList({ items, renderItem, itemKey, motion = 'row', animateInitial = motion !== 'row', as, canExit = () => true, ...props }) {
  const mounted = useRef(false);
  const previous = useRef(new Map());
  const [, settle] = useState(0);
  const current = new Map(items.map(item => [itemKey(item), renderItem(item)]));
  const initial = mounted.current || animateInitial;
  const reduced = items.length > 100 || previous.current.size > 100;
  const leaving = reduced ? [] : [...previous.current].filter(([id]) => !current.has(id) && canExit(id));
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
  if (reduced) return entries.map(([id, content]) => <React.Fragment key={id}>{content}</React.Fragment>);
  return entries.map(([id, content]) => <Presence key={id} as={as} show={current.has(id)} motion={motion} initial={initial} {...props}>
    {content}
  </Presence>);
}

export function animateOffset(element, x, y, ease = 'ease-in-out') {
  if (!element || reducedMotion() || (!x && !y)) return;
  return element.animate([
    { transform: `translate(${x}px, ${y}px)` },
    { transform: 'translate(0px, 0px)' },
  ], { duration: milliseconds(element, 'slow'), easing: token(element, ease), composite: 'add' });
}

export function createPositionTransition() {
  let previous, animation;
  return {
    snapshot(node) { previous = node?.getBoundingClientRect(); },
    play(node) {
      if (!previous || !node) return;
      animation?.cancel();
      const next = node.getBoundingClientRect();
      animation = animateOffset(node, previous.x - next.x, previous.y - next.y);
      previous = null;
    },
  };
}

// Invert the time curve so the camera uses the same timing token as CSS.
function bezier(value) {
  const [x1, y1, x2, y2] = value.match(/-?(?:\d*\.)?\d+/g).map(Number);
  const sample = (t, a, b) => 3 * t * (1 - t) * ((1 - t) * a + t * b) + t ** 3;
  return progress => {
    let left = 0, right = 1;
    for (let index = 0; index < 12; index++) {
      const middle = (left + right) / 2;
      if (sample(middle, x1, x2) < progress) left = middle;
      else right = middle;
    }
    return sample((left + right) / 2, y1, y2);
  };
}

export function animateCamera(adapter, target, frame, surface, done = () => {}) {
  cancelAnimationFrame(frame.current);
  if (reducedMotion()) {
    delete surface.dataset.cameraMoving;
    adapter.setCamera(target);
    done();
    return;
  }
  const root = document.documentElement;
  const duration = milliseconds(root, 'slow');
  const timing = bezier(token(root, 'ease-in-out'));
  const previous = adapter.getCamera();
  surface.dataset.cameraMoving = '';
  const start = performance.now();
  function paint(now) {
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

export const sortablePosition = (offset, transition) => ({
  transform: offset ? `translate3d(0, ${offset.y}px, 0)` : undefined,
  transition: transition && !reducedMotion() ? 'transform var(--motion-base) var(--ease-in-out)' : undefined,
});

export function useSelectionMarker(region, selected) {
  const previous = useRef(null);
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
