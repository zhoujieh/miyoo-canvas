import React from 'react';
import { Menu, Pin, PinOff, X } from 'lucide-react';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { WorkspaceSlot } from './workspace-slots';

export function WorkspaceHeader({ title, onToggleScenes, scenesOpen, narrow }) {
  return <header className="workspace-topbar workspace-pill" data-viewport-edge="top">
    <HStack align="center" gap={1}>
      <IconButton size="sm" variant="ghost" label={narrow ? title + ' · 切换场景' : '切换场景菜单'}
        className="workspace-scene-trigger" icon={<Icon icon={Menu} />} onClick={onToggleScenes}
        aria-keyshortcuts="Meta+. Tab" aria-haspopup={narrow ? 'dialog' : undefined}
        aria-expanded={scenesOpen} aria-controls={narrow ? undefined : 'desktop-scenes'} />
      <Heading level={1} maxLines={1} className="workspace-title">{title}</Heading>
    </HStack>
  </header>;
}

export function ScenePanelHeader({ title, pinned, onToggle, registry, narrow, status, children }) {
  return <header className="workspace-scene-heading">
    <HStack align="center" gap={1} justify="between">
      <HStack align="center" gap={1} className="workspace-scene-project">
        <Heading level={2} maxLines={1} className="panel-title">{title}</Heading>
        {status}
      </HStack>
      <IconButton size="sm" variant="ghost" label={narrow ? '关闭场景菜单' : pinned ? '收起场景菜单' : '钉住场景菜单'}
        icon={<Icon icon={narrow ? X : pinned ? PinOff : Pin} />} onClick={onToggle} />
    </HStack>
    <WorkspaceSlot name="left-entry" registry={registry}>{children}</WorkspaceSlot>
  </header>;
}
