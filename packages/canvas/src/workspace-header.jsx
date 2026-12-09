import React from 'react';
import { Menu, Pin, PinOff, X } from 'lucide-react';
import { WorkspaceSlot } from './workspace-slots';
import { PanelHeader, Pill, ToolButton } from './ui';

export function WorkspaceHeader({ title, onToggleScenes, scenesOpen, narrow }) {
  return <Pill as="header" className="workspace-topbar" data-viewport-edge="top">
      <ToolButton label={narrow ? '切换场景' : '切换场景菜单'}
        className="workspace-scene-trigger" icon={Menu} onClick={onToggleScenes}
        aria-keyshortcuts="Meta+. Tab" aria-haspopup={narrow ? 'dialog' : undefined}
        aria-expanded={scenesOpen} aria-controls={narrow ? undefined : 'desktop-scenes'} />
      <h1 className="workspace-title" title={title}>{title}</h1>
  </Pill>;
}

export function ScenePanelHeader({ pinned, onToggle, registry, narrow, children }) {
  return <div className="workspace-scene-heading">
    <PanelHeader title="场景" actions={<ToolButton label={narrow ? '关闭场景菜单' : pinned ? '收起场景菜单' : '钉住场景菜单'}
      icon={narrow ? X : pinned ? PinOff : Pin} onClick={onToggle} />} />
    <WorkspaceSlot name="left-entry" registry={registry}>{children}</WorkspaceSlot>
  </div>;
}
