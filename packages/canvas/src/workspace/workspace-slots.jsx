import React, { Fragment } from 'react';
import { createSlotRegistry } from './workspace-registry.mjs';

export const workspaceSlots = createSlotRegistry();

export function WorkspaceSlot({ name, registry, children, ...props }) {
  return <div data-slot={name} {...props}>
    {children}
    {registry.entries(name).map(([id, Extension]) => <Fragment key={id}><Extension /></Fragment>)}
  </div>;
}

export function RightDock({ open = false, registry }) {
  const visible = open && registry.has('right-dock');
  return <aside className="workspace-right-dock" aria-label="扩展面板" data-viewport-edge="right" hidden={!visible}>
    <WorkspaceSlot name="right-dock" registry={registry} />
  </aside>;
}

/**
 * 随行悬浮插件扩展槽（预留给 v0.15.0 #204 悬浮需求文档卡等零侵入挂载，不改主布局骨架）。
 */
export function CompanionFloatSlot({ registry, children = null }) {
  const hasExtensions = Boolean(registry?.has?.('companion-float'));
  if (!hasExtensions && !children) return null;
  return <div className="workspace-companion-float-slot" data-testid="companion-float-slot">
    <WorkspaceSlot name="companion-float" registry={registry}>{children}</WorkspaceSlot>
  </div>;
}
