// @ts-check
import { worldToScreen } from '../canvas/canvas-camera-store.mjs';
import { PIN_SIZE } from '../review/review-geometry.mjs';
import { COMPANION_ANCHOR_KINDS } from './companion-entry-model.mjs';

/**
 * @typedef {object} CompanionWorkspaceUiState
 * @property {any} selectedBot
 * @property {boolean} preferSessionTarget
 * @property {any} restoreNotice
 * @property {string | null} recentlyCreatedSceneId
 * @property {boolean} sceneEntryVisible
 * @property {{ nonce: number, target: 'composer' | 'followup', text: string } | null} promptVoiceResult
 * @property {{ x: number, y: number } | null} lastPointerPoint
 * @property {number} layoutVersion
 * @property {any} layoutSnapshot
 */

/**
 * @returns {CompanionWorkspaceUiState}
 */
export function createCompanionWorkspaceUiState() {
  return {
    selectedBot: null,
    preferSessionTarget: false,
    restoreNotice: null,
    recentlyCreatedSceneId: null,
    sceneEntryVisible: false,
    promptVoiceResult: null,
    lastPointerPoint: null,
    layoutVersion: 0,
    layoutSnapshot: null,
  };
}

/**
 * @param {CompanionWorkspaceUiState} state
 * @param {{ type: string, [key: string]: any }} action
 * @returns {CompanionWorkspaceUiState}
 */
export function reduceCompanionWorkspaceUi(state, action) {
  switch (action.type) {
    case 'SELECT_BOT':
      return { ...state, preferSessionTarget: false, selectedBot: action.bot ?? null };
    case 'SELECT_SESSION_TARGET':
      return { ...state, preferSessionTarget: true, selectedBot: null };
    case 'SET_RESTORE_NOTICE':
      return Object.is(state.restoreNotice, action.notice ?? null)
        ? state
        : { ...state, restoreNotice: action.notice ?? null };
    case 'SET_RECENTLY_CREATED_SCENE':
      return state.recentlyCreatedSceneId === (action.sceneId ?? null)
        ? state
        : { ...state, recentlyCreatedSceneId: action.sceneId ?? null };
    case 'SET_SCENE_ENTRY_VISIBLE':
      return state.sceneEntryVisible === Boolean(action.visible)
        ? state
        : { ...state, sceneEntryVisible: Boolean(action.visible) };
    case 'APPLY_SCENE_ENTRY_TRANSITION': {
      const nextRecent = action.recentlyCreatedSceneId !== undefined ? action.recentlyCreatedSceneId : state.recentlyCreatedSceneId;
      const nextVisible = action.sceneEntryVisible !== undefined ? Boolean(action.sceneEntryVisible) : state.sceneEntryVisible;
      if (nextRecent === state.recentlyCreatedSceneId && nextVisible === state.sceneEntryVisible) return state;
      return { ...state, recentlyCreatedSceneId: nextRecent, sceneEntryVisible: nextVisible };
    }
    case 'SET_PROMPT_VOICE_RESULT':
      return { ...state, promptVoiceResult: action.result ?? null };
    case 'SET_POINTER_POINT': {
      const nextPoint = action.point ?? null;
      if (!nextPoint && !state.lastPointerPoint) return state;
      if (nextPoint && state.lastPointerPoint
        && state.lastPointerPoint.x === nextPoint.x
        && state.lastPointerPoint.y === nextPoint.y) {
        return state;
      }
      return { ...state, lastPointerPoint: nextPoint };
    }
    case 'BUMP_LAYOUT':
      return { ...state, layoutVersion: state.layoutVersion + 1 };
    case 'COMMIT_SPACE_PAN_POINT':
      return { ...state, lastPointerPoint: action.point ?? null, layoutVersion: state.layoutVersion + 1 };
    case 'SET_LAYOUT_SNAPSHOT':
      return state.layoutSnapshot === action.snapshot ? state : { ...state, layoutSnapshot: action.snapshot };
    default:
      return state;
  }
}

/**
 * @param {any} layoutSnapshot
 */
export function computeCachedPlaneRect(layoutSnapshot) {
  const planeLeft = layoutSnapshot?.planeRect?.left ?? null;
  const planeTop = layoutSnapshot?.planeRect?.top ?? null;
  const planeWidth = layoutSnapshot?.planeRect?.width ?? null;
  const planeHeight = layoutSnapshot?.planeRect?.height ?? null;
  if (!(planeWidth > 0 && planeHeight > 0)) return null;
  return {
    left: planeLeft,
    top: planeTop,
    right: planeLeft + planeWidth,
    bottom: planeTop + planeHeight,
    width: planeWidth,
    height: planeHeight,
  };
}

/**
 * @param {{ sceneId?: string | null, targetAgent?: any, mergedAgents?: any[], selectedBoardIds?: string[] }} params
 */
export function resolveSceneBoundAgent({ sceneId, targetAgent, mergedAgents = [], selectedBoardIds = [] }) {
  if (targetAgent?.agentId) {
    if (!sceneId || String(sceneId).startsWith(':')) return targetAgent;
    if (Array.isArray(targetAgent.groupIds) && targetAgent.groupIds.includes(sceneId)) return targetAgent;
    if (selectedBoardIds.length > 0) return targetAgent;
  }
  if (!sceneId || String(sceneId).startsWith(':')) return targetAgent ?? null;
  return mergedAgents.find(a => Array.isArray(a?.groupIds) && a.groupIds.includes(sceneId)) ?? null;
}

/**
 * @param {any} model
 */
export function collectModelEntityIds(model) {
  const sectionIds = new Set();
  for (const sec of model?.sections?.values?.() ?? []) {
    if (sec?.id) sectionIds.add(sec.id);
  }
  const boardIds = new Set();
  for (const bId of model?.boards?.keys?.() ?? []) {
    if (bId) boardIds.add(bId);
  }
  const sceneGroupIds = new Set();
  for (const nav of model?.navigation ?? []) {
    if (nav?.id) sceneGroupIds.add(nav.id);
    for (const item of nav?.items ?? []) {
      if (item?.id) sceneGroupIds.add(item.id);
    }
  }
  return { sectionIds, boardIds, sceneGroupIds };
}

/**
 * @param {{ prevEditing: any, editingSceneId: any, prevSceneId: any, currentSceneId: any, prevWorking: { sceneId: any, working: boolean }, isSceneWorking: boolean, settledSceneIds: any }} params
 */
export function resolveSceneEntryTransition({
  prevEditing,
  editingSceneId,
  prevSceneId,
  currentSceneId,
  prevWorking,
  isSceneWorking,
  settledSceneIds,
}) {
  const isRealScene = Boolean(currentSceneId && !String(currentSceneId).startsWith(':'));
  /** @type {string | null | undefined} */
  let recentlyCreatedSceneId;
  /** @type {boolean | undefined} */
  let sceneEntryVisible;
  if (prevEditing && !editingSceneId && prevEditing === currentSceneId && isRealScene) {
    recentlyCreatedSceneId = prevEditing;
    sceneEntryVisible = true;
  }
  if (prevSceneId !== currentSceneId) {
    sceneEntryVisible = isRealScene;
  }
  const settledNow = Boolean(isRealScene && (
    (prevWorking.sceneId === currentSceneId && prevWorking.working && !isSceneWorking)
    || (Array.isArray(settledSceneIds) && settledSceneIds.includes(currentSceneId))
  ));
  if (settledNow) sceneEntryVisible = true;
  return { recentlyCreatedSceneId, sceneEntryVisible };
}

/**
 * @param {{ latestEntry: any, bounds: any, camera: any, sceneId: string | null, screenPoint?: { x: number, y: number } | null }} params
 */
export function buildFreeDraftPinAnchor({ latestEntry, bounds, camera, sceneId, screenPoint = null }) {
  const projectedRaw = latestEntry.worldPoint && bounds
    ? worldToScreen(latestEntry.worldPoint, camera, bounds)
    : null;
  const fallbackRaw = projectedRaw ?? latestEntry.clientPoint ?? (
    Number.isFinite(latestEntry.x) && Number.isFinite(latestEntry.y)
      ? { x: latestEntry.x, y: latestEntry.y }
      : null
  );
  const pt = screenPoint ?? (fallbackRaw ? { x: fallbackRaw.x + PIN_SIZE / 2, y: fallbackRaw.y - PIN_SIZE / 2 } : { x: 640, y: 360 });
  return {
    kind: COMPANION_ANCHOR_KINDS.PIN,
    sceneId: latestEntry.sceneId ?? sceneId ?? null,
    boardId: null,
    freeCanvas: true,
    isUnsentDraft: true,
    draftId: latestEntry.id,
    draftText: String(latestEntry.text ?? latestEntry.draftText ?? ''),
    worldPoint: latestEntry.worldPoint ?? null,
    point: { x: Math.round(pt.x), y: Math.round(pt.y) },
  };
}

/**
 * @param {{ current: any, scene: any, styles: any, mergedAgents: any[], activeAgents: any[] }} params
 */
export function buildHotwordsContext({ current, scene, styles, mergedAgents, activeAgents }) {
  return {
    sceneTitle: current?.title ?? '',
    visibleBoardTitles: (scene?.boards ?? []).map((/** @type {any} */ b) => b?.title).filter(Boolean),
    selectedText: styles?.element?.text ?? '',
    activeBotNames: mergedAgents.map(a => a?.displayName || a?.name).filter(Boolean),
    sessionNames: activeAgents.map(a => a?.sessionTitle || a?.name).filter(Boolean),
  };
}

const COMPANION_PILL_EXEMPT_ANCHOR_KINDS = new Set([
  COMPANION_ANCHOR_KINDS.COMMENT_DRAFT,
  COMPANION_ANCHOR_KINDS.PIN,
]);

/**
 * 根据「随行 AI 悬浮球」开关过滤锚点：
 * - 开启时原样放行全部锚点；
 * - 关闭时仅放行评论草稿、已有评论/状态头像钉与显式 expandIntentId，
 *   其余自动随行悬浮球锚点（单画板、多画板、元素、分组、空场景/新建场景左栏停靠球等）一律返回 null。
 * @param {any} anchor
 * @param {boolean} companionPillEnabled
 */
export function filterAnchorByCompanionPillEnabled(anchor, companionPillEnabled) {
  if (companionPillEnabled || !anchor) return anchor ?? null;
  if (COMPANION_PILL_EXEMPT_ANCHOR_KINDS.has(anchor.kind) || Boolean(anchor.expandIntentId)) {
    return anchor;
  }
  return null;
}

/**
 * 判断是否应在画布中央展示首次启动/空画布全局 Chat 入口
 */
export function shouldShowEmptyCanvasChat(/** @type {any} */ {
  entries = [],
  scene = null,
  canCollaborateAgent = true,
  isPublicReview = false,
} = {}) {
  if (!canCollaborateAgent || isPublicReview) return false;
  if (!Array.isArray(entries) || entries.length === 0) return true;
  const boardCount = Array.isArray(scene?.boards) ? scene.boards.length : 0;
  const elementCount = Array.isArray(scene?.elements) ? scene.elements.length : 0;
  return boardCount === 0 && elementCount === 0;
}
