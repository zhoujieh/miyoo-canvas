// @ts-check
import React from 'react';
import { InspectorPanel as RawInspectorPanel } from '../inspector/inspector-panel';
import { FramePresetInspector as RawFramePresetInspector } from '../frame/frame-preset-inspector';
import { DraftRefresh as RawDraftRefresh, StyleInspector as RawStyleInspector } from '../inspector/style-inspector';
import { BoardProperties as RawBoardProperties } from '../board/board-properties';
import { BoardScenarioSection as RawBoardScenarioSection } from '../board/board-scenario-section';
import { BatchBoardProperties as RawBatchBoardProperties } from '../board/batch-board-properties';
import { GroupProperties as RawGroupProperties } from '../board/group-properties';
import {
  createSectionId,
  nextSectionTitle,
  resolveGroupCreationPlan,
  SECTION_DEFAULT_HEIGHT,
  SECTION_DEFAULT_WIDTH,
  SECTION_GAP,
  sectionContentBounds,
} from '../canvas/section-model.mjs';

const InspectorPanel = /** @type {import('react').ComponentType<any>} */ (RawInspectorPanel);
const FramePresetInspector = /** @type {import('react').ComponentType<any>} */ (RawFramePresetInspector);
const DraftRefresh = /** @type {import('react').ComponentType<any>} */ (RawDraftRefresh);
const StyleInspector = /** @type {import('react').ComponentType<any>} */ (RawStyleInspector);
const BoardProperties = /** @type {import('react').ComponentType<any>} */ (RawBoardProperties);
const BoardScenarioSection = /** @type {import('react').ComponentType<any>} */ (RawBoardScenarioSection);
const BatchBoardProperties = /** @type {import('react').ComponentType<any>} */ (RawBatchBoardProperties);
const GroupProperties = /** @type {import('react').ComponentType<any>} */ (RawGroupProperties);

/**
 * 渲染右侧检查器内容：样式检查器 / 批量画板属性 / 分组（Section）属性 / 单画板属性。
 * @param {any} props
 */
export function WorkspaceInspector({
  mode,
  showingBoard = false,
  styles,
  fileError,
  history,
  boardMoves,
  data,
  model,
  bridges,
  selected,
  selectedBoardIds,
  selectedSection,
  board,
  sectionItem,
  titleFocusRequest,
  expandBoard,
  canEditCanvas = true,
  canManageScenarios = true,
  canLoginService = null,
  onLoginService = null,
  frameCreation = null,
}) {
  if (canEditCanvas && mode === 'frame') {
    return (
      <InspectorPanel title="新建 Frame" notice={fileError || frameCreation?.notice || history.notice}>
        <FramePresetInspector onSelectPreset={frameCreation?.createFromPreset} pending={Boolean(frameCreation?.pending)} />
      </InspectorPanel>
    );
  }
  if (canEditCanvas && mode === 'edit' && styles.element) {
    return (
      <StyleInspector
        styles={styles}
        notice={fileError || styles.notice}
        onExpandElement={expandBoard.expandSelectedElement}
        expandingElement={expandBoard.expanding}
      />
    );
  }
  if (mode === 'edit' && !showingBoard) {
    return null;
  }
  if (canEditCanvas && selectedBoardIds.length >= 2) {
    return (
      <InspectorPanel title={`已选 ${selectedBoardIds.length} 个画板`} notice={fileError || history.notice || boardMoves.notice}>
        <BatchBoardProperties
          data={data}
          selectedIds={selectedBoardIds}
          boards={model.boards}
          history={history}
          boardMoves={boardMoves}
          canMoveBoards
        />
      </InspectorPanel>
    );
  }
  if (canEditCanvas && sectionItem && selectedSection) {
    return (
      <InspectorPanel title={sectionItem.title || selectedSection} notice={fileError || history.notice || boardMoves.notice}>
        <GroupProperties
          key={selectedSection}
          data={data}
          id={selectedSection}
          history={history}
          focusTitleRequest={titleFocusRequest}
        />
      </InspectorPanel>
    );
  }
  if (board && selected && (canEditCanvas || canManageScenarios)) {
    return (
      <InspectorPanel title={board.title} notice={fileError || styles.notice || history.notice}>
        {canEditCanvas && <DraftRefresh styles={styles} />}
        {canEditCanvas && <BoardProperties
          key={selected}
          data={data}
          id={selected}
          boards={model.boards}
          bridges={bridges}
          history={history}
          focusTitleRequest={titleFocusRequest}
          canManageScenarios={canManageScenarios}
          canLoginService={canLoginService}
          onLoginService={onLoginService}
        />}
        {!canEditCanvas && canManageScenarios && <BoardScenarioSection
          key={'scenario:' + selected}
          data={data}
          id={selected}
          history={history}
        />}
      </InspectorPanel>
    );
  }
  return null;
}

/**
 * 工作区级分组创建辅助（供左侧场景栏 `+` 按钮与批量属性面板复用）。
 * @public
 * @param {{ data: any, model: any, history: any, boardIds?: string[], parentSceneId?: string | null, onSelect?: ((id: string, user: boolean) => void) | null }} params
 */
export async function createWorkspaceGroup({ data, model, history, boardIds = [], parentSceneId = null, onSelect }) {
  if (history.pending || !data?.canvas) return null;
  const plan = resolveGroupCreationPlan(/** @type {any} */ ({
    boardIds,
    model,
    activeSceneId: parentSceneId,
    source: 'select',
  }));
  if (!plan.ok) {
    history.report?.({ ok: false, diagnostics: [{ level: 'error', message: plan.message }] });
    return null;
  }
  const taken = new Set();
  for (const key of ['groups', 'pages', 'scenes', 'links', 'elements']) {
    for (const item of data.canvas[key] ?? []) if (item?.id) taken.add(item.id);
  }
  const id = createSectionId(taken, 'section');
  const title = nextSectionTitle(data.canvas.groups ?? []);
  const boards = (plan.boardIds ?? []).map((/** @type {string} */ bid) => model.boards.get(bid)).filter(Boolean);
  let frame;
  if (boards.length) {
    frame = sectionContentBounds(boards);
  } else {
    let maxBottom = 0;
    for (const sec of model.sections?.values() ?? []) {
      if (sec.frame) maxBottom = Math.max(maxBottom, sec.frame.y + sec.frame.h);
    }
    for (const b of model.boards?.values() ?? []) {
      maxBottom = Math.max(maxBottom, b.y + b.h);
    }
    frame = { x: 0, y: maxBottom > 0 ? Math.round(maxBottom + SECTION_GAP) : 0, w: SECTION_DEFAULT_WIDTH, h: SECTION_DEFAULT_HEIGHT };
  }
  const parent = plan.parentSceneId ?? undefined;
  const result = await history.addGroup({ id, title, kind: 'section', nav: false, ...(parent ? { parent } : {}) }, frame, plan.boardIds);
  if (!result?.ok) {
    if (result) history.report(result);
    return null;
  }
  onSelect?.(id, true);
  return id;
}
