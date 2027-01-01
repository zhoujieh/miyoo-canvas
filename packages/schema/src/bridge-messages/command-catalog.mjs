// @ts-check
import { BRIDGE_COMMANDS, BRIDGE_INSPECTION_EVENTS, BRIDGE_PAGE_TYPES } from './constants.mjs';

export const BRIDGE_COMMANDS_CATALOG = {
  [BRIDGE_COMMANDS.SET_INSPECT_MODE]: {
    payloadFields: ['active'],
    nestedMode: 'none',
  },
  [BRIDGE_COMMANDS.SET_CANVAS_TOOL]: {
    payloadFields: ['tool', 'preserveSelection'],
    nestedMode: 'forward',
  },
  [BRIDGE_COMMANDS.CANVAS_ZOOM_SHORTCUTS]: {
    payloadFields: ['active'],
    nestedMode: 'forward',
  },
  [BRIDGE_COMMANDS.CANVAS_SPACE]: {
    payloadFields: ['active'],
    nestedMode: 'forward',
  },
  [BRIDGE_COMMANDS.CANVAS_PICK]: {
    payloadFields: ['active'],
    nestedMode: 'forward',
  },
  [BRIDGE_COMMANDS.CLEAR_HOVER]: {
    payloadFields: [],
    nestedMode: 'forward',
  },
  [BRIDGE_COMMANDS.CANVAS_METRICS]: {
    payloadFields: ['active', 'metrics'],
    nestedMode: 'forward',
  },
  [BRIDGE_COMMANDS.CANVAS_SELECT_PARENT]: {
    payloadFields: [],
    nestedMode: 'targetActiveNested',
  },
  [BRIDGE_COMMANDS.PICK_AT]: {
    payloadFields: ['x', 'y'],
    nestedMode: 'none',
  },
  [BRIDGE_COMMANDS.SELECT_ELEMENT]: {
    payloadFields: ['selector'],
    nestedMode: 'viaNested',
  },
  [BRIDGE_COMMANDS.MEASURE_ELEMENT]: {
    payloadFields: ['selector', 'route'],
    nestedMode: 'viaNested',
  },
  [BRIDGE_COMMANDS.CLEAR_SELECTION]: {
    payloadFields: [],
    nestedMode: 'forward',
  },
  [BRIDGE_COMMANDS.APPLY_STYLES]: {
    payloadFields: [
      'selector',
      'patch',
      'reset',
      'route',
      'expected',
      'ruleSelector',
      'fallbackSignature',
      'highlightShared',
    ],
    nestedMode: 'viaNested',
  },
  [BRIDGE_COMMANDS.RESOLVE_SHARED_STYLE]: {
    payloadFields: ['selector', 'prop'],
    nestedMode: 'viaNested',
  },
  [BRIDGE_COMMANDS.CLEAR_SHARED_OUTLINES]: {
    payloadFields: [],
    nestedMode: 'none',
  },
  [BRIDGE_COMMANDS.RESET_ALL_STYLES]: {
    payloadFields: [],
    nestedMode: 'forward',
  },
  [BRIDGE_COMMANDS.SYNC_ANCHORS]: {
    payloadFields: ['notes'],
    nestedMode: 'forward',
  },
  [BRIDGE_COMMANDS.SYNC_LINK_ANCHORS]: {
    payloadFields: ['anchors'],
    nestedMode: 'forward',
  },
  [BRIDGE_COMMANDS.CAPTURE_ANCHOR]: {
    payloadFields: ['x', 'y'],
    nestedMode: 'none',
  },
  [BRIDGE_COMMANDS.FOCUS_ANCHOR]: {
    payloadFields: ['note', 'request'],
    nestedMode: 'viaNested',
  },
  [BRIDGE_COMMANDS.RESTORE_ANCHOR_V2]: {
    payloadFields: ['anchor', 'note', 'request', 'trustDomain'],
    nestedMode: 'viaNested',
  },
  [BRIDGE_COMMANDS.PING]: {
    payloadFields: [],
    nestedMode: 'none',
  },
  [BRIDGE_COMMANDS.GET_STATE]: {
    payloadFields: [],
    nestedMode: 'nestedQuery',
  },
  [BRIDGE_COMMANDS.CAPTURE_SNAPSHOT]: {
    payloadFields: ['scale', 'fetchBudgetMs'],
    nestedMode: 'none',
  },
  [BRIDGE_COMMANDS.NAVIGATE]: {
    payloadFields: ['action'],
    nestedMode: 'none',
  },
  [BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION]: {
    payloadFields: ['selector', 'timeoutMs'],
    nestedMode: 'viaNested',
  },
  [BRIDGE_COMMANDS.SCROLL_TO]: {
    payloadFields: ['x', 'y', 'restoreRoute'],
    nestedMode: 'none',
  },
  [BRIDGE_COMMANDS.SET_THEME]: {
    payloadFields: ['theme'],
    nestedMode: 'none',
  },
  [BRIDGE_COMMANDS.CHECK_AUTH_STATE]: {
    payloadFields: [],
    nestedMode: 'none',
  },
};

export const BRIDGE_INSPECTION_EVENTS_CATALOG = {
  [BRIDGE_INSPECTION_EVENTS.COMMENT_POINTER]: {
    sourceType: BRIDGE_PAGE_TYPES.COMMENT_POINTER,
    fields: ['point'],
  },
  [BRIDGE_INSPECTION_EVENTS.COMMENT_POINTER_RELEASE]: {
    sourceType: BRIDGE_PAGE_TYPES.COMMENT_POINTER,
    fields: ['point'],
  },
  [BRIDGE_INSPECTION_EVENTS.CANVAS_POINTER]: {
    sourceType: BRIDGE_PAGE_TYPES.CANVAS_POINTER,
    fields: ['x', 'y', 'phase'],
  },
  [BRIDGE_INSPECTION_EVENTS.CANVAS_ZOOM]: {
    sourceType: BRIDGE_PAGE_TYPES.CANVAS_ZOOM,
    fields: ['x', 'y', 'deltaY', 'deltaMode', 'pageHeight', 'factor', 'dx', 'dy'],
  },
  [BRIDGE_INSPECTION_EVENTS.INSPECT_SELECT]: {
    sourceType: BRIDGE_PAGE_TYPES.INSPECT_SELECT,
    fields: ['element', 'enterEdit'],
  },
  [BRIDGE_INSPECTION_EVENTS.SHORTCUT]: {
    sourceType: BRIDGE_PAGE_TYPES.SHORTCUT,
    fields: ['key', 'redo'],
  },
  [BRIDGE_INSPECTION_EVENTS.ANNOTATION_ADD]: {
    sourceType: BRIDGE_PAGE_TYPES.ANNOTATION_ADD,
    fields: ['anchor', 'point'],
  },
  [BRIDGE_INSPECTION_EVENTS.FOLLOW_LINK]: {
    sourceType: BRIDGE_PAGE_TYPES.FOLLOW_LINK,
    fields: ['edgeId'],
  },
  [BRIDGE_INSPECTION_EVENTS.LINK_ANCHOR_HOVER]: {
    sourceType: BRIDGE_PAGE_TYPES.LINK_ANCHOR_HOVER,
    fields: ['edgeId'],
  },
  [BRIDGE_INSPECTION_EVENTS.SPACE]: {
    sourceType: BRIDGE_PAGE_TYPES.SPACE,
    fields: ['active', 'reason'],
  },
};
