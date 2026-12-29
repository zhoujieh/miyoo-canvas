// @ts-check
/**
 * 工作台 4 个声明式扩展挂载口（布局壳与业务模块彻底解耦）：
 * 1. createNewMenuRegistry: 左栏「+ 新建」与右栏标签条末尾 `+` 的统一菜单注册口；
 * 2. createLeftTopSlotRegistry: 左栏上部固定扩展槽（topSlot，兼容展开与 48px 窄条态，无挂载不占高度）；
 * 3. createRightPaneRegistry: 右栏多标签面板注册口（支持 singleton 单例/多开声明，切 Tab 保活不重载）；
 * 4. createSlotRegistry: 底部通栏左右优先级状态槽（status-left / status-right，取消中段）。
 */

export function createNewMenuRegistry() {
  /** @type {Map<string, any>} */
  const entries = new Map();
  return {
    /** @param {any} item */
    register(item) {
      if (!item?.id || !item?.label || entries.has(item.id)) {
        throw new Error('新建菜单项无效或重复：' + item?.id);
      }
      const section = item.section === 'pane' ? 'pane' : 'primary';
      entries.set(item.id, Object.freeze({
        order: 0,
        ...item,
        section,
      }));
    },
    /** @param {string} id */
    unregister(id) {
      entries.delete(id);
    },
    primaryItems() {
      return [...entries.values()]
        .filter(item => item.section === 'primary')
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    },
    paneItems() {
      return [...entries.values()]
        .filter(item => item.section === 'pane')
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    },
    sections() {
      return {
        primary: this.primaryItems(),
        pane: this.paneItems(),
      };
    },
  };
}

/** @param {any[]} [initial] */
export function createLeftTopSlotRegistry(initial = []) {
  /** @type {Map<string, any>} */
  const entries = new Map();
  const registry = {
    /** @param {any} item */
    register(item) {
      if (!item?.id || typeof item.render !== 'function' || entries.has(item.id)) {
        throw new Error('左栏上部扩展槽无效或重复：' + item?.id);
      }
      entries.set(item.id, Object.freeze({ order: 0, ...item }));
    },
    /** @param {string} id */
    unregister(id) {
      entries.delete(id);
    },
    entries() {
      return [...entries.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    },
    has() {
      return entries.size > 0;
    },
  };
  for (const item of initial) registry.register(item);
  return registry;
}

/** @param {any[]} [initial] */
export function createRightPaneRegistry(initial = []) {
  /** @type {Map<string, any>} */
  const types = new Map();
  const registry = {
    /** @param {any} type */
    register(type) {
      if (!type?.kind || !type?.label || typeof type.render !== 'function' || types.has(type.kind)) {
        throw new Error('右栏面板类型无效或重复：' + type?.kind);
      }
      types.set(type.kind, Object.freeze({
        singleton: true,
        addable: false,
        defaultWidth: 340,
        minWidth: 260,
        maxWidth: 640,
        ...type,
      }));
    },
    /** @param {string} kind */
    unregister(kind) {
      types.delete(kind);
    },
    /** @param {string} kind */
    get: kind => types.get(kind) ?? null,
    list: () => [...types.values()],
    addable: () => [...types.values()].filter(type => type.addable),
  };
  for (const item of initial) registry.register(item);
  return registry;
}

export const slotNames = Object.freeze(['status-left', 'status-right']);

/** @param {any[]} [extensions] */
export function createSlotRegistry(extensions = []) {
  /** @type {Map<string, Map<string, any>>} */
  const slots = new Map(slotNames.map(name => [name, new Map()]));
  /** @param {{ slot: string, id: string, render: Function, priority?: number }} entry */
  const register = ({ slot, id, render, priority = 0 }) => {
    const entries = slots.get(slot);
    if (!entries || !id || typeof render !== 'function' || entries.has(id)) {
      throw new Error('状态槽扩展无效或重复：' + id);
    }
    entries.set(id, Object.freeze({ id, render, priority: Number(priority) || 0 }));
  };
  for (const extension of extensions) register(extension);
  return {
    register,
    /** @param {string} slot @param {string} id */
    unregister(slot, id) {
      slots.get(slot)?.delete(id);
    },
    /** @param {string} name */
    entries: name => [...(slots.get(name)?.values() ?? [])]
      .sort((a, b) => b.priority - a.priority)
      .map(entry => [entry.id, entry.render, entry.priority]),
    /** @param {string} name */
    has: name => Boolean(slots.get(name)?.size),
  };
}
