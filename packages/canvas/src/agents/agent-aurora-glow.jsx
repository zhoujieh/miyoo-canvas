import React, { memo } from 'react';
import '../ui/agent-presence.css';

export const DEFAULT_RAINBOW_STOPS = [
  'hsl(0, 88%, 68%)',
  'hsl(42, 92%, 64%)',
  'hsl(158, 74%, 56%)',
  'hsl(198, 90%, 62%)',
  'hsl(272, 86%, 68%)',
];

/**
 * 轻量纯 CSS 柔和彩虹流光层（对齐 Magic UI Rainbow Button 视觉语言）：
 * - board 变体：画板四周边框柔和流动彩虹细边 + 外围低饱和弥散柔光晕；
 * - element 变体：无边框，仅在元素区域覆盖一层柔和流动的半透明光效蒙层。
 */
export const AgentAuroraGlow = memo(function AgentAuroraGlow({
  active = true,
  variant = 'element',
  className = '',
  style,
}) {
  if (!active) return null;
  const mergedClass = className ? `agent-aurora-glow ${className}` : 'agent-aurora-glow';
  return (
    <div
      className={mergedClass}
      data-rainbow="true"
      data-aurora-variant={variant}
      aria-hidden="true"
      style={style}
    />
  );
});
