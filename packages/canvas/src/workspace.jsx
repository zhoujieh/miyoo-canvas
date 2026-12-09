import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Theme } from '@astryxdesign/core/theme';
import { neutralTheme } from '@astryxdesign/theme-neutral/built';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { ChevronRight, FileDiff } from 'lucide-react';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Center } from '@astryxdesign/core/Center';
import { Drawer, DrawerHeader } from '@astryxdesign/core/Drawer';
import { Layout, LayoutContent, LayoutPanel } from '@astryxdesign/core/Layout';
import { ResizeHandle, useResizable } from '@astryxdesign/core/Resizable';
import { percent, pixel } from '@astryxdesign/core/Resizable/utils';
import { Section } from '@astryxdesign/core/Section';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { Canvas } from './canvas';
import { useBoardBridges } from './board-bridge';
import { useCanvasData } from './canvas-data';
import { ReviewInspector, useCanvasReview } from './canvas-review';
import { BoardProperties, DeviceSelector, HistoryActions, usePropertyHistory } from './board-properties';
import { ShortcutGuide, useReviewShortcuts } from './review-tools';
import { createCameraSession } from './camera-session.mjs';
import { sourceLabel } from './device-frame';
import { InspectorPanel } from './inspector-panel';
import { createSceneModel } from './scene-model.mjs';
import { Scenes, useSceneOrder } from './scene-nav';
import { WorkspaceHeader } from './workspace-header';
import { StyleInspector } from './style-inspector';
import { ChangeSheetDialog, ChangeSheetSidebar } from './style-change-sheet';
import { useStyleDrafts } from './style-drafts';
import '@astryxdesign/core/reset.css';
import '@astryxdesign/core/astryx.css';
import '@astryxdesign/theme-neutral/theme.css';
import './workspace.css';

const matchDrawerLayout = '(max-width: 600px), (pointer: coarse) and (hover: none), (any-pointer: coarse) and (any-hover: none)';
const sidebarWidths = { defaultSize: 280, maxSize: percent(42, { max: pixel(600) }) };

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
      <Icon icon={ChevronRight} className="scene-edge-mark" aria-hidden="true" />
  </button>;
}

function DesktopScenePanel({ pinned, resizable, children }) {
  const [temporary, setTemporary] = useState(false);
  const trigger = useRef(null);
  const region = useRef(null);
  useEffect(() => { if (pinned) setTemporary(false); }, [pinned]);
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
  }, [pinned, temporary]);
  const open = pinned || temporary;
  return <div ref={region} className="scene-panel-region" data-temporary={pinned ? undefined : ''} onPointerLeave={event => {
    if (event.pointerType === 'mouse') setTemporary(false);
  }} onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setTemporary(false);
  }}>
    {!pinned && <SceneEdgeTrigger trigger={trigger} open={open} onOpen={() => setTemporary(true)} />}
    <div id="desktop-scenes" className="desktop-panel desktop-panel--left" inert={!open}>
      <LayoutPanel padding={0} resizable={resizable} className="workspace-glass desktop-panel-surface">{children}</LayoutPanel>
      <ResizeHandle resizable={resizable} label="调整场景栏宽度"><></></ResizeHandle>
    </div>
  </div>;
}

function Workspace({ data, patchDocument, fileError }) {
  const title = data.view.title ?? 'MiYoo 画布';
  const model = useMemo(() => createSceneModel(data.view, data.layout, data.devices), [data]);
  const entries = useMemo(() => model.navigation.flatMap(group => group.items), [model]);
  const [cameraSession] = useState(() => createCameraSession(data.scope, entries, storage()));
  const [sceneId, setSceneId] = useState(() => cameraSession.initialScene ?? model.initialGroup);
  const current = entries.find(item => item.id === sceneId) ?? entries[0];
  const scene = useMemo(() => model.scene(current.id), [current, model]);
  const firstBoard = item => item.boards.some(board => board.id === data.layout?.view?.focus)
    ? data.layout.view.focus : item.boards[0]?.id;
  const [selected, setSelected] = useState(() => firstBoard(scene));
  const [overlays, setOverlays] = useState(true);
  const [mode, setMode] = useState('preview');
  const [navigation, setNavigation] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [boardFocus, setBoardFocus] = useState(null);
  const drawerLayout = useMediaQuery(matchDrawerLayout);
  const order = useSceneOrder(data.scope, storage());
  const scenePanel = useResizable({ ...sidebarWidths, minSize: 196 });
  const editorPanel = useResizable({ ...sidebarWidths, minSize: 240, autoSaveId: 'miyoo-canvas-editor-panel' });
  const selectBoard = useCallback(id => {
    setSelected(id);
    setBoardFocus(null);
  }, []);
  const bridges = useBoardBridges();
  const review = useCanvasReview({ data, patchDocument, storage: storage(), selectBoard, boards: model.boards, bridges });
  const history = usePropertyHistory(data, patchDocument);
  const board = model.boards.get(selected);
  const styles = useStyleDrafts({ bridges, board, locateBoard, mode, onPick: () => {
    if (drawerLayout) setInspectorOpen(true);
  } });
  const styleTab = styles.tab !== 'board';

  function startPicking() {
    styles.start();
    if (drawerLayout && styles.frame?.ready) setInspectorOpen(false);
  }

  function changeMode(next) {
    if (next !== mode) review.leave();
    if (next !== 'preview') setOverlays(true);
    if (next === 'edit' && drawerLayout) setInspectorOpen(true);
    if (next === 'preview') setInspectorOpen(false);
    if (next !== 'edit') {
      styles.dismissSelection();
      setSheetOpen(false);
    }
    setMode(next);
  }

  function togglePanels() {
    if (drawerLayout) {
      setInspectorOpen(false);
      setNavigation(open => !open);
    } else setOverlays(shown => !shown);
  }

  const openHelp = () => setHelpOpen(true);
  useReviewShortcuts({
    mode, changeMode, togglePanels, openHelp,
    dismissExpanded: () => (mode === 'edit' && styles.dismissSelection()) || review.dismissExpanded(),
    restore: styleTab ? styles.restore : history.restore,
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
    setNavigation(false);
    if (next.id === current.id) return;
    review.leave();
    cameraSession.flush();
    cameraSession.select(next.id);
    setBoardFocus(null);
    setSelected(firstBoard(model.scene(next.id)));
    setSceneId(next.id);
  }

  function locateBoard(id) {
    if (!model.boards.has(id)) return false;
    if (!scene.boards.some(item => item.id === id)) {
      const group = entries.find(item => item.id === model.groupOf(id));
      if (!group) return false;
      chooseScene(group);
    }
    setSelected(id);
    setBoardFocus({ id });
    return true;
  }

  const activeHistory = styleTab ? styles : history;
  const variant = model.boards.get(board?.variantOf);
  const scenes = <Scenes groups={model.navigation} current={current} onSwitch={chooseScene} narrow={drawerLayout} order={order} />;
  const inspector = <InspectorPanel title="检查器" actions={mode !== 'comment' && <HistoryActions history={activeHistory} subject={styleTab ? '样式修改' : '属性修改'} />}
    notice={fileError || (mode !== 'comment' && activeHistory.notice) || (!board ? (scene.boards.length ? '选择画板以查看信息' : '当前场景没有画板') : undefined)}>
    {board && mode !== 'edit' && <VStack gap={1} className="inspector-fields">
      <Text weight="semibold">{board.title}</Text>
      <Text color="secondary">{board.w} × {board.h}</Text>
      {sourceLabel(board.source) && <Text className="board-source" color="secondary">{sourceLabel(board.source)}</Text>}
      {variant && <Text color="secondary">变体 · {variant.title}</Text>}
    </VStack>}
    {mode === 'preview' && <VStack gap={1} className="inspector-fields">
      <Text size="sm" color="secondary">
        {styles.handoff.summary.elements} 个元素 · {styles.handoff.summary.properties} 项属性修改
      </Text>
      <Button size="sm" icon={<Icon icon={FileDiff} />} label="查看样式修改单" variant="secondary"
        onClick={() => setSheetOpen(true)} />
    </VStack>}
    {board && mode === 'preview' && <VStack gap={2} className="inspector-fields">
      <DeviceSelector key={board.id} board={board} data={data} history={history} />
    </VStack>}
    {mode === 'comment' && <ReviewInspector review={review} selected={selected} boards={model.boards} />}
    {mode === 'edit' && <>
      <VStack padding={2}>
        <SegmentedControl label="检查器分栏" size="sm" layout="fill" value={styles.tab} onChange={styles.changeTab}>
          <SegmentedControlItem value="board" label="画板" />
          <SegmentedControlItem value="element" label="元素" />
          <SegmentedControlItem value="handoff" label="修改单"
            icon={styles.handoff.summary.elements > 0 ? <Badge label={styles.handoff.summary.elements} variant="info" className="handoff-tab-count" /> : undefined} />
        </SegmentedControl>
      </VStack>
      {styles.tab === 'board' && <>
        {board && <VStack className="inspector-fields">
          <DeviceSelector key={board.id} board={board} data={data} history={history} />
        </VStack>}
        <BoardProperties data={data} id={selected} boards={model.boards} history={history} />
      </>}
      {styles.tab === 'element' && <StyleInspector board={board} styles={styles}
        onChooseBoard={() => styles.changeTab('board')} onPick={startPicking} />}
      {styles.tab === 'handoff' && <ChangeSheetSidebar styles={styles} onOpen={() => setSheetOpen(true)} onPick={startPicking} />}
    </>}
  </InspectorPanel>;
  return <Section height="100dvh" padding={0} variant="transparent" className="workspace">
    <Layout height="fill" padding={0} className="workspace-shell"
      header={<WorkspaceHeader title={title} scenesOpen={navigation}
        onToggleScenes={drawerLayout ? () => setNavigation(open => !open) : undefined} />}
      content={<LayoutContent padding={0} isScrollable={false} className="workspace-center">
        <section className="canvas-scene-slot">
          <Canvas key={scene.id} scene={scene} selected={selected} onSelect={id => {
            if (!id && mode === 'edit' && styles.element) {
              styles.clearSelection();
              return;
            }
            selectBoard(id);
          }} title={current.title}
            overlays={overlays} onToggleOverlays={togglePanels}
            mode={mode} onMode={changeMode} review={review} bridges={bridges} runtime={data.runtime}
            inspecting={styles.inspecting} boardFocus={boardFocus}
            onOpenHelp={openHelp}
            onOpenInspector={drawerLayout ? () => setInspectorOpen(true) : undefined}
            scope={data.scope} cameraSession={cameraSession}
            initialView={current.id === model.initialGroup ? data.layout?.view : undefined} />
        </section>
      </LayoutContent>} />
    {!drawerLayout && <DesktopScenePanel pinned={overlays} resizable={scenePanel}>{scenes}</DesktopScenePanel>}
    {!drawerLayout && <div className="desktop-panel desktop-panel--right" inert={!overlays}>
      <ResizeHandle isReversed resizable={editorPanel} label="调整检查器宽度"><></></ResizeHandle>
      <LayoutPanel padding={0} isScrollable={false} resizable={editorPanel} role="complementary" label="检查器"
        className="workspace-glass desktop-panel-surface workspace-inspector">
        {inspector}
      </LayoutPanel>
    </div>}
    {drawerLayout && <Drawer isOpen={navigation} onOpenChange={setNavigation} side="start" label="场景" padding={3}
      className="workspace-glass workspace-drawer">
      <Layout height="fill"
        header={<DrawerHeader title="场景" onOpenChange={setNavigation} hasDivider />}
        content={<LayoutContent padding={0}>{scenes}</LayoutContent>} />
    </Drawer>}
    {drawerLayout && <Drawer isOpen={inspectorOpen} onOpenChange={setInspectorOpen} side="end" label="检查器" padding={3}
      className="workspace-glass workspace-drawer">{inspector}</Drawer>}
    {mode !== 'comment' && <ChangeSheetDialog handoff={styles.handoff} open={sheetOpen} setOpen={setSheetOpen} />}
    <ShortcutGuide open={helpOpen} setOpen={setHelpOpen} />
  </Section>;
}

function App() {
  const state = useCanvasData();

  return <Theme theme={neutralTheme} mode="light">
    {state.data ? <Workspace key={state.data.scope} data={state.data} patchDocument={state.patchDocument} fileError={state.error} /> : <Center axis="both" minHeight="100dvh" padding={4}>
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
createRoot(document.getElementById('workspace')).render(<App />);
