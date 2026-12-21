import React, { useEffect, useRef, useState } from 'react';
import { PanelHeader, PanelShell, Pill, ToolButton, ToolCapsule } from '../ui';
import { DropdownMenu, LayoutPanel, ResizeHandle, Tooltip } from '../ui/controls';
import { Glyph } from '../ui/icons';
import { MOTION_PRESETS, getPanelMotionProps, motion, useReducedMotion, useSelectionMarker } from '../ui/motion';
import { overviewId } from './scene-model.mjs';
import { isEmbeddedHostBrowser } from './host-browser.mjs';
import { ThemeToggle } from './theme-toggle';
import { projectUrl } from '../canvas/project-path.mjs';

export function WorkspaceHeader({ title, onToggleScenes, scenesOpen, narrow, sceneId, onStatus, serviceLogin = null, globalSettings = null }) {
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

  const showOpenExternal = isEmbeddedHostBrowser();
  const topActionGroups = [
    ...(showOpenExternal ? [{
      id: 'browser', label: '系统浏览器',
      actions: <Tooltip focusTrigger="always" hasHoverIndication={false} placement="below" alignment="center" content="在系统浏览器打开">
        <ToolButton label="在系统浏览器打开" title={undefined} icon="Globe" onClick={openExternal} disabled={opening} />
      </Tooltip>,
    }] : []),
    ...(serviceLogin ? [{ id: 'service-login', label: '登录服务账号', actions: serviceLogin }] : []),
    { id: 'theme', label: '主题切换', actions: <ThemeToggle inCapsule /> },
    ...(globalSettings ? [{ id: 'settings', label: '全局设置', actions: globalSettings }] : []),
  ];

  return <>
    <Pill as="header" className="workspace-topbar" data-viewport-edge="top">
      <ToolButton label={narrow ? '切换场景' : '切换场景菜单'}
        className="workspace-scene-trigger" morph="drawer"
        pathAnimate animateState={Boolean(scenesOpen)}
        icon={scenesOpen ? 'X' : 'Menu'} onClick={onToggleScenes}
        aria-keyshortcuts="Meta+. Tab" aria-haspopup={narrow ? 'dialog' : undefined}
        aria-expanded={scenesOpen} aria-controls={narrow ? undefined : 'desktop-scenes'} />
      <h1 className="workspace-title" title={title}>{title}</h1>
    </Pill>
    {topActionGroups.length > 0 && <ToolCapsule className="workspace-top-actions" groups={topActionGroups} />}
  </>;
}

export function sceneFromAddress() {
  const scene = new URLSearchParams(window.location.search).get('scene');
  // 总览的内部 ID 包含冒号，用一个 schema 保留的值传输。
  return scene === '.' ? overviewId : scene;
}

export function ScenePanelHeader({ onToggle, narrow, onCreateScene, onCreateCategory }) {
  const createItems = [
    ...(onCreateScene ? [{ id: 'create-scene', label: '新建场景', icon: <Glyph name="Plus" />, onClick: onCreateScene }] : []),
    ...(onCreateCategory ? [{ id: 'create-category', label: '新建分组', icon: <Glyph name="Folder" />, onClick: onCreateCategory }] : []),
  ];
  return <PanelHeader className="workspace-scene-heading" title="场景"
    actions={<>
      {createItems.length > 0 && (createItems.length > 1 ? (
        <DropdownMenu placement="below" alignment="end" presentation="popover" hasChevron={false} menuWidth={140}
          renderTrigger={props => <ToolButton {...props} label="新建" size={16} icon="Plus" data-testid="scene-nav-add-group" />}
          items={createItems} />
      ) : (
        <Tooltip focusTrigger="always" hasHoverIndication={false} placement="below" content="新建场景">
          <ToolButton label="新建场景" size={16} icon="Plus" data-testid="scene-nav-add-group" onClick={onCreateScene} />
        </Tooltip>
      ))}
      {narrow && <ToolButton label="关闭场景菜单" size={16} icon="X" onClick={onToggle} />}
    </>} />;
}

function SceneEdgeTrigger({ open, onOpen, trigger }) {
  return <button ref={trigger} type="button" className="scene-edge-trigger"
    aria-label="打开场景菜单" aria-expanded={open} aria-controls="desktop-scenes"
    onFocus={onOpen} onClick={onOpen}
    onPointerEnter={event => { if (event.pointerType === 'mouse' && event.buttons === 0) onOpen(); }}>
      <span className="scene-edge-mark" aria-hidden="true"><Glyph name="ChevronRight" size={16} /></span>
  </button>;
}

export function DesktopScenePanel({ expanded, temporary, setTemporary, resizable, header, empty, current, children }) {
  const trigger = useRef(null);
  const region = useRef(null);
  const resizingRef = useRef(false);
  useSelectionMarker(region, current);
  useEffect(() => {
    function endResize() { resizingRef.current = false; }
    window.addEventListener('pointerup', endResize, true);
    window.addEventListener('pointercancel', endResize, true);
    return () => {
      window.removeEventListener('pointerup', endResize, true);
      window.removeEventListener('pointercancel', endResize, true);
    };
  }, []);
  useEffect(() => {
    if (expanded || !temporary) return;
    function escape(event) {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open], [popover]:popover-open')) return;
      if (region.current?.contains(document.activeElement)) trigger.current?.focus();
      event.preventDefault();
      setTemporary(false);
    }
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, [expanded, temporary, setTemporary]);
  const open = expanded || temporary;
  const reduced = Boolean(useReducedMotion());
  const panelMotion = getPanelMotionProps(open, { reduced, preset: MOTION_PRESETS.panelLeft });
  return <div ref={region} className="scene-panel-region" onPointerLeave={event => {
    if (resizingRef.current) return;
    if (event.pointerType === 'mouse') setTemporary(false);
  }} onBlur={event => {
    if (resizingRef.current) return;
    if (!event.currentTarget.contains(event.relatedTarget)) setTemporary(false);
  }}>
    {!expanded && <SceneEdgeTrigger trigger={trigger} open={open} onOpen={() => setTemporary(true)} />}
    <motion.div id="desktop-scenes" className="desktop-panel desktop-panel--left" data-viewport-edge="left"
      data-motion-managed="" inert={!open} data-compact-scene-panel="" {...panelMotion}>
      <LayoutPanel padding={0} resizable={resizable} className="desktop-panel-scene-resizable">
        <PanelShell className="workspace-scene-surface" header={header} data-design-empty-state={empty || undefined}>
          {children}
        </PanelShell>
      </LayoutPanel>
      <div className="scene-panel-resize-handle" onPointerDown={() => { resizingRef.current = true; }}>
        <ResizeHandle resizable={resizable} label="调整场景栏宽度"><></></ResizeHandle>
      </div>
    </motion.div>
  </div>;
}
