export const canvasTabId = 'canvas';

export function createTabRegistry() {
  const types = new Map();
  return {
    register(type) {
      if (!type.kind || !type.label || types.has(type.kind)) throw new Error('标签页类型无效或重复：' + type.kind);
      types.set(type.kind, Object.freeze({ ...type }));
    },
    get: kind => types.get(kind),
    addable: () => [...types.values()].filter(type => type.kind !== canvasTabId),
    create(kind, id) {
      const type = types.get(kind);
      if (!type || kind === canvasTabId) return null;
      return { id, kind, title: type.label };
    },
  };
}

export function closeWorkspaceTab(state, id) {
  const index = state.tabs.findIndex(tab => tab.id === id);
  if (id === canvasTabId || index === -1) return state;
  const tabs = state.tabs.filter(tab => tab.id !== id);
  return { tabs, active: state.active === id ? tabs[index - 1].id : state.active };
}

export const slotNames = ['left-entry', 'left-footer', 'right-dock', 'status-left', 'status-agents', 'status-right'];

export function createSlotRegistry(extensions = []) {
  const slots = new Map(slotNames.map(name => [name, new Map()]));
  for (const { slot, id, render } of extensions) {
    const entries = slots.get(slot);
    if (!entries || !id || typeof render !== 'function' || entries.has(id)) throw new Error('插槽扩展无效或重复：' + id);
    entries.set(id, render);
  }
  return {
    entries: name => [...(slots.get(name) ?? [])],
    has: name => Boolean(slots.get(name)?.size),
  };
}

export function webpageUrl(input) {
  const value = input.trim();
  if (!/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    return url.username || url.password ? null : url.href;
  } catch {
    return null;
  }
}
