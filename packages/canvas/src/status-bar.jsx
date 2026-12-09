import React from 'react';
import { CircleHelp } from 'lucide-react';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { HistoryActions } from './board-properties';
import { ZoomMenu } from './canvas-toolbar';
import { WorkspaceSlot } from './workspace-slots';

export function ConnectionStatus({ connected, announce = false }) {
  const connection = connected ? '服务已连接' : '服务连接中断';
  return <span className="workspace-connection" data-connected={connected} role={announce ? 'status' : undefined}
    aria-hidden={!announce || undefined} aria-label={announce ? connection : undefined} title={connection} />;
}

export function StatusBar({ connected, registry, controlsRef, agents }) {
  return <footer className="workspace-statusbar" aria-label="工作区状态">
    <WorkspaceSlot name="status-left" registry={registry}>
      <ConnectionStatus connected={connected} announce />
    </WorkspaceSlot>
    <WorkspaceSlot name="status-agents" registry={registry}>{agents}</WorkspaceSlot>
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
    <IconButton className="workspace-pill" size="sm" variant="ghost" label="打开快捷键一览" tooltip="快捷键一览"
      aria-keyshortcuts="?" icon={<Icon icon={CircleHelp} />} onClick={onHelp} />
  </>;
}
