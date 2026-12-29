// @ts-check
import { sameJson as same } from '../canvas/shared-utils.mjs';
import { formatConflictMessage } from './footprint.mjs';

/**
 * 样式草稿可逆命令工厂：
 * - 样式属性修改（支持 coalesceKey 合并连续编辑）；
 * - 样式备注修改（支持 coalesceKey 合并连续输入）；
 * - 修改单单删未发样式；
 * - 清空全部未发样式。
 */

/**
 * @param {{
 *   page: any,
 *   target: any,
 *   before: any,
 *   after: any,
 *   sharedMeta?: any,
 *   sceneScopeId?: string | null,
 *   coalesceKey?: string | null,
 *   applyStep: (params: any) => any,
 *   getCurrentDraft?: (sceneId: any, selector: any, route: any) => any,
 * }} params
 * @returns {any}
 */
export function createStyleEditCommand({
  page,
  target,
  before,
  after,
  sharedMeta = null,
  sceneScopeId = null,
  coalesceKey = null,
  applyStep,
  getCurrentDraft,
}) {
  const label = `样式修改（${target?.label || target?.selector || '元素'}）`;
  const props = [...new Set([
    ...(before?.changes ?? []).map((/** @type {any} */ c) => c.prop),
    ...(after?.changes ?? []).map((/** @type {any} */ c) => c.prop),
  ])];

  return {
    domain: 'style',
    kind: 'styleEdit',
    label,
    sceneScopeId,
    sceneId: page?.sceneId ?? null,
    route: page?.route || '/',
    selector: target?.selector ?? null,
    props,
    coalesceKey,
    before: before ? structuredClone(before) : null,
    after: after ? structuredClone(after) : null,
    /** @param {any} prev @param {any} next */
    merge(prev, next) {
      if (prev.kind !== 'styleEdit' || next.kind !== 'styleEdit') return null;
      return createStyleEditCommand({
        page: next.page ?? page,
        target: next.target ?? target,
        before: prev.before,
        after: next.after,
        sharedMeta: next.sharedMeta ?? sharedMeta,
        sceneScopeId: next.sceneScopeId ?? prev.sceneScopeId,
        coalesceKey,
        applyStep,
        getCurrentDraft,
      });
    },
    /** @param {any} _snapshot @param {{ redo: boolean }} ctx */
    validate(_snapshot, { redo }) {
      const current = getCurrentDraft?.(page.sceneId, target.selector, page.route) ?? null;
      const expected = redo ? before : after;
      const currentChanges = current?.changes ?? [];
      const expectedChanges = expected?.changes ?? [];
      if (!same(currentChanges, expectedChanges)) {
        return { ok: false, conflict: true, label, message: formatConflictMessage(label, '样式草稿已变化或已派发') };
      }
      return { ok: true };
    },
    undo: () => applyStep({ page, target, value: before, currentExpected: after, sharedMeta, redo: false }),
    redo: () => applyStep({ page, target, value: after, currentExpected: before, sharedMeta, redo: true }),
  };
}

/**
 * @param {{
 *   page: any,
 *   target: any,
 *   beforeNote: string | null | undefined,
 *   afterNote: string | null | undefined,
 *   sceneScopeId?: string | null,
 *   coalesceKey?: string | null,
 *   applyNote: (params: any) => any,
 *   getCurrentDraft?: (sceneId: any, selector: any, route: any) => any,
 * }} params
 * @returns {any}
 */
export function createStyleNoteCommand({
  page,
  target,
  beforeNote,
  afterNote,
  sceneScopeId = null,
  coalesceKey = null,
  applyNote,
  getCurrentDraft,
}) {
  const label = `样式备注（${target?.label || target?.selector || '元素'}）`;
  return {
    domain: 'style',
    kind: 'styleNote',
    label,
    sceneScopeId,
    sceneId: page?.sceneId ?? null,
    route: page?.route || '/',
    selector: target?.selector ?? null,
    beforeNote: beforeNote ?? '',
    afterNote: afterNote ?? '',
    coalesceKey,
    /** @param {any} prev @param {any} next */
    merge(prev, next) {
      if (prev.kind !== 'styleNote' || next.kind !== 'styleNote') return null;
      return createStyleNoteCommand({
        page,
        target,
        beforeNote: prev.beforeNote,
        afterNote: next.afterNote,
        sceneScopeId: next.sceneScopeId ?? prev.sceneScopeId,
        coalesceKey,
        applyNote,
        getCurrentDraft,
      });
    },
    /** @param {any} _snapshot @param {{ redo: boolean }} ctx */
    validate(_snapshot, { redo }) {
      const current = getCurrentDraft?.(page.sceneId, target.selector, page.route);
      if (!current) {
        return { ok: false, conflict: true, label, message: formatConflictMessage(label, '对应样式草稿已不存在') };
      }
      const expected = redo ? (beforeNote ?? '') : (afterNote ?? '');
      if ((current.note ?? '') !== expected) {
        return { ok: false, conflict: true, label, message: formatConflictMessage(label, '备注已变化') };
      }
      return { ok: true };
    },
    undo: () => applyNote({ page, target, note: beforeNote ?? '' }),
    redo: () => applyNote({ page, target, note: afterNote ?? '' }),
  };
}

/**
 * @param {{
 *   page: any,
 *   target: any,
 *   removedProp: string | null | undefined,
 *   beforeDraft: any,
 *   afterDraft: any,
 *   sharedMeta?: any,
 *   sceneScopeId?: string | null,
 *   applyStep: (params: any) => any,
 *   getCurrentDraft?: (sceneId: any, selector: any, route: any) => any,
 * }} params
 */
export function createStyleDeleteItemCommand({
  page,
  target,
  removedProp,
  beforeDraft,
  afterDraft,
  sharedMeta = null,
  sceneScopeId = null,
  applyStep,
  getCurrentDraft,
}) {
  const label = `删除未发样式（${removedProp || '属性'}）`;
  return {
    domain: 'style',
    kind: 'styleDeleteItem',
    label,
    sceneScopeId,
    sceneId: page?.sceneId ?? null,
    route: page?.route || '/',
    selector: target?.selector ?? null,
    props: removedProp ? [removedProp] : [],
    /** @param {any} _snapshot @param {{ redo: boolean }} ctx */
    validate(_snapshot, { redo }) {
      const current = getCurrentDraft?.(page.sceneId, target.selector, page.route) ?? null;
      const expected = redo ? beforeDraft : afterDraft;
      if (!same(current?.changes ?? [], expected?.changes ?? [])) {
        return { ok: false, conflict: true, label, message: formatConflictMessage(label, '样式草稿已变化') };
      }
      return { ok: true };
    },
    undo: () => applyStep({ page, target, value: beforeDraft, currentExpected: afterDraft, sharedMeta, redo: false }),
    redo: () => applyStep({ page, target, value: afterDraft, currentExpected: beforeDraft, sharedMeta, redo: true }),
  };
}

/**
 * @param {{
 *   snapshots: any[],
 *   sceneScopeId?: string | null,
 *   restoreSnapshots: (snapshots: any[]) => any,
 *   clearAll: () => any,
 * }} params
 */
export function createStyleClearCommand({
  snapshots,
  sceneScopeId = null,
  restoreSnapshots,
  clearAll,
}) {
  const label = '清空未发样式草稿';
  const sceneIds = [...new Set((snapshots ?? []).map(item => item.page?.sceneId).filter(Boolean))];
  return {
    domain: 'style',
    kind: 'styleClear',
    label,
    sceneScopeId,
    sceneIds,
    snapshots: structuredClone(snapshots ?? []),
    undo: () => restoreSnapshots(snapshots),
    redo: () => clearAll(),
  };
}

/**
 * 派发修改单或刷新验收后，从统一撤销栈中剔除已派发/不再未发的样式草稿命令。
 * @param {any} engine
 * @param {{ sceneId?: string | null, isStillPending?: (sceneId: any, route: string, selector: any, prop: any) => boolean, preserveDeleteHistory?: boolean }} [options]
 */
export function pruneDeliveredStyleCommands(engine, { sceneId = null, isStillPending, preserveDeleteHistory = false } = {}) {
  if (!engine?.pruneWhere || typeof isStillPending !== 'function') return [];
  return engine.pruneWhere((/** @type {any} */ cmd) => {
    if (cmd?.domain !== 'style') return false;
    if (preserveDeleteHistory && cmd.kind === 'styleDeleteItem') return false;
    if (cmd.kind === 'styleClear') {
      if (sceneId && !(cmd.sceneIds ?? []).includes(sceneId)) return false;
      return true;
    }
    if (sceneId && cmd.sceneId !== sceneId) return false;
    const props = cmd.props?.length ? cmd.props : [null];
    return !props.some((/** @type {any} */ prop) => isStillPending(cmd.sceneId, cmd.route || '/', cmd.selector, prop));
  });
}
