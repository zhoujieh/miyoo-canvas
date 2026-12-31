// @ts-check
import { WORKSPACE_COMMANDS } from './workspace-store.mjs';

/**
 * @typedef {object} ExtensionHiddenStorageSpec
 * @property {string} keyPrefix
 * @property {string} [serializedValue]
 */

/**
 * @typedef {object} ExtensionLeftTopSlotSpec
 * @property {boolean} [enabled]
 * @property {string} [entryClass]
 * @property {string} [wrapClass]
 * @property {string} [testId]
 * @property {string} [hideItemId]
 * @property {string} [hideLabel]
 */

/**
 * @typedef {object} ExtensionRightPaneSpec
 * @property {string} [kind]
 * @property {boolean} [singleton]
 * @property {boolean} [addable]
 * @property {number} [defaultWidth]
 * @property {number} [minWidth]
 * @property {number} [maxWidth]
 * @property {(ctx: { tab: any, active: boolean, paneActive: boolean, payload: any, env: any }) => any} render
 */

/**
 * @typedef {object} ExtensionOverlaySpec
 * @property {string} [id]
 * @property {'viewport' | 'stage'} [placement]
 * @property {(ctx: { open: boolean, onClose: () => void, payload: any, env: any }) => any} render
 */

/**
 * @typedef {object} WorkspaceExtensionDescriptor
 * @property {string} id
 * @property {string} label
 * @property {string} icon
 * @property {number} order
 * @property {boolean} requireContentWhenLocal
 * @property {ExtensionHiddenStorageSpec} hiddenStorage
 * @property {ExtensionLeftTopSlotSpec | null} leftTopSlot
 * @property {ExtensionRightPaneSpec | null} rightPane
 * @property {ExtensionOverlaySpec | null} overlay
 * @property {((env: any) => boolean) | null} deriveHasContent
 * @property {import('react').ComponentType<{ env: any, onUpdate: (patch: { hasContent?: boolean, payload?: any }) => void }> | null} Runtime
 */

/**
 * 校验并冻结声明式工作区扩展描述符
 * @param {{
 *   id: string,
 *   label: string,
 *   icon: string,
 *   order?: number,
 *   requireContentWhenLocal?: boolean,
 *   hiddenStorage?: Partial<ExtensionHiddenStorageSpec>,
 *   leftTopSlot?: ExtensionLeftTopSlotSpec | false | null,
 *   rightPane?: ExtensionRightPaneSpec | null,
 *   overlay?: ExtensionOverlaySpec | null,
 *   deriveHasContent?: ((env: any) => boolean) | null,
 *   Runtime?: import('react').ComponentType<any> | null,
 * }} spec
 * @returns {WorkspaceExtensionDescriptor}
 */
export function defineWorkspaceExtension(spec) {
  const id = typeof spec?.id === 'string' ? spec.id.trim() : '';
  const label = typeof spec?.label === 'string' ? spec.label.trim() : '';
  const icon = typeof spec?.icon === 'string' ? spec.icon.trim() : '';
  if (!id || !label || !icon) {
    throw new Error(`工作区扩展描述符缺少必填字段 id/label/icon：${id || 'unknown'}`);
  }
  const hiddenStorage = Object.freeze({
    keyPrefix: spec.hiddenStorage?.keyPrefix || `miyoo:extension-hidden:${id}:`,
    serializedValue: spec.hiddenStorage?.serializedValue || '1',
  });
  const leftTopSlot = spec.leftTopSlot === false || spec.leftTopSlot === null
    ? null
    : Object.freeze({
        enabled: spec.leftTopSlot?.enabled !== false,
        entryClass: spec.leftTopSlot?.entryClass || `ext-${id}-entry`,
        wrapClass: spec.leftTopSlot?.wrapClass || `ext-${id}-entry-wrap`,
        testId: spec.leftTopSlot?.testId || `left-nav-${id}-btn`,
        hideItemId: spec.leftTopSlot?.hideItemId || `hide-${id}`,
        hideLabel: spec.leftTopSlot?.hideLabel || `隐藏${label}`,
      });
  const rightPane = spec.rightPane
    ? Object.freeze({
        kind: spec.rightPane.kind || id,
        singleton: spec.rightPane.singleton !== false,
        addable: Boolean(spec.rightPane.addable),
        defaultWidth: spec.rightPane.defaultWidth ?? 680,
        minWidth: spec.rightPane.minWidth ?? 420,
        maxWidth: spec.rightPane.maxWidth ?? 1120,
        render: spec.rightPane.render,
      })
    : null;
  const overlay = spec.overlay
    ? Object.freeze({
        id: spec.overlay.id || id,
        placement: spec.overlay.placement === 'stage' ? 'stage' : 'viewport',
        render: spec.overlay.render,
      })
    : null;
  return Object.freeze({
    id,
    label,
    icon,
    order: Number.isFinite(spec.order) ? Number(spec.order) : 10,
    requireContentWhenLocal: Boolean(spec.requireContentWhenLocal),
    hiddenStorage,
    leftTopSlot,
    rightPane,
    overlay,
    deriveHasContent: typeof spec.deriveHasContent === 'function' ? spec.deriveHasContent : null,
    Runtime: spec.Runtime ?? null,
  });
}

/**
 * @param {Pick<WorkspaceExtensionDescriptor, 'hiddenStorage'>} descriptor
 * @param {string | null | undefined} [scope]
 */
export function extensionHiddenStorageKey(descriptor, scope = 'default') {
  const normalizedScope = typeof scope === 'string' && scope.trim() ? scope.trim() : 'default';
  return `${descriptor.hiddenStorage.keyPrefix}${normalizedScope}`;
}

/**
 * @param {Storage | null | undefined} storage
 * @param {Pick<WorkspaceExtensionDescriptor, 'hiddenStorage'>} descriptor
 * @param {string | null | undefined} [scope]
 */
export function readExtensionHidden(storage, descriptor, scope = 'default') {
  try {
    const raw = storage?.getItem?.(extensionHiddenStorageKey(descriptor, scope));
    return raw === 'true' || raw === '1' || raw === descriptor.hiddenStorage.serializedValue;
  } catch {
    return false;
  }
}

/**
 * @param {Storage | null | undefined} storage
 * @param {Pick<WorkspaceExtensionDescriptor, 'hiddenStorage'>} descriptor
 * @param {string | null | undefined} scope
 * @param {boolean} hidden
 */
export function writeExtensionHidden(storage, descriptor, scope, hidden) {
  try {
    const key = extensionHiddenStorageKey(descriptor, scope);
    if (hidden) storage?.setItem?.(key, descriptor.hiddenStorage.serializedValue || '1');
    else storage?.removeItem?.(key);
  } catch { /* 受限存储环境静默降级 */ }
}

/**
 * 判断扩展左栏入口是否显示
 * @param {WorkspaceExtensionDescriptor} descriptor
 * @param {{ isPublicReview?: boolean, hidden?: boolean, hasContent?: boolean }} [state]
 */
export function shouldShowExtensionLeftEntry(
  descriptor,
  { isPublicReview = false, hidden = false, hasContent = false } = {},
) {
  if (!descriptor?.leftTopSlot || descriptor.leftTopSlot.enabled === false) return false;
  if (isPublicReview) return Boolean(hasContent);
  if (descriptor.requireContentWhenLocal && !hasContent) return false;
  return !hidden;
}

/**
 * 判断扩展是否应出现在左栏「+ 新建」与右栏 `+` 恢复菜单中
 * @param {WorkspaceExtensionDescriptor} descriptor
 * @param {{ isPublicReview?: boolean, hidden?: boolean, hasContent?: boolean }} [state]
 */
export function shouldShowExtensionRestoreItem(
  descriptor,
  { isPublicReview = false, hidden = false, hasContent = false } = {},
) {
  if (isPublicReview || !hidden) return false;
  if (descriptor.requireContentWhenLocal && !hasContent) return false;
  return true;
}

/**
 * 构建隐藏后的「+ 新建」恢复菜单项
 * @param {WorkspaceExtensionDescriptor} descriptor
 * @param {{ onRestore?: (() => void) | null }} [options]
 */
export function buildExtensionRestoreMenuItem(descriptor, { onRestore = null } = {}) {
  return {
    id: descriptor.id,
    kind: descriptor.id,
    ...(descriptor.rightPane ? { paneKind: descriptor.rightPane.kind } : null),
    section: 'pane',
    label: descriptor.label,
    icon: descriptor.icon,
    order: descriptor.order,
    ...(typeof onRestore === 'function' ? { onSelect: onRestore } : null),
  };
}

/**
 * 触发扩展主打开动作（右栏标签优先，否则打开全屏遮罩）
 * @param {WorkspaceExtensionDescriptor} descriptor
 * @param {any} commandBus
 */
export function dispatchExtensionOpen(descriptor, commandBus) {
  if (!commandBus?.dispatch) return false;
  if (descriptor.rightPane) {
    return commandBus.dispatch(WORKSPACE_COMMANDS.OPEN_RIGHT_TAB, { kind: descriptor.rightPane.kind });
  }
  if (descriptor.overlay) {
    return commandBus.dispatch(WORKSPACE_COMMANDS.OPEN_OVERLAY, descriptor.overlay.id);
  }
  return false;
}

/**
 * 隐藏扩展时联动关闭已打开的同类右栏标签与全屏遮罩
 * @param {WorkspaceExtensionDescriptor} descriptor
 * @param {any} commandBus
 */
export function dispatchExtensionHideCleanup(descriptor, commandBus) {
  if (!commandBus?.dispatch) return;
  if (descriptor.rightPane) {
    commandBus.dispatch(WORKSPACE_COMMANDS.CLOSE_RIGHT_TABS_BY_KIND, descriptor.rightPane.kind);
  }
  if (descriptor.overlay) {
    commandBus.dispatch(WORKSPACE_COMMANDS.CLOSE_OVERLAY, descriptor.overlay.id);
  }
}

/**
 * 创建声明式工作区扩展自注册表
 * @param {WorkspaceExtensionDescriptor[]} [initial]
 */
export function createExtensionRegistry(initial = []) {
  /** @type {Map<string, WorkspaceExtensionDescriptor>} */
  const map = new Map();
  const registry = {
    /** @param {WorkspaceExtensionDescriptor | Parameters<typeof defineWorkspaceExtension>[0]} item */
    register(item) {
      const normalized = Object.isFrozen(item) && item?.hiddenStorage
        ? /** @type {WorkspaceExtensionDescriptor} */ (item)
        : defineWorkspaceExtension(/** @type {any} */ (item));
      if (map.has(normalized.id)) {
        throw new Error(`工作区扩展重复注册：${normalized.id}`);
      }
      map.set(normalized.id, normalized);
      return normalized;
    },
    /** @param {string} id */
    unregister(id) {
      return map.delete(id);
    },
    /** @param {string} id */
    get(id) {
      return map.get(id) ?? null;
    },
    list() {
      return [...map.values()].sort((a, b) => (a.order - b.order) || a.id.localeCompare(b.id));
    },
  };
  for (const item of initial) registry.register(item);
  return registry;
}
