import React, { memo } from 'react';
import { EdgeLabel } from './ui';
import './flow-links.css';

function labelPosition(x, y, zoom, boards) {
  const halfWidth = 48 / zoom, halfHeight = 12 / zoom;
  const overlaps = ([px, py], board) => px - halfWidth < board.x + board.w && px + halfWidth > board.x
    && py - halfHeight < board.y + board.h && py + halfHeight > board.y;
  const center = [x, y];
  const blocking = boards.filter(board => overlaps(center, board));
  if (!blocking.length) return { x, y };
  const gap = 4 / zoom;
  const candidates = blocking.flatMap(board => [
    [board.x - halfWidth - gap, y], [board.x + board.w + halfWidth + gap, y],
    [x, board.y - halfHeight - gap], [x, board.y + board.h + halfHeight + gap],
  ]).toSorted(([ax, ay], [bx, by]) => Math.hypot(ax - x, ay - y) - Math.hypot(bx - x, by - y));
  const [px, py] = candidates.find(candidate => !boards.some(board => overlaps(candidate, board))) ?? center;
  return { x: px, y: py };
}

export const FlowLink = memo(function FlowLink({ sourceX: sx, sourceY: sy, targetX: tx, targetY: ty, data, zoom }) {
  const self = data.from === data.to;
  const handle = (tx - sx) * 0.46;
  const bend = self ? 144 : 0;
  const path = `M ${sx} ${sy} C ${sx + (self ? 72 : handle)} ${sy - bend}, ${tx - (self ? 72 : handle)} ${ty - bend}, ${tx} ${ty}`;

  if (zoom === null) return <path d={path} className="flow-link" data-link-from={data.from} data-link-to={data.to} />;

  const radius = Math.max(2.25, 3.2 * zoom) / zoom;
  const arrow = Math.max(2.8, 3.5 * zoom) / zoom;
  const arrowBack = tx - (tx < sx && !self ? -1 : 1) * arrow * 1.8;
  const arrowPath = `M ${arrowBack} ${ty - arrow} L ${tx} ${ty} ${arrowBack} ${ty + arrow}`;
  // 对称的控制点使 t=0.5 正好位于左右端点之间。
  const midX = (sx + tx) / 2;
  const midY = (sy + ty) / 2 - 0.75 * bend;
  const label = data.label ? labelPosition(midX, midY, zoom, data.boards) : undefined;
  const follow = () => data.onFollow(data.to);

  return <g className="flow-link-group" data-link-from={data.from} data-link-to={data.to}>
    <path d={path} className="flow-link" />
    {label && zoom < 0.6 && <path d={path} className="flow-link-hover-track" aria-hidden="true" />}
    <circle className="flow-link flow-link-dot" cx={sx} cy={sy} r={radius} />
    <circle className="flow-link flow-link-dot" cx={tx} cy={ty} r={radius} />
    <path d={arrowPath} className="flow-link" />
    <path d={arrowPath} className="flow-link-hit" aria-hidden="true"
      onPointerDown={event => event.stopPropagation()} onClick={follow} />
    {label && <foreignObject className="flow-link-label-frame" x={label.x - 48 / zoom} y={label.y - 12 / zoom}
      width={96 / zoom} height={24 / zoom}>
      <div className="flow-link-label-box">
        <EdgeLabel text={data.label} className="flow-link-label" aria-label={'查看下一步：' + data.targetTitle}
          onPointerDown={event => event.stopPropagation()} onClick={follow} />
      </div>
    </foreignObject>}
  </g>;
});
