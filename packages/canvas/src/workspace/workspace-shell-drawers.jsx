// @ts-check
import React, { Suspense, lazy } from 'react';
import { Drawer as RawDrawer, Text as RawText } from '../ui/controls';
import { PanelClose, PanelHeader as RawPanelHeader, PanelShell as RawPanelShell } from '../ui';
import { projectSlugFromLocation } from '../canvas/project-path.mjs';
import { WorkspaceChangeSheetLayer } from './workspace-change-sheet';

const ProjectKanbanBoard = lazy(() => import('./project-list').then(m => ({ default: m.ProjectKanbanBoard })));
const Drawer = /** @type {import('react').ComponentType<any>} */ (RawDrawer);
const Text = /** @type {import('react').ComponentType<any>} */ (RawText);
const PanelHeader = /** @type {import('react').ComponentType<any>} */ (RawPanelHeader);
const PanelShell = /** @type {import('react').ComponentType<any>} */ (RawPanelShell);

/** @param {any} props */
export function WorkspaceShellDrawers({
  drawerLayout,
  navigation,
  setNavigation,
  scenesEmpty,
  scenePanelContent,
  hasInspector,
  inspectorOpen,
  setInspectorOpen,
  inspectorClose,
  inspector,
  canManageChanges,
  changeSheetOpen,
  changeSheetProps,
  isPublicReview,
  projectBoardOpen,
  handleProjectBoardOpenChange,
  boardState,
  closeProjectBoard,
}) {
  return (
    <>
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
    </>
  );
}
