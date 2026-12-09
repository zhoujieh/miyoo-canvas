import React, { memo, useState } from 'react';
import { EdgeLabelRenderer } from '@xyflow/react';
import { EdgeLabel } from './ui';
import './flow-links.css';

export const FlowLink = memo(function FlowLink({ data, zoom }) {
  const [hover, setHover] = useState(false);
  const { route, path, labels } = data;
  const [{ x: sx, y: sy }] = route.points;
  const { x: tx, y: ty } = route.points.at(-1);
  const approach = route.points.at(-2);
  if (zoom === null) return <path d={path} className="flow-link" data-link-from={data.from} data-link-to={data.to} />;

  const radius = Math.max(2.25, 3.2 * zoom) / zoom;
  const arrow = Math.max(2.8, 3.5 * zoom) / zoom;
  const dx = Math.sign(tx - approach.x), dy = Math.sign(ty - approach.y);
  const backX = tx - dx * arrow * 1.8, backY = ty - dy * arrow * 1.8;
  const arrowPath = `M ${backX - dy * arrow} ${backY + dx * arrow} L ${tx} ${ty} ${backX + dy * arrow} ${backY - dx * arrow}`;
  const label = data.label && labels(zoom).get(data.id);
  const follow = () => data.onFollow(data.to);

  return <><g className="flow-link-group" data-link-from={data.from} data-link-to={data.to}
    data-link-id={data.id} data-link-crossing={route.crossing.join(',') || undefined}
    onPointerEnter={() => setHover(true)} onPointerLeave={event => {
      if (event.relatedTarget?.closest?.('.flow-link-label-frame')?.dataset.linkLabelFor !== data.id) setHover(false);
    }}>
    <path d={path} className="flow-link" data-route="" />
    {label && zoom < 0.6 && <path d={path} className="flow-link-hover-track" aria-hidden="true" />}
    <circle className="flow-link flow-link-dot" cx={sx} cy={sy} r={radius} />
    <circle className="flow-link flow-link-dot" cx={tx} cy={ty} r={radius} />
    <path d={arrowPath} className="flow-link" />
    <path d={arrowPath} className="flow-link-hit" aria-hidden="true"
      onPointerDown={event => event.stopPropagation()} onClick={follow} />
  </g>
    {label && (zoom >= 0.6 || hover) && <EdgeLabelRenderer>
      <div className="flow-link-label-frame" data-link-label-for={data.id}
        style={{ left: label.x, top: label.y }} onPointerLeave={() => setHover(false)}>
        <EdgeLabel text={data.label} className="flow-link-label" aria-label={'查看下一步：' + data.targetTitle}
          onPointerDown={event => event.stopPropagation()} onClick={follow} />
      </div>
    </EdgeLabelRenderer>}
  </>;
});
