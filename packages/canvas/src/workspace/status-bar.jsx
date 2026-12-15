import React from 'react';
import { Glyph } from '../ui/icons';
import { HStack, IconButton } from '../ui/controls';
import { HistoryActions } from '../board/board-properties';
import { ShortcutTooltip } from './shortcut-tooltip';
import { ZoomMenu } from '../canvas/canvas-toolbar';
import { WorkspaceSlot } from './workspace-slots';
import { Presence } from '../ui/motion';
import { Pill } from '../ui';
import { ThemeToggle } from './theme-toggle';

export function ConnectionStatus({ connected, hasAgents = false, agents = null }) {
  const isConnected = Boolean(connected);
  const connection = isConnected ? '服务已连接' : '服务连接中断';
  const anyAgents = hasAgents || Boolean(agents?.props?.agents?.length);
  const compact = Boolean(isConnected && anyAgents);
  return <Pill className="workspace-connection" data-connected={isConnected} data-compact-agents={compact || undefined}
    aria-label={compact ? `${connection}，已连接 Agent` : undefined}>
    <span className={compact ? 'ui-sr-only' : 'workspace-connection-label'} key={connection} role="status" aria-label={connection}>{connection}</span>
    {agents}
  </Pill>;
}

export function StatusBar({ connected, hasAgents = false, registry, controlsRef, agents, message, changeSheetTrigger = null }) {
  return <footer className="workspace-statusbar" aria-label="工作区状态">
    <WorkspaceSlot name="status-left" registry={registry}>
      <HStack align="center" gap={0.5}>
        <ConnectionStatus connected={connected} hasAgents={hasAgents} agents={agents} />
        {changeSheetTrigger}
        <ThemeToggle />
      </HStack>
      <span role="status"><Presence show={Boolean(message)} as="span" motion="notice"><Pill className="workspace-pill">{message}</Pill></Presence></span>
    </WorkspaceSlot>
    <WorkspaceSlot name="status-agents" registry={registry} />
    <WorkspaceSlot name="status-right" registry={registry}>
      <div ref={controlsRef} className="workspace-status-controls" data-viewport-edge="bottom" />
    </WorkspaceSlot>
  </footer>;
}

export function CanvasStatusActions({ history, styleHistory, zoom, onZoom, onZoomCommand, onHelp }) {
  return <>
    <div className="workspace-pill workspace-history">
      <HistoryActions history={history} subject={history === styleHistory ? '样式修改' : '属性修改'} />
    </div>
    <ZoomMenu percent={Math.round(zoom * 100)} onZoom={onZoom} onZoomCommand={onZoomCommand} />
    <ShortcutTooltip label="快捷键一览" shortcut="?">
      <IconButton className="workspace-pill" size="sm" variant="ghost" label="打开快捷键一览"
        aria-keyshortcuts="?" icon={<Glyph name="CircleHelp" />} onClick={onHelp} />
    </ShortcutTooltip>
  </>;
}
