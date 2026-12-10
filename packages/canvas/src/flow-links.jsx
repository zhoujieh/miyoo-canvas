import React, { memo } from 'react';
import './flow-links.css';

function labelGeometry(text, start, end, zoom) {
  const gap = (end - start) * zoom;
  const inset = Math.min(16, Math.max(10, gap * 0.2));
  const fontSize = 10 * (0.65 + 0.35 * zoom);
  const textWidth = Array.from(text).reduce((total, char) =>
    total + (char.codePointAt(0) < 128 ? 0.55 : 1), 0) * fontSize;
  const padding = fontSize * 0.84;
  // 间距过小时沿用胶囊字号和内边距，将标签居中保留在曲线上。
  const available = Math.max(gap - 2 * inset - padding, fontSize * 4, textWidth / 2);
  const lines = Math.max(1, Math.ceil(textWidth / available));
  const height = Math.max(fontSize * 1.9, (lines * 1.2 + 0.36) * fontSize);
  return { width: (available + padding) / zoom, height: height / zoom, fontSize: fontSize / zoom };
}

export const FlowLink = memo(function FlowLink({ sourceX: sx, sourceY: sy, targetX: tx, targetY: ty, data, zoom, selected }) {
  const self = data.from === data.to;
  const handle = (tx - sx) * 0.46;
  const bend = self ? 144 : 0;
  const path = `M ${sx} ${sy} C ${sx + (self ? 72 : handle)} ${sy - bend}, ${tx - (self ? 72 : handle)} ${ty - bend}, ${tx} ${ty}`;

  if (zoom === null) return <path d={path} className="flow-link" data-link-from={data.from} data-link-to={data.to} />;

  const radius = Math.max(2.25, 3.2 * zoom) / zoom;
  const arrow = Math.max(2.8, 3.5 * zoom) / zoom;
  const arrowBack = tx - (tx < sx && !self ? -1 : 1) * arrow * 1.8;
  const arrowPath = `M ${arrowBack} ${ty - arrow} L ${tx} ${ty} ${arrowBack} ${ty + arrow}`;
  const label = data.label ? labelGeometry(data.label, sx, tx, zoom) : undefined;
  // 对称的控制点使 t=0.5 正好位于左右端点之间。
  const midX = (sx + tx) / 2;
  const midY = (sy + ty) / 2 - 0.75 * bend;
  const follow = () => data.onFollow(data.to);

  return <g data-compact-link={zoom < 0.6 && !selected ? "" : undefined}
    data-link-from={data.from} data-link-to={data.to} style={{ '--flow-link-focus': 2 / zoom + 'px' }}>
    <path d={path} className="flow-link" />
    {label && zoom < 0.6 && <path d={path} className="flow-link-hover-track" aria-hidden="true" />}
    <circle className="flow-link flow-link-dot" cx={sx} cy={sy} r={radius} />
    <circle className="flow-link flow-link-dot" cx={tx} cy={ty} r={radius} />
    <path d={arrowPath} className="flow-link" />
    <path d={arrowPath} className="flow-link-hit" aria-hidden="true"
      onPointerDown={event => event.stopPropagation()} onClick={follow} />
    {label && <foreignObject className="flow-link-label-frame" x={midX - label.width / 2} y={midY - label.height / 2}
      width={label.width} height={label.height}>
      <div className="flow-link-label-box">
        <button type="button" className="flow-link-label" aria-label={'查看下一步：' + data.targetTitle}
          onPointerDown={event => event.stopPropagation()} onClick={follow}
          style={{ fontSize: label.fontSize }}>{data.label}</button>
      </div>
    </foreignObject>}
  </g>;
});
