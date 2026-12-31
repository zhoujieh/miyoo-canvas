// @ts-check
import { useFrameCreation } from '../frame/use-frame-creation';
import { FigmaImportOverlays, useFigmaImportController } from '../figma/use-figma-import-controller';

export { FigmaImportOverlays };

/**
 * 统一协调 Workspace 的 Frame 创建与 Figma 导入控制器（收口主干 import 扇出与状态胶水，切断 figma ↔ frame 互引）
 * @param {{
 *   data: unknown,
 *   scene: unknown,
 *   current: { id: string },
 *   entries: unknown[],
 *   model: unknown,
 *   history: unknown,
 *   changeMode: (mode: string) => void,
 *   chooseScene: (next: { id: string, title?: string }) => void,
 *   selectBoard: (id: string, user?: boolean) => void,
 *   locateBoard?: ((id: string, animate?: boolean) => boolean) | null,
 *   refreshData: () => Promise<unknown>,
 *   showTransientStatus: (msg: string) => void,
 *   canEditCanvas: boolean,
 *   isPublicReview: boolean,
 * }} params
 */
export function useWorkspaceFrameFigma({
  data,
  scene,
  current,
  entries,
  model,
  history,
  changeMode,
  chooseScene,
  selectBoard,
  locateBoard = null,
  refreshData,
  showTransientStatus,
  canEditCanvas,
  isPublicReview,
}) {
  const frameCreation = useFrameCreation({
    data,
    model,
    scene,
    current,
    history,
    changeMode,
    onSelect: selectBoard,
    locateBoard,
    showTransientStatus,
    canEditCanvas,
  });
  const figmaImport = useFigmaImportController({
    enabled: canEditCanvas && !isPublicReview,
    currentSceneId: current.id,
    entries,
    model,
    chooseScene,
    selectBoard,
    refreshData,
    showTransientStatus,
  });
  return { frameCreation, figmaImport };
}
