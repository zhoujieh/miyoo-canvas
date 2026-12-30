// @ts-check
import React from 'react';
import { KbdCombo as RawKbdCombo, Tooltip as RawTooltip } from '../ui/workspace-controls';

const KbdCombo = /** @type {import('react').ComponentType<any>} */ (RawKbdCombo);
const Tooltip = /** @type {import('react').ComponentType<any>} */ (RawTooltip);

/** @param {{ label: string, shortcut: string | string[], placement?: string, children: any }} props */
export function ShortcutTooltip({ label, shortcut, placement, children }) {
  const keys = Array.isArray(shortcut) ? shortcut : [shortcut];
  const content = <span className="canvas-shortcut-tip"><span>{label}</span><KbdCombo keys={keys} /></span>;
  return <Tooltip focusTrigger="always" hasHoverIndication={false} placement={placement} content={content}>{children}</Tooltip>;
}
