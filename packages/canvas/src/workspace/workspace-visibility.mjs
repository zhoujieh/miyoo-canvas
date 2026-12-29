// @ts-check
export const initialWorkspaceVisibility = { navigation: true, overlays: true };

/** @param {{ navigation: boolean, overlays: boolean }} state @param {string} action */
export function workspaceVisibility(state, action) {
  switch (action) {
    case 'show-workspace': return initialWorkspaceVisibility;
    case 'toggle-overlays': return { navigation: !state.overlays, overlays: !state.overlays };
    case 'hide-overlays': return { navigation: false, overlays: false };
    case 'toggle-navigation': return { ...state, navigation: !state.navigation };
    case 'pin-navigation': return { ...state, navigation: true };
    case 'close-navigation': return { ...state, navigation: false };
    default: throw new Error('未知工作区显示操作：' + action);
  }
}
