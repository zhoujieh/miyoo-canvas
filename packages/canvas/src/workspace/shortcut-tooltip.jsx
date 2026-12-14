import React from 'react';
import { KbdCombo, Tooltip } from '../ui/controls';

export function ShortcutTooltip({ label, shortcut, placement, children }) {
  const keys = Array.isArray(shortcut) ? shortcut : [shortcut];
  const content = <span className="canvas-shortcut-tip"><span>{label}</span><KbdCombo keys={keys} /></span>;
  return <Tooltip focusTrigger="always" hasHoverIndication={false} placement={placement} content={content}>{children}</Tooltip>;
}
