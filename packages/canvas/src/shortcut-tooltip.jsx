import React from 'react';
import { Tooltip } from '@astryxdesign/core/Tooltip';

export function ShortcutTooltip({ label, shortcut, children }) {
  return <Tooltip focusTrigger="always" content={<span className="canvas-shortcut-tip"><span>{label}</span><kbd>{shortcut}</kbd></span>}>{children}</Tooltip>;
}
