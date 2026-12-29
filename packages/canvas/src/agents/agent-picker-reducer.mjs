// @ts-check
import {
  loadAgentLaunchPreference,
  loadSelectedBotPreference,
  resolveSelectedLaunchAgent,
} from './agent-launch-model.mjs';

/**
 * @typedef {object} AgentPickerUiState
 * @property {{ bots: any[], selectedBot: any, sceneBots: any }} fetchedBotState
 * @property {Set<string>} failedAvatars
 * @property {string | null} pickedBotId
 * @property {string | null} pickedAgentId
 * @property {string | null} pickedModelId
 * @property {string | null} pickedEffort
 * @property {number | null} hoveredModelIdx
 * @property {number | null} hoveredSessionIdx
 * @property {string} submitError
 * @property {string | null} retryOpId
 * @property {boolean} submitting
 * @property {boolean} linkOpen
 * @property {{ width: number, height: number, animate: boolean } | null} viewportSize
 */

/**
 * @param {{ selectedLaunchConfig?: any, installedAgents?: any[], defaultAgentId?: string | null, storage?: any, botScopeKey?: string }} params
 * @returns {AgentPickerUiState}
 */
export function createAgentPickerUiState(/** @type {any} */ {
  selectedLaunchConfig = null,
  installedAgents = [],
  defaultAgentId = null,
  storage = null,
  botScopeKey = '',
}) {
  const initialAgentId = (selectedLaunchConfig?.agent && installedAgents.some((/** @type {any} */ item) => item.id === selectedLaunchConfig.agent))
    ? selectedLaunchConfig.agent
    : (resolveSelectedLaunchAgent(installedAgents, loadAgentLaunchPreference(storage), defaultAgentId)?.id ?? null);
  return {
    fetchedBotState: { bots: [], selectedBot: null, sceneBots: null },
    failedAvatars: new Set(),
    pickedBotId: loadSelectedBotPreference(storage, botScopeKey),
    pickedAgentId: initialAgentId,
    pickedModelId: selectedLaunchConfig?.model ?? null,
    pickedEffort: selectedLaunchConfig?.effort ?? null,
    hoveredModelIdx: null,
    hoveredSessionIdx: null,
    submitError: '',
    retryOpId: null,
    submitting: false,
    linkOpen: false,
    viewportSize: null,
  };
}

/**
 * @param {AgentPickerUiState} state
 * @param {{ type: string, [key: string]: any }} action
 * @returns {AgentPickerUiState}
 */
export function reduceAgentPickerUi(state, action) {
  switch (action.type) {
    case 'SET_FETCHED_BOTS':
      return { ...state, fetchedBotState: action.payload };
    case 'MARK_AVATAR_FAILED': {
      if (state.failedAvatars.has(action.key)) return state;
      const next = new Set(state.failedAvatars);
      next.add(action.key);
      return { ...state, failedAvatars: next };
    }
    case 'SET_PICKED_BOT':
      return state.pickedBotId === (action.botId ?? null) ? state : { ...state, pickedBotId: action.botId ?? null };
    case 'SET_PICKED_AGENT':
      return state.pickedAgentId === (action.agentId ?? null) ? state : { ...state, pickedAgentId: action.agentId ?? null };
    case 'SELECT_PROVIDER':
      return {
        ...state,
        pickedAgentId: action.agentId,
        pickedModelId: null,
        pickedEffort: null,
        hoveredModelIdx: null,
        submitError: '',
        retryOpId: null,
      };
    case 'SELECT_MODEL':
      return {
        ...state,
        hoveredModelIdx: null,
        pickedModelId: action.modelId,
        pickedEffort: action.effort ?? null,
        submitError: '',
      };
    case 'SELECT_EFFORT':
      return { ...state, pickedEffort: action.effort ?? null, submitError: '' };
    case 'SET_HOVERED_SESSION':
      return state.hoveredSessionIdx === action.index ? state : { ...state, hoveredSessionIdx: action.index };
    case 'SET_HOVERED_MODEL':
      return state.hoveredModelIdx === action.index ? state : { ...state, hoveredModelIdx: action.index };
    case 'RESET_HOVERS':
      if (state.hoveredSessionIdx === null && state.hoveredModelIdx === null) return state;
      return { ...state, hoveredSessionIdx: null, hoveredModelIdx: null };
    case 'SET_LINK_OPEN':
      return state.linkOpen === Boolean(action.open) ? state : { ...state, linkOpen: Boolean(action.open) };
    case 'SUBMIT_START':
      return { ...state, submitError: '', submitting: true };
    case 'SUBMIT_SUCCEEDED':
      return { ...state, retryOpId: null, submitting: false };
    case 'SUBMIT_FAILED':
      return {
        ...state,
        submitting: false,
        ...(action.busy ? null : { submitError: action.message, retryOpId: action.retryOpId ?? null }),
      };
    case 'SUBMIT_FINISHED':
      return state.submitting ? { ...state, submitting: false } : state;
    case 'SET_VIEWPORT_SIZE': {
      const next = action.size;
      if (next === null) return state.viewportSize === null ? state : { ...state, viewportSize: null };
      if (state.viewportSize && state.viewportSize.width === next.width && state.viewportSize.height === next.height) {
        return state;
      }
      return { ...state, viewportSize: { width: next.width, height: next.height, animate: Boolean(state.viewportSize) } };
    }
    default:
      return state;
  }
}

/**
 * @param {{
 *   onlineBots: any[],
 *   labeledSessions: any[],
 *   activeBotId: string | null,
 *   selectedAgentId: string | null,
 *   hoveredSessionIdx: number | null,
 *   currentModels: any[],
 *   activeModelId: string | null,
 *   hoveredModelIdx: number | null,
 *   canCreate: boolean,
 *   hasActions: boolean,
 * }} params
 */
export function computeAgentPickerNavModel(/** @type {any} */ {
  onlineBots,
  labeledSessions,
  activeBotId,
  selectedAgentId,
  hoveredSessionIdx,
  currentModels,
  activeModelId,
  hoveredModelIdx,
  canCreate,
  hasActions,
}) {
  const totalTargets = onlineBots.length + labeledSessions.length;
  const navCount = totalTargets + (canCreate ? 1 : 0) + (hasActions ? 1 : 0);
  const selectedBotIdx = activeBotId ? onlineBots.findIndex((/** @type {any} */ b) => b.id === activeBotId) : -1;
  const selectedSessionIdx = !activeBotId
    ? labeledSessions.findIndex((/** @type {any} */ a) => selectedAgentId && a.agentId === selectedAgentId)
    : -1;
  const selectedTargetIdx = selectedBotIdx >= 0
    ? selectedBotIdx
    : (selectedSessionIdx >= 0 ? onlineBots.length + selectedSessionIdx : -1);
  const highlightedSessionIdx = hoveredSessionIdx !== null && hoveredSessionIdx < navCount
    ? hoveredSessionIdx
    : null;
  const sessionKeyNavIndex = highlightedSessionIdx ?? selectedTargetIdx;

  const selectedModelIdx = currentModels.length > 0
    ? currentModels.findIndex((/** @type {any} */ m) => m.id === activeModelId)
    : -1;
  const highlightedModelIdx = hoveredModelIdx !== null && hoveredModelIdx < currentModels.length
    ? hoveredModelIdx
    : null;
  const modelKeyNavIndex = highlightedModelIdx ?? selectedModelIdx;

  return {
    totalTargets,
    navCount,
    selectedTargetIdx,
    highlightedSessionIdx,
    sessionKeyNavIndex,
    selectedModelIdx,
    highlightedModelIdx,
    modelKeyNavIndex,
  };
}
