import React from 'react';

/**
 * BranchedMenu 圆角分支树 SVG 层（收口于 src/ui/ 以遵守图标与矢量来源边界）。
 */
export function BranchedTreeSvg({ metrics, items, activeId }) {
  if (!items?.length || !(metrics?.bodyH > 0)) return null;
  return (
    <svg
      className="bm-svg"
      viewBox={`0 0 ${metrics.indent} ${metrics.bodyH}`}
      aria-hidden="true"
    >
      {metrics.trunkPath && <path className="bm-path-base" d={metrics.trunkPath} />}
      {metrics.branches.map((branch, index) => (
        <path key={`base-${items[index].id}`} className="bm-path-base" d={branch.branchPath} />
      ))}
      {metrics.branches.map((branch, index) => {
        const isActive = items[index].id === activeId;
        return (
          <path
            key={`reach-${items[index].id}`}
            className="bm-path-active"
            d={branch.reachPath}
            style={{
              strokeDasharray: branch.length,
              strokeDashoffset: isActive ? 0 : branch.length,
            }}
          />
        );
      })}
    </svg>
  );
}
