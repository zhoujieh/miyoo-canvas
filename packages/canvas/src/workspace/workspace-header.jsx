import React, { useState } from 'react';
import { PanelHeader, Pill, ToolButton, ToolCapsule } from '../ui';
import { Tooltip } from '../ui/controls';
import { overviewId } from './scene-model.mjs';
import { projectUrl } from '../canvas/project-path.mjs';

export function WorkspaceHeader({ title, onToggleScenes, scenesOpen, narrow, sceneId, onStatus, globalSettings = null }) {
  const [opening, setOpening] = useState(false);

  async function openExternal() {
    setOpening(true);
    onStatus('');
    try {
      const response = await fetch(projectUrl('/api/open-external'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scene: sceneId === overviewId ? '.' : sceneId ?? '' }),
      });
      if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        onStatus(result.message || '无法打开系统浏览器');
      }
    } catch {
      onStatus('无法连接画布服务以打开系统浏览器');
    } finally {
      setOpening(false);
    }
  }

  return <>
    <Pill as="header" className="workspace-topbar" data-viewport-edge="top">
      <ToolButton label={narrow ? '切换场景' : '切换场景菜单'}
        className="workspace-scene-trigger" morph={narrow ? 'drawer' : undefined}
        icon={narrow && scenesOpen ? 'X' : 'Menu'} onClick={onToggleScenes}
        aria-keyshortcuts="Meta+. Tab" aria-haspopup={narrow ? 'dialog' : undefined}
        aria-expanded={scenesOpen} aria-controls={narrow ? undefined : 'desktop-scenes'} />
      <h1 className="workspace-title" title={title}>{title}</h1>
    </Pill>
    <ToolCapsule className="workspace-top-actions" groups={[
      {
        id: 'browser', label: '系统浏览器',
        actions: <Tooltip focusTrigger="always" hasHoverIndication={false} placement="below" alignment="center" content="在系统浏览器打开">
          <ToolButton label="在系统浏览器打开" title={undefined} icon="Globe" onClick={openExternal} disabled={opening} />
        </Tooltip>,
      },
      ...(globalSettings ? [{ id: 'settings', label: '全局设置', actions: globalSettings }] : []),
    ]} />
  </>;
}

export function sceneFromAddress() {
  const scene = new URLSearchParams(window.location.search).get('scene');
  // 总览的内部 ID 包含冒号，用一个 schema 保留的值传输。
  return scene === '.' ? overviewId : scene;
}

export function ScenePanelHeader({ expanded, onToggle, narrow }) {
  return <PanelHeader className="workspace-scene-heading" title="场景" actions={<ToolButton
      label={narrow ? '关闭场景菜单' : expanded ? '取消固定' : '固定到左侧'}
      size={16} icon={narrow ? 'X' : expanded ? 'PinOff' : 'Pin'}
      morph={narrow ? undefined : 'pin'}
      selected={narrow ? undefined : expanded} onClick={onToggle} />} />;
}
