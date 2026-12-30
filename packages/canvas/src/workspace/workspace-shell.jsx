// @ts-check
import React, { Suspense, lazy, useCallback, useState } from 'react';
import { Drawer as RawDrawer, IconButton as RawIconButton, Text as RawText, Tooltip as RawTooltip } from '../ui/controls';
import { Glyph as RawGlyph } from '../ui/icons';
import { LiquidGlassDefs, PanelClose, PanelHeader as RawPanelHeader, PanelShell as RawPanelShell, ToolButton as RawToolButton } from '../ui';
import { projectSlugFromLocation } from '../canvas/project-path.mjs';
import { WorkspaceLeftNav } from './workspace-left-nav';
import { WorkspaceRightPane } from './workspace-right-pane';
import { StatusBar } from './status-bar';
import { WorkspaceChangeSheetLayer } from './workspace-change-sheet';
import { LEFT_DEFAULT_WIDTH, LEFT_RAIL_WIDTH } from './workspace-layout-model.mjs';
import { createRightPaneRegistry } from './workspace-registry.mjs';
import { workspaceRightPanes } from './workspace-slots';

const ProjectKanbanBoard = lazy(() => import('./project-list').then(m => ({ default: m.ProjectKanbanBoard })));

const Drawer = /** @type {import('react').ComponentType<any>} */ (RawDrawer);
const IconButton = /** @type {import('react').ComponentType<any>} */ (RawIconButton);
const Text = /** @type {import('react').ComponentType<any>} */ (RawText);
const Tooltip = /** @type {import('react').ComponentType<any>} */ (RawTooltip);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);
const PanelHeader = /** @type {import('react').ComponentType<any>} */ (RawPanelHeader);
const PanelShell = /** @type {import('react').ComponentType<any>} */ (RawPanelShell);
const ToolButton = /** @type {import('react').ComponentType<any>} */ (RawToolButton);

/**
 * 构建右栏多标签面板注册表：内置「属性」「修改单」两个单例面板，并合入外部扩展注册项。
 * @param {any} [extraRegistry]
 */
export function createBuiltinRightPaneRegistry(extraRegistry = workspaceRightPanes) {
  const registry = createRightPaneRegistry([
    {
      kind: 'inspector',
      label: '属性',
      icon: 'SlidersHorizontal',
      singleton: true,
      addable: false,
      defaultWidth: 300,
      minWidth: 260,
      maxWidth: 460,
      render: () => null,
    },
    {
      kind: 'changes',
      label: '修改单',
      icon: 'ListTodo',
      singleton: true,
      addable: false,
      defaultWidth: 420,
      minWidth: 320,
      maxWidth: 600,
      render: () => null,
    },
  ]);
  for (const ext of extraRegistry?.list?.() ?? []) {
    if (!registry.get(ext.kind)) registry.register(ext);
  }
  return registry;
}

/** @param {any} props */
function WorkspaceShellDrawers({ drawerLayout, navigation, setNavigation, scenesEmpty, scenePanelContent, hasInspector, inspectorOpen, setInspectorOpen, inspectorClose, inspector, canManageChanges, changeSheetOpen, changeSheetProps, isPublicReview, projectBoardOpen, handleProjectBoardOpenChange, boardState, closeProjectBoard }) {
  return <>
    {drawerLayout && (
      <Drawer isOpen={navigation} onOpenChange={setNavigation} side="start" label="场景" padding={0} className="workspace-glass workspace-drawer">
        <PanelShell className="workspace-scene-drawer-content" header={<PanelHeader title="场景" onClose={() => setNavigation(false)} />} data-design-empty-state={scenesEmpty || undefined}>
          {scenePanelContent}
        </PanelShell>
      </Drawer>
    )}
    {drawerLayout && hasInspector && (
      <Drawer isOpen={inspectorOpen} onOpenChange={setInspectorOpen} side="end" label="检查器" padding={0} className="workspace-glass workspace-drawer workspace-review-drawer">
        <PanelClose.Provider value={inspectorClose}>{inspector}</PanelClose.Provider>
      </Drawer>
    )}
    {drawerLayout && <WorkspaceChangeSheetLayer show={canManageChanges && changeSheetOpen} {...changeSheetProps} />}
    {!isPublicReview && (
      <Drawer isOpen={projectBoardOpen} onOpenChange={handleProjectBoardOpenChange} side="start" width="min(94vw, 1360px)" hasScrim padding={0} label="我的项目看板" className="project-board-drawer">
        {boardState.mounted ? (
          <Suspense fallback={<div className="project-board-empty-screen"><Text role="status">正在读取…</Text></div>}>
            <ProjectKanbanBoard inDrawer currentSlug={projectSlugFromLocation()} onClose={closeProjectBoard} refreshKey={boardState.refreshKey} />
          </Suspense>
        ) : null}
      </Drawer>
    )}
  </>;
}

/**
 * 工作台左右两大列布局壳
 * @param {any} props
 */
export function WorkspaceShell({
  title,
  projectTitle = title,
  projectIteration = '',
  projectIcon = null,
  layout,
  drawerLayout,
  isPublicReview,
  navigation,
  setNavigation,
  toggleScenePanel,
  onCreateScene,
  onCreateCategory,
  addablePaneItems,
  leftTopSlots,
  serviceLoginAction,
  globalSettingsTrigger,
  activeSceneTitle,
  scenePanelContent,
  scenesEmpty,
  rightPaneRegistry,
  onCloseRightTab,
  renderRightTabContent,
  hasInspector,
  inspectorOpen,
  setInspectorOpen,
  inspectorClose,
  inspector,
  companionOverlay,
  connected,
  hasAgents,
  connectedAgents,
  agents,
  slots,
  statusToast,
  projectId,
  voiceStatus,
  onOpenVoiceSettings,
  canManageChanges,
  changeSheetOpen,
  changeSheetProps,
  overlaysFooter,
  children,
}) {
  const [projectBoardOpen, setProjectBoardOpen] = useState(false);
  const [boardState, setBoardState] = useState({ mounted: false, refreshKey: 0 });
  const openProjectBoard = useCallback(() => {
    setBoardState(prev => ({ mounted: true, refreshKey: prev.refreshKey + 1 }));
    setProjectBoardOpen(true);
  }, []);
  const handleProjectBoardOpenChange = useCallback((/** @type {boolean} */ nextOpen) => {
    setProjectBoardOpen(Boolean(nextOpen));
    if (nextOpen) setBoardState(prev => ({ mounted: true, refreshKey: prev.refreshKey + 1 }));
  }, []);
  const closeProjectBoard = useCallback(() => setProjectBoardOpen(false), []);
  const leftWidthCssVar = drawerLayout || layout.canvasFullscreen
    ? '0px'
    : (layout.leftEffectiveCollapsed
      ? `calc(${LEFT_RAIL_WIDTH}px * var(--ui-font-scale, 1))`
      : `calc(${layout.leftWidthPref ?? LEFT_DEFAULT_WIDTH}px * var(--ui-font-scale, 1))`);
  const rightHasTabs = layout.rightHasTabs ?? (Array.isArray(layout.rightPane?.tabs) && layout.rightPane.tabs.length > 0);
  const rightCollapsed = Boolean(layout.rightCollapsed);
  const rightAllowedInViewport = !drawerLayout && (!layout.canvasFullscreen || Boolean(layout.canvasFullscreenRightPeek));
  const rightRestoreTooltip = `展开分屏${layout.activeRightTab?.title ? ` · ${layout.activeRightTab.title}` : ''}${layout.rightPane?.tabs?.length > 1 ? ` (${layout.rightPane.tabs.length})` : ''}`;
  return (
    <div
      className="workspace"
      data-canvas-fullscreen={layout.canvasFullscreen ? 'true' : undefined}
      data-right-open={rightAllowedInViewport && layout.rightOpen ? 'true' : undefined}
      data-right-collapsed={!drawerLayout && !layout.canvasFullscreen && rightCollapsed ? 'true' : undefined}
      data-right-fullscreen={rightAllowedInViewport && layout.rightOpen && layout.rightPane.fullscreen ? 'true' : undefined}
      data-drawer={drawerLayout ? 'true' : undefined}
      data-testid="workspace-root"
      style={/** @type {import('react').CSSProperties} */ ({ '--workspace-left-width': leftWidthCssVar })}
    >
      {!drawerLayout && !layout.canvasFullscreen && (
        <WorkspaceLeftNav
          title={projectTitle}
          iteration={projectIteration}
          projectIcon={projectIcon}
          collapsed={layout.leftEffectiveCollapsed}
          width={layout.leftEffectiveWidth}
          fontScale={layout.fontScale ?? 1}
          baseWidth={layout.leftWidthPref ?? LEFT_DEFAULT_WIDTH}
          onCollapsedChange={layout.setLeftCollapsed}
          onWidthChange={layout.setLeftWidth}
          onResetWidth={layout.resetLeftWidth}
          isPublicReview={isPublicReview}
          projectBoardOpen={projectBoardOpen}
          onOpenProjectBoard={openProjectBoard}
          onCreateScene={onCreateScene}
          onCreateCategory={onCreateCategory}
          paneMenuItems={addablePaneItems}
          onOpenPane={(/** @type {string} */ kind) => layout.openTab(kind)}
          leftTopSlotRegistry={leftTopSlots}
          serviceLogin={serviceLoginAction}
          globalSettings={globalSettingsTrigger}
          activeSceneTitle={activeSceneTitle}
        >
          {scenePanelContent}
        </WorkspaceLeftNav>
      )}
      <main className="workspace-core">
        {drawerLayout && (
          <div className="workspace-mobile-bar">
            <ToolButton
              label="切换场景"
              icon={navigation ? 'X' : 'Menu'}
              onClick={toggleScenePanel}
              aria-haspopup="dialog"
              aria-expanded={navigation}
            />
            <h1 className="workspace-title" title={title}>{title}</h1>
            {!isPublicReview && globalSettingsTrigger}
          </div>
        )}
        <div className="workspace-unified-card" data-testid="workspace-unified-card">
          <section
            className="canvas-scene-slot workspace-canvas-stage"
            id="workspace-panel-canvas"
            aria-label="画布"
            data-hidden-by-right-fullscreen={rightAllowedInViewport && layout.rightOpen && layout.rightPane.fullscreen ? 'true' : undefined}
            inert={(rightAllowedInViewport && layout.rightOpen && layout.rightPane.fullscreen) || undefined}
          >
            {children}
          </section>
          {!drawerLayout && !layout.canvasFullscreen && rightCollapsed && (
            <div className="workspace-right-restore" data-testid="workspace-right-restore">
              <Tooltip content={rightRestoreTooltip} placement="before" alignment="center" hasHoverIndication={false}>
                <IconButton
                  size="sm"
                  variant="ghost"
                  className="workspace-right-restore-btn ui-glass"
                  data-testid="workspace-right-restore-btn"
                  label="展开分屏"
                  icon={<Glyph name="ChevronsLeft" />}
                  onClick={() => layout.setRightCollapsed?.(false)}
                />
              </Tooltip>
            </div>
          )}
          {rightAllowedInViewport && rightHasTabs && (
            <WorkspaceRightPane
              tabs={layout.rightPane.tabs}
              activeTabId={layout.rightPane.activeTabId}
              fullscreen={layout.rightPane.fullscreen}
              collapsed={rightCollapsed}
              width={layout.rightEffectiveWidth}
              maxWidth={layout.rightMaxWidth}
              registry={rightPaneRegistry}
              addableItems={addablePaneItems}
              onActivateTab={layout.activateTab}
              onCloseTab={onCloseRightTab}
              onOpenTab={kind => layout.openTab(kind)}
              onToggleCollapsed={layout.toggleRightCollapsed}
              onToggleFullscreen={layout.toggleRightFullscreen}
              onResizeWidth={layout.setActiveRightWidth}
              renderTabContent={renderRightTabContent}
            />
          )}
        </div>
        <StatusBar
          connected={connected}
          hasAgents={hasAgents}
          connectedAgents={connectedAgents}
          agents={agents}
          registry={slots}
          message={statusToast}
          showConnectionStatus
          isPublicReview={isPublicReview}
          projectId={projectId}
          voiceStatus={voiceStatus}
          onOpenVoiceSettings={onOpenVoiceSettings}
          hidden={layout.canvasFullscreen}
        />
        {layout.canvasFullscreen && (
          <div className="workspace-fullscreen-restore" data-testid="workspace-fullscreen-restore">
            <Tooltip content="退出全屏画布（Tab）" placement="after" alignment="center" hasHoverIndication={false}>
              <ToolButton size={16} label="退出全屏画布" aria-keyshortcuts="Tab" icon="ChevronsRight" className="workspace-fullscreen-restore-btn ui-glass" onClick={layout.exitCanvasFullscreen} />
            </Tooltip>
          </div>
        )}
        {companionOverlay}
      </main>
      <WorkspaceShellDrawers
        drawerLayout={drawerLayout} navigation={navigation} setNavigation={setNavigation}
        scenesEmpty={scenesEmpty} scenePanelContent={scenePanelContent}
        hasInspector={hasInspector} inspectorOpen={inspectorOpen} setInspectorOpen={setInspectorOpen}
        inspectorClose={inspectorClose} inspector={inspector}
        canManageChanges={canManageChanges} changeSheetOpen={changeSheetOpen} changeSheetProps={changeSheetProps}
        isPublicReview={isPublicReview} projectBoardOpen={projectBoardOpen}
        handleProjectBoardOpenChange={handleProjectBoardOpenChange} boardState={boardState} closeProjectBoard={closeProjectBoard}
      />
      {overlaysFooter}
      <LiquidGlassDefs />
    </div>
  );
}
