import React, { memo, useId } from 'react';
import { arrowPathOf, boardBounds, placeEdgeLabel } from './edge-routing.mjs';
import './flow-links.css';

function labelGeometry(text, start, end, zoom, narrower = false) {
  const gap = Math.abs(end - start) * zoom;
  const inset = Math.min(16, Math.max(10, gap * 0.2));
  const fontSize = 10 * (0.65 + 0.35 * zoom);
  const textWidth = Array.from(text).reduce((total, char) =>
    total + (char.codePointAt(0) < 128 ? 0.55 : 1), 0) * fontSize;
  const padding = fontSize * 0.84;
  // 间距过小时沿用胶囊字号和内边距，将标签居中保留在曲线上。
  const preferred = Math.max(gap - 2 * inset - padding, fontSize * 4, textWidth / 2);
  const available = narrower ? Math.min(preferred, Math.max(fontSize * 4, gap - padding - 8 * zoom)) : preferred;
  const lines = Math.max(1, Math.ceil(textWidth / available));
  const height = Math.max(fontSize * 1.9, (lines * 1.2 + 0.36) * fontSize);
  return { width: (available + padding) / zoom, collisionWidth: (Math.min(textWidth, available) + padding) / zoom,
    height: height / zoom, fontSize: fontSize / zoom, allowOffset: true };
}

export function flowLabelPositions(edges, boards) {
  let lastZoom, placed;
  return (id, zoom) => {
    if (zoom !== lastZoom) {
      lastZoom = zoom;
      placed = new Map();
      const occupied = [];
      const obstacles = boards.map(board => boardBounds(board, 4));
      for (const { data } of edges) {
        if (!data.label) continue;
        const start = data.route.start;
        const end = data.route.end;
        let size = labelGeometry(data.label, start.x, end.x, zoom);
        let placement = placeEdgeLabel(data.route, size, obstacles, occupied, { labelPosition: data.labelPosition });
        if (!placement.rest && zoom < 0.6) {
          size = labelGeometry(data.label, start.x, end.x, zoom, true);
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

export const FlowLink = memo(function FlowLink({ sourceX: sx, sourceY: sy, targetX: tx, targetY: ty, data, zoom, selected, hovered, setHovered }) {
  const hitClip = useId();
  const { path, mode } = data.route;
  const attributes = { 'data-link-from': data.from, 'data-link-to': data.to, 'data-link-route': mode };
  // 与 React Flow 的视口变换使用同一个缩放快照。
  const strokeWidth = 1.5 / zoom;
  if (zoom < 0.12) return data.adornment ? null :
    <path d={path} className="flow-link" strokeWidth={strokeWidth} {...attributes} />;

  const label = data.label && data.labelAt(data.id, zoom);
  const position = label && (label.rest ?? label.active);
  const compact = zoom < 0.6 || !label?.rest;
  const follow = () => data.onFollow(data.to);
  if (!data.adornment) return <g {...attributes} data-compact-link={compact && !selected && !hovered ? "" : undefined}
    data-link-label-hidden={data.label && !position ? '' : undefined} style={{ '--flow-link-focus': 2 / zoom + 'px' }}>
    <path d={path} className="flow-link" strokeWidth={strokeWidth} />
    {position && compact && <path d={path} className="flow-link-hover-track" strokeWidth={12 / zoom} aria-hidden="true" />}
    {position && <foreignObject className="flow-link-label-frame" x={position.center.x - label.width / 2}
      y={position.center.y - label.height / 2} width={label.width} height={label.height}>
      <div className="flow-link-label-box">
        <button type="button" className="flow-link-label" aria-label={'查看下一步：' + data.targetTitle}
          onPointerDown={event => event.stopPropagation()} onClick={follow}
          style={{ fontSize: label.fontSize }}>{data.label}</button>
      </div>
    </foreignObject>}
  </g>;

  const radius = 4 / zoom;
  const arrow = 3.5 / zoom;
  const direction = data.route.direction;
  const arrowPath = arrowPathOf({ x: tx, y: ty }, direction, arrow);
  // 限制透明命中区的向内延伸，保留 12px 描边在画板外的可点击范围。
  const inside = 3 / zoom;
  const outside = arrow * 1.8 + 12 / zoom;
  const height = arrow + 12 / zoom;
  return <g data-link-adornment={data.id}>
    <clipPath id={hitClip}>
      <rect x={tx - (direction.x >= 0 ? outside : inside)} y={ty - height} width={outside + inside} height={2 * height} />
    </clipPath>
    {!data.hasLead && <circle className="flow-link flow-link-dot" cx={sx} cy={sy} r={radius} strokeWidth={strokeWidth} />}
    <path d={arrowPath} className="flow-link" strokeWidth={strokeWidth} />
    <path d={arrowPath} className="flow-link-hit" strokeWidth={12 / zoom} clipPath={`url(#${hitClip})`} aria-hidden="true"
      onPointerEnter={() => setHovered(data.id)} onPointerLeave={() => setHovered(null)}
      onPointerDown={event => event.stopPropagation()} onClick={follow} />
  </g>;
});
