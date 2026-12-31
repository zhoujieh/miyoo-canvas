// @ts-check
import React, { Suspense, lazy, useCallback, useState } from 'react';
import { IconButton as RawIconButton, Tooltip as RawTooltip } from '../ui/workspace-controls';
import { Glyph as RawGlyph } from '../ui/icons';
import { LiquidGlassDefs, ToolButton as RawToolButton } from '../ui/workspace-ui';
import { PopoverListHighlightObserver } from '../ui/popover-list-highlight.mjs';
import { WorkspaceLeftNav } from './workspace-left-nav';
import { WorkspaceRightPane } from './workspace-right-pane';
import { StatusBar } from './status-bar';
import { LEFT_DEFAULT_WIDTH, LEFT_RAIL_WIDTH } from './workspace-layout-model.mjs';
import { createRightPaneRegistry } from './workspace-registry.mjs';
import { workspaceRightPanes } from './workspace-slots';

const WorkspaceShellDrawers = /** @type {import('react').ComponentType<any>} */ (
  lazy(() => import('./workspace-shell-drawers').then(m => ({ default: m.WorkspaceShellDrawers })))
);
const IconButton = /** @type {import('react').ComponentType<any>} */ (RawIconButton);
const Tooltip = /** @type {import('react').ComponentType<any>} */ (RawTooltip);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);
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
  onImportFigma = null,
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
  stageOverlay = null, hasStageOverlay = Boolean(stageOverlay), onCloseStageOverlay = null, overlaysFooter, children,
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
    <div className="workspace" data-canvas-fullscreen={layout.canvasFullscreen ? 'true' : undefined}
      data-right-open={rightAllowedInViewport && layout.rightOpen ? 'true' : undefined}
      data-right-collapsed={!drawerLayout && !layout.canvasFullscreen && rightCollapsed ? 'true' : undefined}
      data-right-fullscreen={rightAllowedInViewport && layout.rightOpen && layout.rightPane.fullscreen ? 'true' : undefined}
      data-drawer={drawerLayout ? 'true' : undefined}
      data-testid="workspace-root"
      style={/** @type {import('react').CSSProperties} */ ({ '--workspace-left-width': leftWidthCssVar })}
    >
      <PopoverListHighlightObserver />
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
          onImportFigma={onImportFigma}
          paneMenuItems={addablePaneItems}
          onOpenPane={(/** @type {string} */ kind) => { onCloseStageOverlay?.(); layout.openTab(kind); }}
          leftTopSlotRegistry={leftTopSlots}
          serviceLogin={serviceLoginAction}
          globalSettings={globalSettingsTrigger}
          activeSceneTitle={activeSceneTitle} sceneActive={!hasStageOverlay}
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
        <div className="workspace-unified-card" data-testid="workspace-unified-card" data-stage-overlay={hasStageOverlay ? 'true' : undefined}>
          <section
            className="canvas-scene-slot workspace-canvas-stage"
            id="workspace-panel-canvas"
            aria-label="画布"
            data-hidden-by-right-fullscreen={rightAllowedInViewport && layout.rightOpen && layout.rightPane.fullscreen ? 'true' : undefined}
            aria-hidden={hasStageOverlay || undefined} inert={(rightAllowedInViewport && layout.rightOpen && layout.rightPane.fullscreen) || hasStageOverlay || undefined}
          >
            {children}
          </section>
          {!drawerLayout && !layout.canvasFullscreen && rightCollapsed && (
            <div className="workspace-right-restore" data-testid="workspace-right-restore" aria-hidden={hasStageOverlay || undefined} inert={hasStageOverlay || undefined}>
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
              collapsed={rightCollapsed} dormant={hasStageOverlay}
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
          {stageOverlay}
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
      {(drawerLayout || projectBoardOpen || boardState.mounted) && (
        <Suspense fallback={null}>
          <WorkspaceShellDrawers
            drawerLayout={drawerLayout} navigation={navigation} setNavigation={setNavigation}
            scenesEmpty={scenesEmpty} scenePanelContent={scenePanelContent}
            hasInspector={hasInspector} inspectorOpen={inspectorOpen} setInspectorOpen={setInspectorOpen}
            inspectorClose={inspectorClose} inspector={inspector}
            canManageChanges={canManageChanges} changeSheetOpen={changeSheetOpen} changeSheetProps={changeSheetProps}
            isPublicReview={isPublicReview} projectBoardOpen={projectBoardOpen}
            handleProjectBoardOpenChange={handleProjectBoardOpenChange} boardState={boardState} closeProjectBoard={closeProjectBoard}
          />
        </Suspense>
      )}
      {overlaysFooter}
      <LiquidGlassDefs />
    </div>
  );
}
