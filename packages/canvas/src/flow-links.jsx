import React, { memo } from 'react';
import './flow-links.css';

export const FlowLink = memo(function FlowLink({ sourceX, sourceY, targetX, targetY, data }) {
  const handle = (targetX - sourceX) * 0.46;
  const path = data.from === data.to
    ? `M ${sourceX} ${sourceY} C ${sourceX + 72} ${sourceY - 144}, ${targetX - 72} ${targetY - 144}, ${targetX} ${targetY}`
    : `M ${sourceX} ${sourceY} C ${sourceX + handle} ${sourceY}, ${targetX - handle} ${targetY}, ${targetX} ${targetY}`;
  return <path d={path} className="flow-link" data-link-from={data.from} data-link-to={data.to}>
    {data.label && <title>{data.label}</title>}
  </path>;
});
