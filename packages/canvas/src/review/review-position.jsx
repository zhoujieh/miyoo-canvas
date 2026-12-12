import { MotionList } from '../ui/motion';
import React, { useLayoutEffect, useRef, useState } from 'react';
import { Tooltip } from '../ui/controls';
import { PanelShell } from '../ui';
import { formatAnnotationTime } from './annotation-time.mjs';
import { measureViewport } from '../workspace/viewport-insets.mjs';

const pinSize = 28;
const clamp = (value, low, high) => Math.max(low, Math.min(value, high));
export const contentSize = ({ device }) => ({
  w: device.w - device.left - device.right,
  h: device.h - device.top - device.bottom,
});

export function useReviewProjection({ scene, review, bridges, area, visible }) {
  const [projection, setProjection] = useState(null);
  const latest = useRef(null);
  latest.current = { scene, review, bridges };
  useLayoutEffect(() => {
    if (!visible) {
      setProjection(null);
      return;
    }
    let frame, prior;
    const synced = new Map();
    function measure() {
      const viewport = area.current;
      if (!viewport) return;
      const { scene, review, bridges } = latest.current;
      const { bounds } = measureViewport(viewport);
      const boards = new Map(scene.boards.map(board => [board.id, board]));
      const geometry = new Map();
      const anchors = new Map();
      function routeMatchesLayer(item) {
        const stack = bridges.getStack?.(item?.scene);
        if (!stack?.stackActive) return true;
        const activeRoute = bridges.get(item.scene)?.state?.route;
        if (!activeRoute || item.route === undefined) return true;
        return item.route === activeRoute;
      }
      function include(item, id = item?.id) {
        if (!item?.['x-anchor'] || !boards.has(item.scene) || !routeMatchesLayer(item)) return;
        if (!anchors.has(item.scene)) anchors.set(item.scene, []);
        anchors.get(item.scene).push({ id, anchor: item['x-anchor'] });
      }
      for (const item of review.items) include(item);
      if (review.note && !review.items.some(item => item.id === review.note.id)) include(review.note);
      for (const draft of review.parked) include(draft.anchor, draft.id);
      if (review.draft?.type === 'add') include(review.draft.anchor, review.draft.id);
      for (const id of boards.keys()) {
        const bridge = bridges.get(id);
        if (!bridge?.ready) { synced.delete(id); continue; }
        const notes = anchors.get(id) ?? [];
        if (!notes.length && !synced.has(id)) continue;
        const signature = bridge.documentKey + JSON.stringify(notes);
        if (synced.get(id) !== signature) {
          synced.set(id, signature);
          void bridge.request('syncAnchors', { notes }).catch(() => {
            if (synced.get(id) === signature) synced.delete(id);
          });
        }
      }
      function point(item, keepOffscreen = false, id = item?.id) {
        if (!item || !boards.has(item.scene)) return null;
        if (!keepOffscreen && !routeMatchesLayer(item)) return null;
        if (!geometry.has(item.scene)) {
          const esc = CSS.escape(item.scene);
          const node = viewport.querySelector(`[data-board="${esc}"] .device-stack-layer[data-stack-top="true"] .device-layer-body`) ??
            viewport.querySelector(`[data-board="${esc}"] .device-content`);
          const activeBridge = bridges.get(item.scene);
          const size = activeBridge?.state?.viewport ?? contentSize(boards.get(item.scene));
          geometry.set(item.scene, node && {
            rect: node.getBoundingClientRect(), size, scroll: Math.max(0, activeBridge?.state?.scrollY ?? 0),
          });
        }
        const owner = geometry.get(item.scene);
        if (!owner?.rect.width || !owner?.rect.height) return null;
        const { rect, size, scroll } = owner;
        const anchored = item['x-anchor'] && bridges.get(item.scene)?.anchorPoints[id];
        if (anchored === null) return null;
        const localY = anchored ? anchored.y / anchored.height * size.h
          : (item.scrollY ?? 0) + item.point.y * (item.device?.h ?? size.h) - scroll;
        const localX = anchored ? anchored.x / anchored.width : item.point.x;
        const x = rect.left + localX * rect.width;
        const y = rect.top + clamp(localY / size.h, 0, 1) * rect.height;
        const inside = localY >= 0 && localY <= size.h && x >= rect.left && x <= rect.right &&
          x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom;
        return inside || keepOffscreen ? { x, y, scene: item.scene } : null;
      }
      const pins = [], parked = [];
      for (const item of review.items) {
        const screen = point(item);
        if (screen) pins.push({ ...screen, id: item.id });
      }
      for (const draft of review.parked) {
        const screen = point(draft.anchor, false, draft.id);
        if (screen) parked.push({ ...screen, id: draft.id });
      }
      const adding = review.draft?.type === 'add';
      const anchor = point(adding ? review.draft.anchor : review.note, true, adding ? review.draft.id : review.note?.id);
      const next = { bounds, pins, parked, anchor, draft: adding ? point(review.draft.anchor, false, review.draft.id) : null,
        zoom: Number(viewport.style.getPropertyValue('--miyoo-camera-zoom')) || 1 };
      const signature = JSON.stringify(next);
      if (signature !== prior) {
        prior = signature;
        setProjection(next);
      }
      frame = requestAnimationFrame(measure);
    }
    frame = requestAnimationFrame(measure);
    return () => cancelAnimationFrame(frame);
  }, [area, visible]);
  return projection;
}

function groupPins(pins, zoom, active) {
  const groups = [];
  const remaining = [...pins];
  while (remaining.length) {
    const group = [remaining.shift()];
    const first = group[0];
    if (zoom < 0.999 && first.id !== active) {
      // A cluster grows through neighboring pins on the same board.
      for (const member of group) {
        for (let index = remaining.length - 1; index >= 0; index--) {
          const next = remaining[index];
          if (next.id !== active && next.scene === member.scene && Math.hypot(next.x - member.x, next.y - member.y) < pinSize) {
            group.push(remaining.splice(index, 1)[0]);
          }
        }
      }
    }
    groups.push(group);
  }
  return groups;
}

function pinPosition(point, bounds, width = pinSize) {
  return {
    left: clamp(point.x - 6, bounds.left, bounds.right - width),
    top: clamp(point.y + 6, bounds.top + pinSize, bounds.bottom),
  };
}

function PinSummary({ note, number }) {
  const time = formatAnnotationTime(note.createdAt);
  return <>
    <span className="canvas-screen-pin-meta">
      <span className="canvas-screen-pin-meta-number">#{number}</span>
      {time && <span className="canvas-screen-pin-meta-time">{" · " + time}</span>}
    </span>
    <span className="canvas-screen-pin-content">{note.text}</span>
  </>;
}

function ScreenPin({ note, number, review, group, bounds, onZoomCluster }) {
  const measure = useRef(null);
  const [size, setSize] = useState({ width: pinSize, height: pinSize });
  const id = group[0].id;
  const cluster = group.length > 1;
  const selected = !cluster && review.active === id;
  const expanded = !cluster && !selected && review.pinHighlight === id;
  const nudge = !cluster && !selected && !expanded && review.rowHighlight === id;
  const center = {
    x: group.reduce((sum, point) => sum + point.x, 0) / group.length,
    y: group.reduce((sum, point) => sum + point.y, 0) / group.length,
  };
  const maxWidth = Math.max(pinSize, Math.min(280, bounds.right - bounds.left, innerWidth - 16));
  useLayoutEffect(() => {
    if (!measure.current) return;
    const rect = measure.current.getBoundingClientRect();
    setSize({
      width: Math.max(pinSize, Math.min(maxWidth, Math.ceil(rect.width + 22))),
      height: Math.max(pinSize, Math.ceil(rect.height + 18)),
    });
  }, [cluster, note.text, note.createdAt, number, maxWidth]);

  const { width, height } = expanded ? size : { width: pinSize, height: pinSize };
  return <button type="button" className="canvas-screen-pin"
    data-nudge={nudge} data-cluster={cluster} data-expanded={expanded} data-status={note.status}
    data-annotation-pin-id={cluster ? undefined : id}
    aria-label={cluster ? group.length + " 条标注，放大查看" : "打开标注 " + number}
    aria-description={cluster ? undefined : note.text} aria-pressed={selected}
    style={{ ...pinPosition(center, bounds, width), width, height }}
    onPointerEnter={() => { if (!cluster) review.setPinPointer(id); }}
    onPointerLeave={() => review.setPinPointer(previous => previous === id ? null : previous)}
    onFocus={() => { if (!cluster) review.setPinFocus(id); }}
    onBlur={() => review.setPinFocus(previous => previous === id ? null : previous)}
    onClick={() => {
      if (cluster) onZoomCluster(center);
      else void review.open(note);
    }}>
    <span className="canvas-screen-pin-number">{cluster ? group.length : number}</span>
    {!cluster && <>
      <span className="canvas-screen-pin-summary" aria-hidden="true"><PinSummary note={note} number={number} /></span>
      <span className="canvas-screen-pin-measure" ref={measure} aria-hidden="true" style={{ maxWidth: maxWidth - 22 }}>
        <PinSummary note={note} number={number} />
      </span>
    </>}
  </button>;
}

export function CanvasPins({ projection, review, onZoomCluster }) {
  const { pins, bounds, zoom, parked, draft } = projection;
  const indexed = new Map(review.items.map((note, index) => [note.id, { note, number: index + 1 }]));
  const parkedById = new Map(review.parked.map(entry => [entry.id, entry]));
  return <section className="canvas-pin-layer" data-canvas-controls="" aria-label="画板标注">
    <MotionList motion="pin" items={groupPins(pins.filter(pin => indexed.has(pin.id)), zoom, review.active)}
      itemKey={group => JSON.stringify(group.map(pin => pin.id).sort())}
      canExit={key => JSON.parse(key).some(id => !indexed.has(id))} renderItem={group =>
        <ScreenPin group={group} {...indexed.get(group[0].id)} bounds={bounds} review={review} onZoomCluster={onZoomCluster} />} />
    {draft && <span className="canvas-screen-pin canvas-screen-pin-draft" role="img" aria-label="标注草稿"
      style={pinPosition(draft, bounds)} />}
    {parked.map(pin => parkedById.has(pin.id) && <Tooltip key={pin.id} content="恢复未提交标注" hasHoverIndication={false}>
      <button type="button" className="canvas-screen-pin" aria-label="恢复未提交标注" style={pinPosition(pin, bounds)}
        onClick={() => review.resume(parkedById.get(pin.id))}>…</button>
    </Tooltip>)}
  </section>;
}

export function AnnotationOverlay({ point, bounds, label, header, children }) {
  const surface = useRef(null);
  const padding = 8, gap = 18;
  const width = Math.max(0, Math.min(320, innerWidth - padding * 2, bounds.right - bounds.left - padding * 2));
  const maxHeight = Math.max(0, bounds.bottom - bounds.top - padding * 2);
  const left = point.x + gap + width + padding <= bounds.right ? point.x + gap : point.x - gap - width;
  const position = useRef(null);
  position.current = { top: bounds.top + padding, bottom: bounds.bottom - padding, y: point.y };
  function fitHeight(node) {
    const { top, bottom, y } = position.current;
    // 在布局与 ResizeObserver 回调内直接定位，避免 React 下一次提交前绘制出界的详情卡。
    node.style.top = clamp(y, top, bottom - node.offsetHeight) + 'px';
  }
  useLayoutEffect(() => { fitHeight(surface.current); });
  useLayoutEffect(() => {
    const node = surface.current;
    const observer = new ResizeObserver(() => fitHeight(node));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return <section ref={surface} className="canvas-annotation-overlay" data-canvas-controls="" aria-label={label}
    style={{ width, maxHeight, left: clamp(left, bounds.left + padding, bounds.right - width - padding) }}>
    <PanelShell className="canvas-annotation-card" header={header}>{children}</PanelShell>
  </section>;
}
