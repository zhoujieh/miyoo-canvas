import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { Center, Drawer, LayoutPanel, ResizeHandle, Text, Theme, neutralTheme, percent, pixel, useResizable } from './ui/controls';
import { Canvas } from './canvas/canvas';
import { useBoardBridges } from './board/board-bridge';
import { useBoardMoves, useCanvasData } from './canvas/canvas-data';
import { AgentStatusPill } from './agents/agent-status-pill';
import { ReviewAuthor, ReviewInspector, useCanvasReview } from './review/canvas-review';
import { BoardProperties, usePropertyHistory } from './board/board-properties';
import { ShortcutGuide, useReviewShortcuts } from './review/review-tools';
import { createCameraSession } from './canvas/camera-session.mjs';
import { inspectorPinKey, useFloatingPanel } from './workspace/floating-panel';
import { InspectorPanel } from './inspector/inspector-panel';
import { createSceneModel, overviewId } from './workspace/scene-model.mjs';
import { Scenes, useSceneOrder } from './workspace/scene-nav';
import { ScenePanelHeader, WorkspaceHeader, sceneFromAddress } from './workspace/workspace-header';
import { StatusBar } from './workspace/status-bar';
import { themeStore } from './workspace/theme.mjs';
import { RightDock, WorkspaceSlot, workspaceSlots } from './workspace/workspace-slots';
import { TabRegistry, WorkspaceTabPanels, WorkspaceTabs, useWorkspaceTabs } from './workspace/workspace-tabs';
import { canvasTabId } from './workspace/workspace-registry.mjs';
import { DraftRefresh, StyleInspector } from './inspector/style-inspector';
import { ChangeSheetDialog, ChangeSheetPanel } from './inspector/style-change-sheet';
import { useStyleDrafts } from './inspector/style-drafts';
import { PanelShell, PanelClose, ToolButton } from './ui';
import { createPositionTransition, useSelectionMarker } from './ui/motion';
import { initialWorkspaceVisibility, workspaceVisibility } from './workspace/workspace-visibility.mjs';
import './tokens.css';
import './workspace.css';
import './ui/shell.css';

const matchDrawerLayout = '(max-width: 600px), (pointer: coarse) and (hover: none), (any-pointer: coarse) and (any-hover: none)';
const sidebarWidths = {
  scene: { defaultSize: 240, minSize: 200, maxSize: percent(100, { max: pixel(360) }) },
  inspector: { defaultSize: 280, minSize: 240, maxSize: percent(100, { max: pixel(400) }) },
};

function useMediaQuery(query) {
  const [matches, setMatches] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const media = matchMedia(query);
    const update = () => setMatches(media.matches);
    media.addEventListener('change', update);
    update();
    return () => media.removeEventListener('change', update);
  }, [query]);
  return matches;
}

function storage() {
  try { return window.localStorage; } catch { return undefined; }
}

function SceneEdgeTrigger({ open, onOpen, trigger }) {
  return <button ref={trigger} type="button" className="scene-edge-trigger"
    aria-label="打开场景菜单" aria-expanded={open} aria-controls="desktop-scenes"
    onFocus={onOpen} onClick={onOpen}
    onPointerEnter={event => { if (event.pointerType === 'mouse' && event.buttons === 0) onOpen(); }}>
      <span className="scene-edge-mark">场景目录</span>
  </button>;
}

function DesktopScenePanel({ pinned, temporary, setTemporary, resizable, header, empty, current, children }) {
  const trigger = useRef(null);
  const region = useRef(null);
  useSelectionMarker(region, current);
  useEffect(() => {
    if (pinned || !temporary) return;
    function escape(event) {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open], [popover]:popover-open')) return;
      if (region.current?.contains(document.activeElement)) trigger.current?.focus();
      event.preventDefault();
      setTemporary(false);
    }
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, [pinned, temporary, setTemporary]);
  const open = pinned || temporary;
  return <div ref={region} className="scene-panel-region" onPointerLeave={event => {
    if (event.pointerType === 'mouse') setTemporary(false);
  }} onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setTemporary(false);
  }}>
    {!pinned && <SceneEdgeTrigger trigger={trigger} open={open} onOpen={() => setTemporary(true)} />}
    <div id="desktop-scenes" className="desktop-panel desktop-panel--left" data-viewport-edge="left" inert={!open}
      data-compact-scene-panel="">
      <LayoutPanel padding={0} resizable={resizable} className="desktop-panel-scene-resizable">
        <PanelShell className="workspace-scene-surface" header={header} data-design-empty-state={empty || undefined}>
          {children}
        </PanelShell>
      </LayoutPanel>
      <ResizeHandle resizable={resizable} label="调整场景栏宽度"><></></ResizeHandle>
    </div>
  </div>;
}

function Workspace({ data, patchDocument, fileError, connected, agents = [], previews = [], oversizedServices = [], slots = workspaceSlots, rightDockOpen = false }) {
  const title = data.view.title ?? 'MiYoo 画布';
  const model = useMemo(() => createSceneModel(data.view, data.layout, data.devices), [data]);
  const entries = useMemo(() => model.navigation.flatMap(group => group.items), [model]);
  const [cameraSession] = useState(() => createCameraSession(data.scope, entries, storage()));
  const [sceneId, setSceneId] = useState(() => {
    const requested = sceneFromAddress();
    return entries.some(entry => entry.id === requested) ? requested : cameraSession.initialScene ?? model.initialGroup;
  });
  const current = entries.find(item => item.id === sceneId) ?? entries[0];
  const scene = useMemo(() => model.scene(current.id), [current, model]);
  const firstBoard = item => item.boards.some(board => board.id === data.layout?.view?.focus)
    ? data.layout.view.focus : item.boards[0]?.id;
  const [selected, setSelected] = useState(() => firstBoard(scene));
  const [{ navigation: pinnedScenes, overlays }, dispatchVisibility] = useReducer(workspaceVisibility, initialWorkspaceVisibility);
  const [mode, setMode] = useState('preview');
  const [navigation, setNavigation] = useState(false);
  const [temporaryScenes, setTemporaryScenes] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [previewInspector, setPreviewInspector] = useState('handoff');
  const [floatingHidden, setFloatingHidden] = useState(false);
  const [inspectorPinned, setInspectorPinned] = useState(() => {
    try { return storage()?.getItem(inspectorPinKey) === 'true'; } catch { return false; }
  });
  const inspectorRef = useRef(null);
  const [inspectorMotion] = useState(createPositionTransition);
  const cameraOrigin = useRef(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [boardFocus, setBoardFocus] = useState(null);
  const [statusControls, setStatusControls] = useState(null);
  const [browserStatus, setBrowserStatus] = useState('');
  const tabs = useWorkspaceTabs(TabRegistry);
  const canvasActive = tabs.active === canvasTabId;
  const drawerLayout = useMediaQuery(matchDrawerLayout);
  const order = useSceneOrder(data.scope, storage());
  const scenePanel = useResizable(sidebarWidths.scene);
  const editorPanel = useResizable({ ...sidebarWidths.inspector, autoSaveId: 'miyoo-canvas-editor-panel' });
  const selectBoard = useCallback(id => {
    setSelected(id);
    setBoardFocus(null);
  }, []);
  const bridges = useBoardBridges();
  const review = useCanvasReview({ data, patchDocument, storage: storage(), selectBoard, boards: model.boards, bridges, mode, selected });
  const history = usePropertyHistory(data, patchDocument);
  const boardMoves = useBoardMoves(data, model, patchDocument);
  const board = model.boards.get(selected);
  const styles = useStyleDrafts({ bridges, board, locateBoard, mode, active: canvasActive, onPick: () => setInspectorOpen(true) });
  const showingBoard = mode === 'preview' && previewInspector === 'board';
  const hasInspector = mode === 'edit' || showingBoard ? Boolean(board) : true;
  const floating = (mode === 'edit' || showingBoard) && !inspectorPinned && !drawerLayout;
  useFloatingPanel(inspectorRef, floating && inspectorOpen && canvasActive, board,
    mode === 'edit' ? styles.anchorRect : null, inspectorMotion, setFloatingHidden);

  function toggleInspectorPin() {
    inspectorMotion.snapshot(inspectorRef.current);
    const pinned = !inspectorPinned;
    setInspectorPinned(pinned);
    try { storage()?.setItem(inspectorPinKey, String(pinned)); } catch { /* 本机存储不可写时沿用会话状态。 */ }
  }

  function changeMode(next) {
    if (next !== mode) {
      review.leave();
      styles.dismissSelection();
    }
    if (next !== "preview") {
      dispatchVisibility('show-workspace');
      if (next === "edit") setInspectorOpen(!drawerLayout || !styles.frame?.ready);
      else if (mode === "edit" || showingBoard) setInspectorOpen(false);
      if (showingBoard) setPreviewInspector('handoff');
    } else {
      setPreviewInspector('handoff');
      setInspectorOpen(false);
    }
    if (next !== "preview") setSheetOpen(false);
    setMode(next);
  }

  function toggleScenePanel() {
    if (drawerLayout) {
      setInspectorOpen(false);
      setNavigation(open => !open);
    } else {
      setTemporaryScenes(false);
      dispatchVisibility(temporaryScenes ? 'close-navigation' : 'toggle-navigation');
    }
  }

  function togglePanels() {
    if (drawerLayout) return toggleScenePanel();
    setTemporaryScenes(false);
    dispatchVisibility(temporaryScenes ? 'hide-overlays' : 'toggle-overlays');
  }

  function toggleOverlays() {
    if (!drawerLayout) setTemporaryScenes(false);
    dispatchVisibility(temporaryScenes && !drawerLayout ? 'hide-overlays' : 'toggle-overlays');
  }

  function closeInspector() {
    setInspectorOpen(false);
    document.querySelector('.canvas-controls button[aria-controls="canvas-inspector"]')?.focus({ preventScroll: true });
  }

  function escapeInspector() {
    if (mode === 'preview') {
      if (!inspectorOpen) return false;
      closeInspector();
    } else {
      if (mode === 'edit') selectBoard(null);
      changeMode('preview');
    }
    return true;
  }

  const frame = styles.frame;
  const frameKey = frame?.documentKey;
  function restoreCanvas(redo) {
    const order = redo ? 'redoOrder' : 'undoOrder';
    if (history.pending || boardMoves.pending) return true;
    if (boardMoves[order] === undefined) return (styles.element && mode === 'edit' ? styles : history).restore(redo);
    return (boardMoves[order] > (history[order] ?? -Infinity) ? boardMoves : history).restore(redo);
  }
  const frameShortcut = useRef(null);
  frameShortcut.current = function runShortcut(key, redo) {
    if (!canvasActive) return false;
    if (key === 'toggle-panels') return togglePanels();
    if (key === 'undo-style') return restoreCanvas(redo);
    if (key === 'escape' && (styles.dismissSelection() || review.dismissExpanded())) return true;
    if (key === 'escape') return escapeInspector();
    if (key === 'z' && mode !== 'preview') return changeMode('preview');
    if (key === 'v') return changeMode('edit');
    if (key === 'c') return changeMode('comment');
    return false;
  };
  useEffect(() => {
    if (!frameKey) return;
    return frame.subscribeInspection(message => {
      if (message.type === 'shortcut') frameShortcut.current(message.key, message.redo);
    });
  }, [frame, frameKey]);

  const openHelp = () => setHelpOpen(true);
  useReviewShortcuts({
    active: canvasActive, mode, changeMode, togglePanels, openHelp,
    dismissInspector: escapeInspector,
    dismissExpanded: () => styles.dismissSelection() || review.dismissExpanded(),
    restore: restoreCanvas,
  });

  useEffect(() => {
    document.title = title;
  }, [title]);

  useEffect(() => {
    cameraSession.select(current.id);
    window.addEventListener('pagehide', cameraSession.flush);
    return () => window.removeEventListener('pagehide', cameraSession.flush);
  }, [cameraSession, current.id]);

  function chooseScene(next) {
    tabs.activate(canvasTabId);
    setNavigation(false);
    setTemporaryScenes(false);
    if (next.id === current.id) return;
    review.leave();
    cameraOrigin.current = cameraSession.view(current.id);
    cameraSession.flush();
    cameraSession.select(next.id);
    setBoardFocus(null);
    setSelected(firstBoard(model.scene(next.id)));
    setSceneId(next.id);
  }

  function locateBoard(id, animate = false) {
    if (!model.boards.has(id)) return false;
    tabs.activate(canvasTabId);
    if (!scene.boards.some(item => item.id === id)) {
      const group = entries.find(item => item.id === model.groupOf(id));
      if (!group) return false;
      chooseScene(group);
    }
    setSelected(id);
    setBoardFocus({ id, animate });
    return true;
  }
  const agentScene = agent => entries.find(item => item.id === (model.groupOf(agent.boardId) ?? agent.sceneId));
  function locateAgent(agent) {
    if (locateBoard(agent.boardId, true)) return;
    const next = agentScene(agent);
    if (next) chooseScene(next);
  }

  const sceneNavProps = { current, onSwitch: chooseScene, order };
  const overview = <Scenes {...sceneNavProps} groups={model.navigation.filter(group => group.id === overviewId)} total={entries.length - 1} />;
  const scenes = <Scenes {...sceneNavProps} groups={model.navigation.filter(group => group.id !== overviewId)} />;
  const compactInspector = mode === 'preview' && !showingBoard && styles.handoff.summary.elements === 0;
  const inspectorClose = <ToolButton size={16} label="关闭检查器" icon="X" className="workspace-inspector-close" onClick={closeInspector} />;
  const inspectorActions = <>
    {(mode === 'edit' || showingBoard) && <ToolButton size={16} label={inspectorPinned ? '取消固定' : '固定到右侧'} icon={inspectorPinned ? 'PinOff' : 'Pin'} morph="pin"
      selected={inspectorPinned} onClick={toggleInspectorPin} />}
    {inspectorClose}
  </>;
  const inspector = mode === 'preview' && !showingBoard
    ? <ChangeSheetPanel styles={styles} notice={fileError || history.notice || styles.notice}
      canPick={Boolean(board)}
      onOpen={() => setSheetOpen(true)} onPick={() => changeMode("edit")}
      onEdit={(page, target) => {
        changeMode("edit");
        if (drawerLayout) setInspectorOpen(false);
        styles.locate(page, target);
      }} />
    : mode === "comment"
      ? <InspectorPanel title="评审标注" actions={<ReviewAuthor review={review} />} notice={fileError}>
        <ReviewInspector review={review} selected={selected} boards={model.boards} />
      </InspectorPanel>
      : mode === 'edit' && styles.element
        ? <StyleInspector styles={styles} notice={fileError || styles.notice} />
        : board && <InspectorPanel title={board.title} notice={fileError || styles.notice || history.notice}>
          <DraftRefresh styles={styles} />
          <BoardProperties key={selected} data={data} id={selected} boards={model.boards} bridges={bridges} history={history}
            oversizedServices={oversizedServices} />
        </InspectorPanel>;
  const scenePanelHeader = <ScenePanelHeader pinned={pinnedScenes} onToggle={drawerLayout || pinnedScenes ? toggleScenePanel : () => {
    setTemporaryScenes(false);
    dispatchVisibility('pin-navigation');
  }} narrow={drawerLayout} />;
  const scenePanelContent = <>
    <WorkspaceSlot name="left-entry" registry={slots}>{overview}</WorkspaceSlot>
    <div className="workspace-scene-directory">{scenes}</div>
    <WorkspaceSlot name="left-footer" registry={slots} />
  </>;
  return <div className="workspace">
    <main className="workspace-core" data-right-dock={rightDockOpen && slots.has('right-dock') || undefined}
      data-desktop-scenes={!drawerLayout && pinnedScenes || undefined} style={{ '--workspace-scene-width': scenePanel.size + 'px' }}>
      <WorkspaceHeader title={title} scenesOpen={drawerLayout ? navigation : pinnedScenes || temporaryScenes}
        onToggleScenes={toggleScenePanel} narrow={drawerLayout} sceneId={current.id} onStatus={setBrowserStatus} />
      <WorkspaceTabs registry={TabRegistry} tabs={tabs} />
      <section className="canvas-scene-slot" role="tabpanel" id="workspace-panel-canvas" aria-labelledby="workspace-tab-canvas"
        inert={!canvasActive}>
        <Canvas key={scene.id} scene={scene} agents={agents} selected={selected} onSelect={(id, user = true) => {
            if (!id && styles.dismissSelection() && mode === 'edit') return;
            selectBoard(id);
            if (user && mode === 'preview' && id) {
              setPreviewInspector('board');
              setInspectorOpen(true);
            }
          }} title={current.title}
            active={canvasActive} overlays={overlays} onToggleOverlays={toggleOverlays}
            mode={mode} onMode={changeMode} review={review} bridges={bridges} runtime={data.runtime} previews={previews}
            inspecting={styles.inspecting} boardFocus={boardFocus}
            onOpenReview={() => {
              if (mode === 'comment') setInspectorOpen(open => !open);
              else {
                changeMode('comment');
                setInspectorOpen(true);
              }
            }}
            mobile={drawerLayout} inspectorOpen={hasInspector && inspectorOpen && (mode !== 'preview' || previewInspector === 'handoff')} onToggleInspector={() => {
              if (mode === 'preview') {
                if (inspectorOpen && previewInspector === 'handoff') setInspectorOpen(false);
                else {
                  setPreviewInspector('handoff');
                  setInspectorOpen(true);
                }
              } else {
                setInspectorOpen(open => !open);
              }
            }}
            statusControls={statusControls} history={styles.element ? styles : history} styleHistory={styles} onHelp={openHelp}
            scope={data.scope} cameraSession={cameraSession}
            boardMoves={boardMoves} restoreCanvas={restoreCanvas} canMoveBoards={scene.id !== overviewId}
            cameraOrigin={cameraOrigin.current} initialView={current.id === model.initialGroup ? data.layout?.view : undefined} />
        {!drawerLayout && hasInspector && <div id="canvas-inspector" ref={inspectorRef}
          className={'desktop-panel desktop-panel--' + (floating ? 'floating' : 'right')} data-design-empty-inspector={compactInspector || undefined}
          data-viewport-edge={floating ? undefined : 'right'} inert={!inspectorOpen || (floating && floatingHidden)}>
          {!floating && <ResizeHandle isReversed resizable={editorPanel} label="调整检查器宽度"><></></ResizeHandle>}
          <LayoutPanel padding={0} isScrollable={false} resizable={floating ? undefined : editorPanel} role="complementary" label="检查器"
            className="desktop-panel-surface workspace-inspector">
            <PanelClose.Provider value={inspectorActions}>{inspector}</PanelClose.Provider>
          </LayoutPanel>
        </div>}
      </section>
      <WorkspaceTabPanels registry={TabRegistry} tabs={tabs} />
      <RightDock open={rightDockOpen} registry={slots} />
      {!drawerLayout && <DesktopScenePanel pinned={pinnedScenes} temporary={temporaryScenes} setTemporary={setTemporaryScenes}
        resizable={scenePanel} header={scenePanelHeader} current={current.id} empty={entries.length <= 1}>{scenePanelContent}</DesktopScenePanel>}
      {drawerLayout && <Drawer isOpen={navigation} onOpenChange={setNavigation} side="start" label="场景" padding={0}
        className="workspace-glass workspace-drawer">
        <PanelShell className="workspace-scene-drawer-content" header={scenePanelHeader} data-design-empty-state={entries.length <= 1 || undefined}>
          {scenePanelContent}
        </PanelShell>
      </Drawer>}
      {drawerLayout && hasInspector && <Drawer isOpen={canvasActive && inspectorOpen} onOpenChange={setInspectorOpen} side="end" label="检查器" padding={0}
        className="workspace-glass workspace-drawer workspace-review-drawer">
        <PanelClose.Provider value={inspectorClose}>{inspector}</PanelClose.Provider>
      </Drawer>}
    </main>
    <StatusBar connected={connected} registry={slots} controlsRef={setStatusControls} message={browserStatus}
      agents={<AgentStatusPill agents={agents.map(agent => ({ ...agent, sceneTitle: agentScene(agent)?.title }))} onFollow={locateAgent} />} />
    {mode !== 'comment' && <ChangeSheetDialog handoff={styles.handoff} open={canvasActive && sheetOpen} setOpen={setSheetOpen} />}
    <ShortcutGuide open={helpOpen} setOpen={setHelpOpen} />
  </div>;
}

function App() {
  const state = useCanvasData();
  const { mode } = useSyncExternalStore(themeStore.subscribe, themeStore.getSnapshot);

  return <Theme theme={neutralTheme} mode={mode}>
    {state.data ? <Workspace key={state.data.scope} data={state.data} agents={state.agents} previews={state.previews}
      oversizedServices={state.oversizedServices} patchDocument={state.patchDocument} fileError={state.error}
      connected={state.connected} /> : <Center axis="both" minHeight="100dvh" padding={4}>
      <Text role="status">{state.error ? '无法打开画板：' + state.error : '正在读取场景…'}</Text>
    </Center>}
  </Theme>;
}

document.addEventListener('pointerdown', () => { document.documentElement.dataset.inputModality = 'pointer'; }, true);
document.addEventListener('keydown', event => {
  if (['Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', ' '].includes(event.key)) {
    document.documentElement.dataset.inputModality = 'keyboard';
  }
}, true);
document.addEventListener('DOMContentLoaded', () => {
  createRoot(document.getElementById('workspace')).render(<App />);
}, { once: true });
