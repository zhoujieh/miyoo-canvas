// @ts-check
import React, { Fragment } from 'react';
import {
  createLeftTopSlotRegistry,
  createNewMenuRegistry,
  createRightPaneRegistry,
  createSlotRegistry,
} from './workspace-registry.mjs';

export const workspaceSlots = createSlotRegistry();
export const workspaceLeftTopSlots = createLeftTopSlotRegistry();
export const workspaceRightPanes = createRightPaneRegistry();
export const workspaceNewMenu = createNewMenuRegistry();

/** @param {any} props */
export function WorkspaceSlot({ name, registry, children, ...props }) {
  const entries = registry?.entries?.(name) ?? [];
  return <div data-slot={name} {...props}>
    {children}
    {entries.map((/** @type {[string, any, number?]} */ [id, Extension, priority = 0]) => (
      <span key={id} className="workspace-slot-item" data-status-priority={priority < 0 ? 'low' : 'normal'}>
        <Extension />
      </span>
    ))}
  </div>;
}

/**
 * 左栏上部固定扩展槽（topSlot）：兼容展开态与 48px 窄条图标态；无挂载时不渲染、不占高度。
 * @param {{ registry: any, collapsed?: boolean, isPublicReview?: boolean }} props
 */
export function LeftTopSlot({ registry, collapsed = false, isPublicReview = false }) {
  const entries = (registry?.entries?.() ?? [])
    .filter((/** @type {any} */ entry) => !isPublicReview || entry.showInPublicReview === true);
  if (entries.length === 0) return null;
  return (
    <div className="workspace-left-top-slot" data-slot="left-top" data-collapsed={collapsed || undefined}>
      {entries.map((/** @type {{ id: string, render: any }} */ { id, render: Render }) => (
        <Fragment key={id}><Render collapsed={collapsed} /></Fragment>
      ))}
    </div>
  );
}
