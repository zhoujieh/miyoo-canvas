// @ts-check
import { useFrameCreation } from '../frame/use-frame-creation';
import { FigmaImportOverlays, useFigmaImportController } from './use-figma-import-controller';

export { FigmaImportOverlays };

/**
 * 统一协调 Workspace 的 Frame 创建与 Figma 导入控制器（收口主干 import 扇出与状态胶水）
 * @param {{
 *   data: any,
 *   scene: any,
 *   current: any,
 *   entries: any[],
 *   model: any,
 *   history: any,
 *   changeMode: any,
 *   chooseScene: any,
 *   selectBoard: any,
 *   locateBoard?: any,
 *   refreshData: any,
 *   showTransientStatus: any,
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
