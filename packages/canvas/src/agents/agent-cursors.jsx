import React, { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { AgentBrandGlyph, Glyph } from '../ui/icons';
import { PerfectCursor } from 'perfect-cursors';
import {
  agentAction,
  resolveAgentCursorPosition,
  resolveElementWorldBox,
} from './agent-presence';
import { agentDisplayColor } from './agent-palette.mjs';
import { resolveAgentBrand } from './agent-target.mjs';
import '../ui/agent-presence.css';

export function pickCursorTitlePosition({
  candidates = [],
  width = 0,
  height = 0,
  viewportWidth = 1280,
  viewportHeight = 800,
  pins = [],
  gap = 4,
} = {}) {
  const inViewport = ([x, y]) => x >= 0 && x + width <= viewportWidth && y >= 0 && y + height <= viewportHeight;
  const clearOfPins = ([x, y]) => pins.every(pin =>
    x + width <= pin.left - gap || x >= pin.right + gap || y + height <= pin.top - gap || y >= pin.bottom + gap,
  );
  return candidates.find(pos => inViewport(pos) && clearOfPins(pos))
    ?? candidates.find(inViewport)
    ?? candidates[0]
    ?? null;
}

const WANDERING_ACTIONS = new Set(['editing', 'thinking', 'generating']);

export function pickElementWanderPoint(elementBox, previousRatio = null, random = Math.random) {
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

const AgentCursor = memo(function AgentCursor({ id, name, brand, color, action, label, x, y, elementBox = null }) {
  const element = useRef(null);
  const pointer = useRef(null);
  const title = useRef(null);
  const smoothing = useRef(null);

  useLayoutEffect(() => {
    const node = title.current;
    let frame;
    function place() {
      const cursor = pointer.current.getBoundingClientRect();
      const origin = element.current.getBoundingClientRect();
      const w = node.offsetWidth, h = node.offsetHeight, gap = 4;
      const pins = [...document.querySelectorAll('.canvas-screen-pin')].map(pin => pin.getBoundingClientRect());
      const candidates = [
        ...[cursor.top, cursor.bottom - h, cursor.top + (cursor.height - h) / 2]
          .flatMap(y => [[cursor.right + gap, y], [cursor.left - w - gap, y]]),
        ...[cursor.left, cursor.right - w, cursor.left + (cursor.width - w) / 2]
          .flatMap(x => [[x, cursor.bottom + gap], [x, cursor.top - h - gap]]),
      ];
      const position = pickCursorTitlePosition({
        candidates,
        width: w,
        height: h,
        viewportWidth: innerWidth,
        viewportHeight: innerHeight,
        pins,
        gap,
      });
      node.style.visibility = '';
      if (position) {
        const [x, y] = position;
        node.style.translate = `${x - origin.left}px ${y - origin.top}px`;
      }
      frame = requestAnimationFrame(place);
    }
    place();
    return () => cancelAnimationFrame(frame);
  }, []);

  useLayoutEffect(() => {
    const node = element.current;
    const media = matchMedia('(prefers-reduced-motion: reduce)');
    const paint = ([x, y]) => {
      if (element.current !== node || !Number.isFinite(x) || !Number.isFinite(y)) return;
      node.style.setProperty('--agent-world-x', x + 'px');
      node.style.setProperty('--agent-world-y', y + 'px');
    };
    let cursor;
    let point;
    function reset() {
      cursor?.dispose();
      const next = new PerfectCursor(value => {
        if (cursor === next && !media.matches) paint(value);
      });
      cursor = next;
      if (point) {
        if (media.matches) paint(point);
        else cursor.addPoint(point);
      }
    }
    reset();
    smoothing.current = next => {
      point = next;
      if (media.matches) paint(next);
      else cursor.addPoint(next);
    };
    media.addEventListener('change', reset);
    return () => {
      media.removeEventListener('change', reset);
      cursor.dispose();
      cursor = undefined;
    };
  }, []);

  useLayoutEffect(() => { smoothing.current([x, y]); }, [x, y]);

  const isWandering = WANDERING_ACTIONS.has(action)
    && Boolean(elementBox && elementBox.w >= 16 && elementBox.h >= 16);
  const elementBoxRef = useRef(elementBox);
  elementBoxRef.current = elementBox;
  const wanderRatioRef = useRef(null);

  useEffect(() => {
    if (!isWandering) {
      wanderRatioRef.current = null;
      return;
    }
    const media = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
    if (media?.matches) return;
    let timer = null;
    let cancelled = false;
    function scheduleNext() {
      if (cancelled) return;
      const delayMs = 950 + Math.round(Math.random() * 600);
      timer = setTimeout(() => {
        if (cancelled) return;
        const next = pickElementWanderPoint(elementBoxRef.current, wanderRatioRef.current);
        if (next && smoothing.current) {
          wanderRatioRef.current = { rx: next.rx, ry: next.ry };
          smoothing.current([next.x, next.y]);
        }
        scheduleNext();
      }, delayMs);
    }
    scheduleNext();
    function onMediaChange() {
      if (media?.matches) {
        clearTimeout(timer);
        timer = null;
      }
    }
    media?.addEventListener?.('change', onMediaChange);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      media?.removeEventListener?.('change', onMediaChange);
    };
  }, [isWandering, id]);

  return <div ref={element} className="agent-cursor" data-agent-cursor={id} data-action={action}
    data-agent-brand={brand || 'fallback'} style={{ '--agent-color': color }}>
    <Glyph name="MousePointer2" size={20} ref={pointer} className="agent-pointer" />
    <span className="agent-cursor-title" ref={title}>
      {brand
        ? <span className="agent-cursor-brand" aria-hidden="true"><AgentBrandGlyph brand={brand} size={13} /></span>
        : <i className="agent-status-dot" />}
      <strong>{name}</strong>
      <span>{agentAction({ action, label })}</span>
    </span>
  </div>;
});

function boxesEqual(prev, next) {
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
      || a.box?.x !== b.box?.x
      || a.box?.y !== b.box?.y
      || a.box?.w !== b.box?.w
      || a.box?.h !== b.box?.h
      || a.box?.borderRadius !== b.box?.borderRadius
    ) {
      return false;
    }
  }
  return true;
}

export function useAgentElementBoxes({ agents = [], scene, bridges, planeRef }) {
  const [boxes, setBoxes] = useState({});
  const boards = useMemo(() => new Map((scene?.boards ?? []).map(board => [board.id, board])), [scene?.boards]);
  const [bridgeTick, setBridgeTick] = useState(0);

  useEffect(() => {
    if (!bridges?.subscribe) return;
    return bridges.subscribe(() => setBridgeTick(v => v + 1));
  }, [bridges]);

  const activeTargets = useMemo(() => (agents ?? []).filter(agent =>
    agent?.agentId && agent.boardId && agent.selector && agent.action !== 'done' && agent.action !== 'idle' && boards.has(agent.boardId)),
    [agents, boards]);

  useEffect(() => {
    if (!activeTargets.length || !bridges) {
      setBoxes(prev => {
        const keys = Object.keys(prev);
        if (!keys.length || keys.every(k => !prev[k].active)) return prev;
        const next = {};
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
          const frame = bridges.get?.(agent.boardId);
          const board = boards.get(agent.boardId);
          if (!frame?.ready || !board) return [agent.agentId, null];
          const measured = await frame.request(BRIDGE_COMMANDS.MEASURE_ELEMENT, {
            selector: agent.selector,
            ...(agent.route ? { route: agent.route } : {}),
          }).catch(() => null);
          if (!measured?.rect || !measured?.viewport) return [agent.agentId, null];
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
          return [agent.agentId, box ? {
            agentId: agent.agentId,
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
          const next = {};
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

export function AgentCursorsLayer({ agents, scene, elementBoxes = {} }) {
  const boards = useMemo(() => new Map(scene.boards.map(board => [board.id, board])), [scene.boards]);
  if (!agents.length) return null;
  return <div className="agent-cursors-layer" aria-hidden="true">
    {agents.map(agent => {
      const boxEntry = elementBoxes?.[agent.agentId] ?? null;
      const point = resolveAgentCursorPosition({
        agent,
        scene,
        board: boards.get(agent.boardId),
        elementBox: boxEntry?.box ?? null,
      });
      const brand = agent.brand ?? resolveAgentBrand(agent).brand;
      const displayName = agent.displayName || agent.brandLabel || agent.name;
      return point && <AgentCursor key={agent.agentId} id={agent.agentId} name={displayName}
        brand={brand} color={agentDisplayColor(agent)}
        action={agent.action} label={agent.label} x={point[0]} y={point[1]}
        elementBox={boxEntry?.active ? boxEntry.box : null} />;
    })}
  </div>;
}
