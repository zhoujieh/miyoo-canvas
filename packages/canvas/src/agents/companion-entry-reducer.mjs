// @ts-check
import { COMPANION_ANCHOR_KINDS, COMPANION_STATES } from './companion-entry-model.mjs';

/**
 * @typedef {object} CompanionSurfaceUiState
 * @property {string} text
 * @property {boolean} capsuleInputFocused
 * @property {boolean} composing
 * @property {boolean} submitting
 * @property {{ message: string, code: string | null } | null} submitError
 * @property {string[]} selectedSkills
 * @property {string[]} selectedMcps
 * @property {boolean} submenuOpen
 * @property {boolean} agentPickerOpen
 * @property {string} agentPickerView
 * @property {any} pendingLaunchConfig
 * @property {boolean} hasPendingSubmit
 * @property {any} localSelectedBot
 * @property {boolean} preferSessionTarget
 * @property {boolean} pillHovered
 * @property {boolean} capsuleMultiline
 * @property {boolean} morphing
 * @property {boolean} pinMorphSettled
 * @property {{ nonce: number, prev: string, current: string, seq: number }} stageTransition
 * @property {number} dismissedGhostSeq
 */

/**
 * @typedef {{
 *   type: string,
 *   [key: string]: any,
 * }} CompanionSurfaceUiAction
 */

/**
 * @param {any} input
 */
export function deriveCompanionAnchorMeta({ anchor = null, focusPinId = null, initialDraftText = '' }) {
  const isCommentDraft = anchor?.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT;
  const isPinAnchor = anchor?.kind === COMPANION_ANCHOR_KINDS.PIN;
  const isParkedPinDraft = Boolean(isPinAnchor && (anchor?.freeCanvas || anchor?.parkedBoardDraft));
  const isExpandIntent = Boolean(anchor?.expandIntentId);
  const isPinDraftComposer = Boolean(isParkedPinDraft || (isPinAnchor && (anchor?.commentAnnotationId || anchor?.commentItemId)));
  const activeDraftId = isExpandIntent
    ? `expand:${anchor.expandIntentId}`
    : isCommentDraft
      ? (anchor.draftId ?? '')
      : (isPinDraftComposer ? `pin:${anchor.draftId ?? focusPinId ?? ''}` : '');
  const resolvedInitialDraftText = isCommentDraft
    ? String(initialDraftText ?? '')
    : (isPinDraftComposer ? String(anchor.draftText ?? initialDraftText ?? '') : '');
  const isSceneEntryAnchor = Boolean(
    anchor?.kind === COMPANION_ANCHOR_KINDS.EMPTY_SCENE || anchor?.kind === COMPANION_ANCHOR_KINDS.SCENE_CREATED,
  );
  return {
    isCommentDraft,
    isPinAnchor,
    isParkedPinDraft,
    isExpandIntent,
    isPinDraftComposer,
    activeDraftId,
    resolvedInitialDraftText,
    isSceneEntryAnchor,
  };
}

/**
 * @param {{ initialDraftText?: string, initialNonce?: number, initialStage?: string }} [options]
 * @returns {CompanionSurfaceUiState}
 */
export function createCompanionSurfaceUiState(/** @type {any} */ { initialDraftText = '', initialNonce = 0, initialStage = 'hidden' } = {}) {
  return {
    text: String(initialDraftText ?? ''),
    capsuleInputFocused: false,
    composing: false,
    submitting: false,
    submitError: null,
    selectedSkills: [],
    selectedMcps: [],
    submenuOpen: false,
    agentPickerOpen: false,
    agentPickerView: 'sessions',
    pendingLaunchConfig: null,
    hasPendingSubmit: false,
    localSelectedBot: null,
    preferSessionTarget: false,
    pillHovered: false,
    capsuleMultiline: false,
    morphing: false,
    pinMorphSettled: false,
    stageTransition: { nonce: initialNonce, prev: initialStage, current: initialStage, seq: 0 },
    dismissedGhostSeq: 0,
  };
}

/**
 * @param {string[]} list
 * @param {string} id
 */
function toggleStringItem(list, id) {
  return list.includes(id) ? list.filter(x => x !== id) : [...list, id];
}

/**
 * @param {CompanionSurfaceUiState} state
 * @param {CompanionSurfaceUiAction} action
 * @returns {CompanionSurfaceUiState}
 */
export function reduceCompanionSurfaceUi(state, action) {
  switch (action.type) {
    case 'SET_TEXT': {
      const next = typeof action.updater === 'function' ? action.updater(state.text) : String(action.value ?? '');
      return next === state.text ? state : { ...state, text: next };
    }
    case 'SYNC_DRAFT_ID': {
      const nextText = String(action.initialDraftText ?? '');
      if (state.text === nextText && !state.capsuleInputFocused) return state;
      return { ...state, text: nextText, capsuleInputFocused: false };
    }
    case 'SET_FIELD': {
      const key = /** @type {keyof CompanionSurfaceUiState} */ (action.key);
      const nextVal = typeof action.value === 'function' ? action.value(state[key]) : action.value;
      return Object.is(state[key], nextVal) ? state : { ...state, [key]: nextVal };
    }
    case 'TOGGLE_SKILL':
      return { ...state, selectedSkills: toggleStringItem(state.selectedSkills, action.id) };
    case 'TOGGLE_MCP':
      return { ...state, selectedMcps: toggleStringItem(state.selectedMcps, action.id) };
    case 'ADD_CAPABILITY': {
      if (action.kind === 'mcp') {
        return state.selectedMcps.includes(action.id) ? state : { ...state, selectedMcps: [...state.selectedMcps, action.id] };
      }
      return state.selectedSkills.includes(action.id) ? state : { ...state, selectedSkills: [...state.selectedSkills, action.id] };
    }
    case 'SET_AGENT_PICKER': {
      const isOpen = Boolean(action.open);
      return {
        ...state,
        agentPickerOpen: isOpen,
        submenuOpen: isOpen,
        ...(isOpen && action.view ? { agentPickerView: action.view } : null),
        ...(!isOpen ? { hasPendingSubmit: false } : null),
      };
    }
    case 'SET_AGENT_PICKER_VIEW':
      return {
        ...state,
        agentPickerView: action.view,
        ...(action.view === 'sessions' ? { pendingLaunchConfig: null } : null),
      };
    case 'SET_LAUNCH_SELECTION':
      return {
        ...state,
        preferSessionTarget: true,
        localSelectedBot: null,
        pendingLaunchConfig: action.config,
      };
    case 'SELECT_BOT_TARGET':
      return {
        ...state,
        pendingLaunchConfig: null,
        preferSessionTarget: false,
        localSelectedBot: action.bot,
        hasPendingSubmit: false,
      };
    case 'SELECT_SESSION_TARGET':
      return {
        ...state,
        pendingLaunchConfig: null,
        preferSessionTarget: true,
        localSelectedBot: null,
        hasPendingSubmit: false,
      };
    case 'CONFIRM_LAUNCH_SUCCEEDED':
      return {
        ...state,
        preferSessionTarget: true,
        localSelectedBot: null,
        ...(action.clearPendingSubmit ? { hasPendingSubmit: false } : null),
      };
    case 'RESET_ON_DISMISS':
      return {
        ...state,
        text: '',
        capsuleInputFocused: false,
        agentPickerOpen: false,
        submenuOpen: false,
      };
    case 'RESET_ON_HIDDEN':
      return {
        ...state,
        text: action.clearText ? '' : state.text,
        capsuleInputFocused: false,
        submenuOpen: false,
        agentPickerOpen: false,
        pillHovered: action.resetVisuals ? false : state.pillHovered,
        capsuleMultiline: action.resetVisuals ? false : state.capsuleMultiline,
      };
    case 'SUBMIT_START':
      return { ...state, submitting: true, submitError: null };
    case 'SUBMIT_SUCCEEDED':
      return { ...state, submitting: false, submitError: null, text: '' };
    case 'SUBMIT_FAILED':
      return { ...state, submitting: false, submitError: action.error };
    case 'SYNC_STAGE': {
      const prevSt = state.stageTransition;
      if (prevSt.nonce !== action.nonce) {
        return {
          ...state,
          stageTransition: { nonce: action.nonce, prev: action.stage, current: action.stage, seq: prevSt.seq + 1 },
        };
      }
      if (prevSt.current !== action.stage) {
        return {
          ...state,
          stageTransition: { nonce: action.nonce, prev: prevSt.current, current: action.stage, seq: prevSt.seq + 1 },
        };
      }
      return state;
    }
    case 'DISMISS_GHOST':
      return action.seq === state.dismissedGhostSeq ? state : { ...state, dismissedGhostSeq: action.seq };
    default:
      return state;
  }
}

/**
 * @param {{ anchor?: any, styleSummary?: any, styleDiffs?: any, pinContext?: any }} params
 * @returns {string}
 */
export function resolveCompanionPlaceholder({ anchor, styleSummary, styleDiffs, pinContext }) {
  if (anchor?.expandPlaceholder) return anchor.expandPlaceholder;
  if (styleSummary || styleDiffs?.length) return '补充说明，或回车直发';
  if (pinContext) return '继续追问，/ 选工具';
  if (anchor?.kind === COMPANION_ANCHOR_KINDS.EMPTY_SCENE || anchor?.kind === COMPANION_ANCHOR_KINDS.SCENE_CREATED) {
    return anchor?.preferSceneNavDock ? '告诉 AI 怎么改，/ 选工具' : '描述想生成的页面，回车建板';
  }
  return '告诉 AI 怎么改，/ 选工具';
}

/**
 * @param {{ effectivePhase: string, phase: string, hasAnchor: boolean, isCommentDraft: boolean, isCameraMoving: boolean }} params
 */
export function resolveCompanionSurfaceFlags({ effectivePhase, phase, hasAnchor, isCommentDraft, isCameraMoving }) {
  const isPill = effectivePhase === COMPANION_STATES.PILL || effectivePhase === COMPANION_STATES.HOVER_ARMING;
  const isCard = effectivePhase === COMPANION_STATES.SESSION_CARD;
  const isComposer = !isPill && !isCard && phase !== COMPANION_STATES.HIDDEN;
  const canPossiblyShow = Boolean(phase !== COMPANION_STATES.HIDDEN && hasAnchor && !(isCommentDraft && isCameraMoving));
  return { isPill, isCard, isComposer, canPossiblyShow };
}

/**
 * @param {{ roundedX: number, roundedY: number, targetWidth: number, effectiveExpandDir: string, isCommentDraft: boolean, growOrigin?: string | null }} params
 * @returns {import('react').CSSProperties}
 */
export function resolveCompanionPortalStyle({ roundedX, roundedY, targetWidth, effectiveExpandDir, isCommentDraft, growOrigin = null }) {
  return {
    left: `${roundedX}px`,
    top: `${roundedY}px`,
    ...(effectiveExpandDir === 'left' ? { width: `${targetWidth}px` } : null),
    ...(isCommentDraft ? { transformOrigin: growOrigin || (effectiveExpandDir === 'left' ? 'right center' : 'left center') } : null),
  };
}
