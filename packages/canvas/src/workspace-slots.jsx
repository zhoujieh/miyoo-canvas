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
