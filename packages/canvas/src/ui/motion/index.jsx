import React, { useLayoutEffect, useRef, useState } from 'react';
import './motion.css';

export const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const token = (element, name) => getComputedStyle(element).getPropertyValue('--' + name).trim();
const milliseconds = (element, name) => {
  const time = token(element, 'motion-' + name);
  return parseFloat(time) * (time.endsWith('ms') ? 1 : 1000);
};

export function Presence({ show, as: Element = 'div', motion = 'fade', initial = true, children, ...props }) {
  const node = useRef(null);
  const lastChildren = useRef(children);
  useLayoutEffect(() => { if (show) lastChildren.current = children; }, [show, children]);
  const [present, setPresent] = useState(show);
  if (show && !present) setPresent(true);
  useLayoutEffect(() => {
    if (show || !present) return;
    const timer = setTimeout(() => setPresent(false), milliseconds(node.current, motion === 'content' && !reducedMotion() ? 'base' : 'exit'));
    return () => clearTimeout(timer);
  }, [show, present, motion]);
  if (!present) return null;
  return <Element ref={node} data-motion-presence={motion} data-motion-initial={initial ? undefined : false} data-motion-exit={!show || undefined}
    inert={!show || undefined} {...props}>{show ? children : lastChildren.current}</Element>;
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
