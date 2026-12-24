import React, { useSyncExternalStore } from 'react';
import { AgentPlaceholderGlyph, Glyph } from '../ui/icons';
import { Button, HStack, IconButton } from '../ui/controls';
import { HistoryActions } from '../board/board-properties';
import { ShortcutTooltip } from './shortcut-tooltip';
import { ZoomMenu } from '../canvas/canvas-toolbar';
import { WorkspaceSlot } from './workspace-slots';
import { Presence } from '../ui/motion';
import { Pill } from '../ui';

export function ConnectionStatus({ connected, hasAgents = false, agents = null }) {
  const isConnected = Boolean(connected);
  if (!isConnected) {
    return <Pill className="workspace-connection" data-connected="false" role="status" aria-label="服务连接中断">
      <span className="workspace-connection-label">服务连接中断</span>
    </Pill>;
  }
  return <Pill className="workspace-connection" data-connected="true" data-icon-only="true"
    data-single-icon={!hasAgents || undefined}
    role="status"
    aria-label={hasAgents ? '已连接 Agent' : '未连接 Agent'}>
    {agents ?? (
      <span className="agent-placeholder-circle" aria-hidden="true">
        <AgentPlaceholderGlyph size={22} />
      </span>
    )}
  </Pill>;
}

export function StatusBar({ connected, hasAgents = false, registry, controlsRef, agents, message, changeSheetTrigger = null, showConnectionStatus = true }) {
  const toast = typeof message === 'string'
    ? (message ? { text: message } : null)
    : (message?.text ? message : null);

  return <footer className="workspace-statusbar" aria-label="工作区状态">
    <WorkspaceSlot name="status-left" registry={registry}>
      {(changeSheetTrigger || showConnectionStatus) && (
        <HStack align="center" gap={0.5}>
          {changeSheetTrigger ?? <ConnectionStatus connected={connected} hasAgents={hasAgents} agents={agents} />}
        </HStack>
      )}
    </WorkspaceSlot>
    <WorkspaceSlot name="status-agents" registry={registry} />
    <WorkspaceSlot name="status-right" registry={registry}>
      <div ref={controlsRef} className="workspace-status-controls" data-viewport-edge="bottom" />
    </WorkspaceSlot>
    <div className="workspace-toast-anchor" role="status" aria-live="polite" data-testid="workspace-toast-region">
      <Presence show={Boolean(toast)} as="div" motion="notice">
        {toast && (
          <Pill className="workspace-pill workspace-toast" data-testid="workspace-toast"
            data-toast-kind={toast.kind || undefined}>
            <span className="workspace-toast-text">{toast.text}</span>
            {toast.action && (
              <Button size="sm" variant="ghost" className="workspace-toast-action"
                data-testid="workspace-toast-action"
                isDisabled={Boolean(toast.action.disabled)}
                onClick={toast.action.onClick}>
                {toast.action.label}
              </Button>
            )}
            {toast.onClose && (
              <IconButton size="sm" variant="ghost" className="workspace-toast-close"
                data-testid="workspace-toast-close"
                label="关闭提示"
                icon={<Glyph name="X" size={14} />}
                onClick={toast.onClose} />
            )}
          </Pill>
        )}
      </Presence>
    </div>
  </footer>;
}

const noopSubscribe = () => () => {};

function CanvasZoomControl({ zoom = 1, cameraStore = null, onZoom, onZoomCommand }) {
  const percent = useSyncExternalStore(
    cameraStore ? cameraStore.subscribe : noopSubscribe,
    () => Math.round((cameraStore ? cameraStore.getSnapshot().zoom : zoom) * 100),
    () => Math.round((cameraStore ? cameraStore.getSnapshot().zoom : zoom) * 100),
  );
  return <ZoomMenu percent={percent} onZoom={onZoom} onZoomCommand={onZoomCommand} />;
}

export function CanvasStatusActions({ history, styleHistory, zoom = 1, cameraStore = null, onZoom, onZoomCommand, onHelp }) {
  return <>
    <div className="workspace-pill workspace-history">
      <HistoryActions history={history} subject={history === styleHistory ? '样式修改' : '属性修改'} />
    </div>
    <CanvasZoomControl zoom={zoom} cameraStore={cameraStore} onZoom={onZoom} onZoomCommand={onZoomCommand} />
    <ShortcutTooltip label="快捷键一览" shortcut="?">
      <IconButton className="workspace-pill" size="sm" variant="ghost" label="打开快捷键一览"
        aria-keyshortcuts="?" icon={<Glyph name="CircleHelp" />} onClick={onHelp} />
    </ShortcutTooltip>
  </>;
}
