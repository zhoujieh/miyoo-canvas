// @ts-check
import React, { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import { arrowPathOf, boardBounds, placeEdgeLabel, pointAtLength, projectPointOntoRoute } from './edge-routing.mjs';
import { buildDualPerimeterPaths, buildLinkPulseSegments, resolveLinkPulseState } from './flow-links-model.mjs';
import { BoardArrivalLayer, Glyph } from '../ui/icons';
import './flow-links.css';

function measureLabelLines(/** @type {any} */ text, /** @type {any} */ fontSize) {
  const rawLines = String(text || '输入文字').replace(/\r\n?/g, '\n').split('\n');
  const lineWidths = rawLines.map((/** @type {any} */ line) =>
    Array.from(line).reduce((/** @type {any} */ total, /** @type {any} */ char) => total + (char.codePointAt(0) < 128 ? 0.58 : 1), 0) * fontSize);
  const longest = Math.max(fontSize * 2, ...lineWidths);
  return { rawLines, lineWidths, longest };
}

function labelGeometry(/** @type {any} */ text, /** @type {any} */ start, /** @type {any} */ end, /** @type {any} */ zoom, narrower = false) {
  const gap = Math.max(Math.abs(end.x - start.x), Math.abs(end.y - start.y)) * zoom;
  const inset = Math.min(16, Math.max(10, gap * 0.2));
  const fontSize = 10 * (0.65 + 0.35 * zoom);
  const { lineWidths, longest } = measureLabelLines(text, fontSize);
  const paddingX = fontSize * 1.0;
  const preferred = Math.max(gap - 2 * inset - paddingX, fontSize * 4, Math.min(longest, fontSize * 18));
  const available = narrower ? Math.min(preferred, Math.max(fontSize * 4, gap - paddingX - 8 * zoom)) : preferred;
  const lines = lineWidths.reduce((/** @type {any} */ count, /** @type {any} */ w) => count + Math.max(1, Math.ceil(Math.max(w, fontSize * 0.5) / available)), 0);
  const height = Math.max(fontSize * 1.9, (lines * 1.3 + 0.48) * fontSize);
  return {
    width: (Math.max(available, Math.min(longest, available)) + paddingX) / zoom,
    collisionWidth: (Math.min(longest, available) + paddingX) / zoom,
    height: height / zoom,
    fontSize: fontSize / zoom,
    allowOffset: true,
  };
}

export function flowLabelPositions(/** @type {any} */ edges, /** @type {any} */ boards) {
  /** @type {number | undefined} */
  let lastZoom;
  /** @type {Map<string, any>} */
  let placed = new Map();
  return (/** @type {any} */ id, /** @type {any} */ zoom) => {
    if (zoom !== lastZoom) {
      lastZoom = zoom;
      placed = new Map();
      const occupied = [];
      const obstacles = boards.map((/** @type {any} */ board) => boardBounds(board, 4));
      for (const { data } of edges) {
        if (!data.label) continue;
        const start = data.route.start;
        const end = data.route.end;
        let size = labelGeometry(data.label, start, end, zoom);
        let placement = placeEdgeLabel(data.route, size, obstacles, occupied, { labelPosition: data.labelPosition });
        if (!placement.rest && zoom < 0.6) {
          size = labelGeometry(data.label, start, end, zoom, true);
          placement = placeEdgeLabel(data.route, size, obstacles, occupied, { labelPosition: data.labelPosition });
        }
        const { rest, active } = placement;
        if (active) occupied.push(active.box);
        placed.set(data.id, { ...size, rest, active });
      }
    }
    return placed.get(id);
  };
}

function LinkLabelEditor(/** @type {any} */ { id, initial, labelPosition, center, fontSize, maxWidth, onCommit, onCancel }) {
  const [value, setValue] = useState(initial ?? '');
  const inputRef = useRef(/** @type {HTMLTextAreaElement | null} */ (null));
  const settledRef = useRef(false);

  useEffect(() => {
    const node = inputRef.current;
    if (!node) return;
    node.focus({ preventScroll: true });
    node.select();
  }, []);

  const commit = () => {
    if (settledRef.current) return;
    settledRef.current = true;
    void onCommit(id, value, labelPosition);
  };
  const cancel = () => {
    if (settledRef.current) return;
    settledRef.current = true;
    onCancel();
  };

  const paddingX = fontSize * 1.0;
  const defaultMaxWidth = fontSize * 19;
  const wrapWidth = maxWidth ? Math.max(fontSize * 10, Math.min(maxWidth, defaultMaxWidth)) : defaultMaxWidth;
  const available = Math.max(fontSize * 4, wrapWidth - paddingX);
  const { lineWidths } = measureLabelLines(value, fontSize);
  const wrappedLines = lineWidths.reduce((/** @type {any} */ count, /** @type {any} */ w) => count + Math.max(1, Math.ceil(Math.max(w, fontSize * 0.5) / available)), 0);
  const boxWidth = wrapWidth;
  const boxHeight = Math.max(fontSize * 1.9, (wrappedLines * 1.3 + 1.2) * fontSize);
  const sizerText = (value || '输入文字') + (value.endsWith('\n') ? '\u200b' : '');

  return <foreignObject className="flow-link-label-frame flow-link-editor-frame"
    x={center.x - boxWidth / 2} y={center.y - boxHeight / 2} width={boxWidth} height={boxHeight}>
    <div className="flow-link-label-box">
      <div
        className="flow-link-label flow-link-label--editing"
        style={{ fontSize }}
        onPointerDown={(/** @type {any} */ event) => event.stopPropagation()}
      >
        <span className="flow-link-label-sizer" aria-hidden="true">{sizerText}</span>
        <textarea
          ref={inputRef}
          rows={1}
          cols={1}
          className="flow-link-label-input"
          data-testid="flow-link-label-input"
          aria-label="编辑连线文字"
          placeholder="输入文字"
          value={value}
          onChange={(/** @type {any} */ event) => setValue(event.target.value)}
          onBlur={commit}
          onPointerDown={(/** @type {any} */ event) => event.stopPropagation()}
          onClick={(/** @type {any} */ event) => event.stopPropagation()}
          onDoubleClick={(/** @type {any} */ event) => event.stopPropagation()}
          onKeyDown={(/** @type {any} */ event) => {
            event.stopPropagation();
            if (event.nativeEvent?.isComposing || event.keyCode === 229 || event.key === 'Process') return;
            if (event.key === 'Escape') {
              event.preventDefault();
              cancel();
            }
          }}
        />
      </div>
    </div>
  </foreignObject>;
}

export const FlowLink = memo(function FlowLink(/** @type {any} */ {
  sourceX: sx,
  sourceY: sy,
  targetX: tx,
  targetY: ty,
  data,
  zoom,
  selected,
  hovered,
  following = false,
  followingSeq = 0,
  emphasis = 'normal',
  editing = null,
  draggingT = null,
  actions,
}) {
  const hitClip = useId();
  const dragRef = useRef(/** @type {any} */ (null));
  const suppressClickRef = useRef(false);
  const followTimerRef = useRef(0);

  useEffect(() => () => clearTimeout(followTimerRef.current), []);

  const { path, mode, route } = { ...data.route, route: data.route };
  const pulse = resolveLinkPulseState({
    hovered,
    following,
    editing: Boolean(editing),
    dragging: draggingT !== null,
  });
  const isHighlighted = emphasis === 'highlighted' || selected || hovered || following || Boolean(editing) || draggingT !== null;
  const strokeWidth = (1.5 / zoom) * pulse.strokeMultiplier;
  const hitWidth = 16 / zoom;
  const attributes = {
    'data-link-id': data.id,
    'data-link-from': data.from,
    'data-link-to': data.to,
    'data-link-route': mode,
    'data-link-state': emphasis,
    'data-link-selected': selected ? '' : undefined,
    'data-link-hovered': hovered ? '' : undefined,
    'data-link-following': following ? '' : undefined,
  };

  if (zoom < 0.12) {
    return data.adornment ? null :
      <path d={path} className="flow-link" strokeWidth={strokeWidth} {...attributes} />;
  }

  const label = data.label && data.labelAt(data.id, zoom);
  const draggingCenter = draggingT !== null ? pointAtLength(route, draggingT * route.length) : null;
  const position = draggingCenter
    ? { center: draggingCenter }
    : (label && (label.rest ?? label.active));
  const compact = zoom < 0.6 || !label?.rest;

  const scheduleFollow = () => {
    clearTimeout(followTimerRef.current);
    followTimerRef.current = setTimeout(() => {
      followTimerRef.current = 0;
      if (actions?.triggerLinkFollow) {
        actions.triggerLinkFollow({
          linkId: data.id,
          targetBoardId: data.to,
          arrivalPoint: data.targetLocalEnd ?? null,
          targetSide: data.targetSide ?? null,
        });
      } else {
        data.onFollow?.(data.to);
      }
    }, 200);
  };
  const cancelFollow = () => {
    clearTimeout(followTimerRef.current);
    followTimerRef.current = 0;
  };

  const handleLinkClick = (/** @type {any} */ event) => {
    event.stopPropagation();
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    if (event.detail >= 2) {
      cancelFollow();
      return;
    }
    actions?.selectLink?.(data.id, { follow: false });
    scheduleFollow();
  };

  /** @type {(event: any) => void} */
  const handleLabelClick = event => {
    event.stopPropagation();
    cancelFollow();
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    if (event.detail >= 2) return;
    actions?.selectLink?.(data.id, { follow: false });
  };

  const handleLinkDoubleClick = (/** @type {any} */ event) => {
    event.stopPropagation();
    cancelFollow();
    actions?.startEditLink?.(data, route, { x: event.clientX, y: event.clientY });
  };

  const handleLabelPointerDown = (/** @type {any} */ event) => {
    if (event.button !== 0 || !event.isPrimary) return;
    event.stopPropagation();
    const drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
      lastT: data.labelPosition ?? position?.t ?? 0.3,
    };
    dragRef.current = drag;

    const onMove = (/** @type {any} */ moveEvent) => {
      if (moveEvent.pointerId !== drag.pointerId) return;
      if (!drag.moved && Math.hypot(moveEvent.clientX - drag.startX, moveEvent.clientY - drag.startY) < 4) return;
      if (!drag.moved) {
        drag.moved = true;
        cancelFollow();
      }
      const world = actions?.screenToWorld?.(moveEvent.clientX, moveEvent.clientY);
      if (!world) return;
      const proj = projectPointOntoRoute(route, world);
      drag.lastT = proj.t;
      actions?.previewLabelDrag?.(data.id, proj.t);
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onCancel, true);
      if (dragRef.current === drag) dragRef.current = null;
    };

    const onUp = (/** @type {any} */ upEvent) => {
      if (upEvent.pointerId !== drag.pointerId) return;
      cleanup();
      if (drag.moved) {
        suppressClickRef.current = true;
        setTimeout(() => { suppressClickRef.current = false; }, 0);
        void actions?.commitLabelDrag?.(data.id, drag.lastT);
      }
    };

    const onCancel = (/** @type {any} */ cancelEvent) => {
      if (cancelEvent.pointerId !== drag.pointerId) return;
      cleanup();
      if (drag.moved) {
        suppressClickRef.current = true;
        setTimeout(() => { suppressClickRef.current = false; }, 0);
        actions?.previewLabelDrag?.(null);
      }
    };

    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
  };

  const editorCenter = editing
    ? (Number.isFinite(editing.labelPosition)
        ? pointAtLength(route, editing.labelPosition * route.length)
        : (position?.center ?? pointAtLength(route, Math.min(route.length * 0.32, 64))))
    : null;
  const editorFontSize = label?.fontSize ?? ((10 * (0.65 + 0.35 * zoom)) / zoom);

  const pulseSegments = pulse.mode
    ? buildLinkPulseSegments({
        routeLength: route.length,
        leadLength: data.hasLead ? (data.leadLength ?? 0) : 0,
        segmentOffset: data.hasLead ? (data.leadLength ?? 0) : 0,
        mode: pulse.mode,
      })
    : [];
  const pulseStrokeWidth = pulse.mode === 'follow' ? strokeWidth * 1.04 : strokeWidth * 0.9;
  const pulseKeyPrefix = pulse.mode === 'follow' ? `follow-${followingSeq}` : 'hover';

  if (!data.adornment) {
    return <g {...attributes}
      data-compact-link={compact && !selected && !hovered && !isHighlighted ? '' : undefined}
      data-link-label-hidden={data.label && !position && !editing ? '' : undefined}
      style={{ '--flow-link-focus': 2 / zoom + 'px' }}>
      <path d={path} className="flow-link" strokeWidth={strokeWidth} />
      {pulse.mode && pulseSegments.map(seg => (
        <path
          key={`${pulseKeyPrefix}-${seg.id}`}
          d={path}
          className={`flow-link-pulse flow-link-pulse--${pulse.mode}`}
          data-link-pulse={pulse.mode}
          data-pulse-segment={seg.id}
          data-pulse-head={seg.isHead ? '' : undefined}
          strokeWidth={pulseStrokeWidth}
          strokeDasharray={seg.dashArray}
          style={{
            '--pulse-from': seg.from,
            '--pulse-to': seg.to,
            '--pulse-opacity': seg.opacity,
          }}
          aria-hidden="true"
        />
      ))}
      <path d={path} className="flow-link-hit" strokeWidth={hitWidth} aria-hidden="true"
        onPointerEnter={() => actions?.setHoveredLinkId?.(data.id)}
        onPointerLeave={() => actions?.setHoveredLinkId?.((/** @type {any} */ prev) => (prev === data.id ? null : prev))}
        onPointerDown={(/** @type {any} */ event) => event.stopPropagation()}
        onClick={handleLinkClick}
        onDoubleClick={handleLinkDoubleClick} />
      {editing && editorCenter && <LinkLabelEditor
        id={data.id}
        initial={editing.initial}
        labelPosition={editing.labelPosition}
        center={editorCenter}
        fontSize={editorFontSize}
        maxWidth={label?.width}
        onCommit={actions.commitEditLink}
        onCancel={actions.cancelEditLink}
      />}
      {!editing && position && label && <foreignObject className="flow-link-label-frame"
        x={position.center.x - label.width / 2}
        y={position.center.y - label.height / 2}
        width={label.width}
        height={label.height}>
        <div className="flow-link-label-box">
          <button type="button" className="flow-link-label"
            data-link-label={data.id}
            data-dragging={draggingT !== null ? '' : undefined}
            aria-label={'查看下一步：' + data.targetTitle}
            onPointerEnter={() => actions?.setHoveredLinkId?.(data.id)}
            onPointerLeave={() => actions?.setHoveredLinkId?.((/** @type {any} */ prev) => (prev === data.id ? null : prev))}
            onPointerDown={handleLabelPointerDown}
            onClick={handleLabelClick}
            onDoubleClick={handleLinkDoubleClick}
            style={{ fontSize: label.fontSize }}>{data.label}</button>
        </div>
      </foreignObject>}
    </g>;
  }

  const startPt = route.start ?? { x: sx, y: sy };
  const endPt = route.end ?? { x: tx, y: ty };
  const radius = 4 / zoom;
  const arrow = 3.5 / zoom;
  const direction = route.direction;
  const arrowPath = arrowPathOf(endPt, direction, arrow);

  // 四向通用箭头裁剪框：允许沿 -direction 方向向画板外延展，避免进入画板内部抢点击。
  const inside = 3 / zoom;
  const outside = arrow * 1.8 + 12 / zoom;
  const spread = arrow + 12 / zoom;
  const clipX = Math.abs(direction.x) >= Math.abs(direction.y)
    ? endPt.x - (direction.x >= 0 ? outside : inside)
    : endPt.x - spread;
  const clipY = Math.abs(direction.x) >= Math.abs(direction.y)
    ? endPt.y - spread
    : endPt.y - (direction.y >= 0 ? outside : inside);
  const clipW = Math.abs(direction.x) >= Math.abs(direction.y) ? outside + inside : 2 * spread;
  const clipH = Math.abs(direction.x) >= Math.abs(direction.y) ? 2 * spread : outside + inside;

  const deleteSize = 22 / zoom;
  const deleteIconSize = Number((12 / zoom).toFixed(2));
  const deleteAnchor = selected && !editing
    ? (position && label
        ? { x: position.center.x + label.collisionWidth / 2 + deleteSize * 0.68, y: position.center.y }
        : (() => {
            const mid = pointAtLength(route, route.length * 0.5);
            return { x: mid.x, y: mid.y - deleteSize * 0.85 };
          })())
    : null;

  return <g
    data-link-adornment={data.id}
    data-link-state={emphasis}
    data-link-selected={selected ? '' : undefined}
    data-link-hovered={hovered ? '' : undefined}
    data-link-following={following ? '' : undefined}>
    <clipPath id={hitClip}>
      <rect x={clipX} y={clipY} width={clipW} height={clipH} />
    </clipPath>
    {!data.hasLead && <circle className="flow-link flow-link-dot" cx={startPt.x} cy={startPt.y} r={radius} strokeWidth={strokeWidth} />}
    <path d={arrowPath} className="flow-link" strokeWidth={strokeWidth} />
    <path d={arrowPath} className="flow-link-hit" strokeWidth={14 / zoom} clipPath={`url(#${hitClip})`} aria-hidden="true"
      onPointerEnter={() => actions?.setHoveredLinkId?.(data.id)}
      onPointerLeave={() => actions?.setHoveredLinkId?.((/** @type {any} */ prev) => (prev === data.id ? null : prev))}
      onPointerDown={(/** @type {any} */ event) => event.stopPropagation()}
      onClick={handleLinkClick}
      onDoubleClick={handleLinkDoubleClick} />
    {deleteAnchor && <foreignObject className="flow-link-delete-frame"
      x={deleteAnchor.x - deleteSize / 2}
      y={deleteAnchor.y - deleteSize / 2}
      width={deleteSize}
      height={deleteSize}>
      <div className="flow-link-delete-box">
        <button type="button" className="flow-link-delete"
          data-testid="flow-link-delete"
          data-delete-link={data.id}
          aria-label="删除连线"
          title="删除连线"
          style={{ width: deleteSize, height: deleteSize, '--delete-icon-size': `${deleteIconSize}px` }}
          onPointerDown={(/** @type {any} */ event) => event.stopPropagation()}
          onClick={(/** @type {any} */ event) => {
            event.stopPropagation();
            cancelFollow();
            void actions?.deleteLink?.(data.id);
          }}>
          <Glyph name="X" size={deleteIconSize} className="" ref={undefined} />
        </button>
      </div>
    </foreignObject>}
  </g>;
});

export const BoardArrivalGlow = memo(function BoardArrivalGlow(/** @type {any} */ { board, arrival }) {
  const gradId = useId();
  const geometry = useMemo(() => {
    if (!arrival || !board) return null;
    return buildDualPerimeterPaths({
      width: board.w,
      height: board.h,
      radius: board.device?.radius ?? 0,
      point: arrival.arrivalPoint,
      side: arrival.targetSide ?? 'left',
    });
  }, [arrival, board]);

  if (!arrival || !geometry) return null;
  const { start, end, cwPath, ccwPath, fullPath } = geometry;

  return (
    <BoardArrivalLayer
      key={arrival.seq}
      width={board.w}
      height={board.h}
      linkId={arrival.linkId}
      start={start}
      end={end}
    >
      <defs>
        <linearGradient
          id={gradId}
          gradientUnits="userSpaceOnUse"
          x1={start.x}
          y1={start.y}
          x2={end.x}
          y2={end.y}
        >
          <stop offset="0%" stopColor="var(--flow-arrival-start)" />
          <stop offset="52%" stopColor="var(--flow-arrival-mid)" />
          <stop offset="100%" stopColor="var(--flow-arrival-end)" />
        </linearGradient>
      </defs>
      <path d={cwPath} pathLength="1" className="ui-board-arrival-halo" stroke={`url(#${gradId})`} />
      <path d={ccwPath} pathLength="1" className="ui-board-arrival-halo" stroke={`url(#${gradId})`} />
      <path d={cwPath} pathLength="1" className="ui-board-arrival-ribbon" data-arrival-branch="cw" stroke={`url(#${gradId})`} />
      <path d={ccwPath} pathLength="1" className="ui-board-arrival-ribbon" data-arrival-branch="ccw" stroke={`url(#${gradId})`} />
      <path d={fullPath} className="ui-board-arrival-reduced" stroke={`url(#${gradId})`} />
    </BoardArrivalLayer>
  );
});
