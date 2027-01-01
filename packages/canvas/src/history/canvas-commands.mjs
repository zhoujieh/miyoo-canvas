// @ts-check
import { boardLocalPosition, sameBoardPosition } from '../canvas/canvas-guides.mjs';
import { executePropertyRestore, planPropertyRestore, restoredSceneIds } from '../canvas/property-history.mjs';
import { mergeSectionAutoExpand } from '../canvas/section-history.mjs';
import { collectImageAssetSrcs } from '../canvas/free-elements-model.mjs';
import { restoreFrameHtml } from '../frame/frame-api-client.mjs';
import { sameJson as same } from '../lib/shared-utils.mjs';
import { checkLayoutNodes, coordinateOf, formatConflictMessage, rectOf, stripFrozenLayoutNodes } from './footprint.mjs';

/** @param {any} a @param {any} b */
const sameRect = (a, b) => (Boolean(a) === Boolean(b)) && (!a || (
  a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h
));

/** @param {any} target @param {any} previous */
function toNodePatch(target, previous) {
  if (!target) return null;
  if (!previous) return target;
  const clearW = Number.isFinite(previous.w) && !Number.isFinite(target.w);
  const clearH = Number.isFinite(previous.h) && !Number.isFinite(target.h);
  if (clearW || clearH) {
    return { ...target, ...(clearW ? { w: null } : {}), ...(clearH ? { h: null } : {}) };
  }
  return target;
}

/** @param {any} entry */
function labelForPropertyEntry(entry) {
  if (!entry) return '画布修改';
  switch (entry.kind) {
    case 'addElement': return '新建自由元素';
    case 'updateElement': return '编辑自由元素';
    case 'deleteElements': return '删除自由元素';
    case 'deleteMixed': return '删除选中内容';
    case 'deleteTopLevel': return '删除选中内容';
    case 'deleteScenes': return '删除画板';
    case 'addScene': return '新建画板';
    case 'addLink': return '新建连线';
    case 'deleteLinks': return '删除连线';
    case 'batchUpdate': return '批量修改画板属性';
    case 'addGroup': return '新建分组';
    case 'updateGroup': return '修改分组';
    case 'deleteGroup': return '删除分组';
    case 'dissolveGroup': return '解散分组';
    case 'reparentScenes': return '调整画板分组';
    case 'reorderGroups': return '调整场景排序';
    case 'renameCategory': return '重命名分类';
    case 'deleteCategory': return '删除分类';
    case 'moveSceneToCategory': return '移动场景分类';
    default:
      if (entry.defaults) return '修改默认设备属性';
      if (entry.target?.link) return '修改连线属性';
      return '修改画板属性';
  }
}

/** @param {unknown} raw @param {Set<string>} out */
function collectSceneSourceRef(raw, out) {
  if (typeof raw !== 'string') return;
  const cleaned = raw.trim().replace(/^\.\//, '');
  if (!cleaned) return;
  if (/^frames\/[a-zA-Z0-9._-]+\.html$/.test(cleaned)) out.add(cleaned);
  else if (/^assets\/figma\/[a-zA-Z0-9._-]+$/.test(cleaned)) out.add(cleaned);
  else if (/^assets\/[a-zA-Z0-9._-]+$/.test(cleaned)) out.add(cleaned);
}

/** @param {unknown[]} scenes @param {Set<string>} [out] */
export function collectSceneAssetRefs(scenes, out = new Set()) {
  for (const rawItem of scenes ?? []) {
    const wrapped = /** @type {{ item?: unknown, source?: unknown } | null} */ (rawItem && typeof rawItem === 'object' ? rawItem : null);
    const scene = /** @type {{ source?: Record<string, unknown> } | null} */ (wrapped?.item && typeof wrapped.item === 'object' ? wrapped.item : wrapped);
    const source = scene?.source;
    if (!source || typeof source !== 'object') continue;
    if (typeof source.frameId === 'string' && /^[a-z0-9][a-z0-9_-]{1,63}$/i.test(source.frameId)) {
      out.add(`frames/${source.frameId}.html`);
    }
    collectSceneSourceRef(source.path, out);
    collectSceneSourceRef(source.htmlPath, out);
    collectSceneSourceRef(source.src, out);
    collectSceneSourceRef(source.snapshotSrc, out);
    collectSceneSourceRef(source.url, out);
  }
  return out;
}

/** @param {any} entry */
function extractEntryAssetSrcs(entry) {
  if (!entry) return [];
  const elements = [];
  if (entry.element) elements.push(entry.element);
  if (Array.isArray(entry.elements)) {
    for (const item of entry.elements) elements.push(item?.item ?? item);
  }
  if (Array.isArray(entry.groupElements)) {
    for (const item of entry.groupElements) elements.push(item?.item ?? item);
  }
  const refs = new Set(collectImageAssetSrcs(elements));
  const scenes = [];
  if (entry.scene) scenes.push(entry.scene);
  if (Array.isArray(entry.scenes)) scenes.push(...entry.scenes);
  if (Array.isArray(entry.groupScenes)) scenes.push(...entry.groupScenes);
  if (Array.isArray(entry.before?.scenes)) scenes.push(...entry.before.scenes);
  if (Array.isArray(entry.after?.scenes)) scenes.push(...entry.after.scenes);
  collectSceneAssetRefs(scenes, refs);
  return [...refs];
}

/**
 * 为多选排列（对齐/分布/等距）构造画板位移 + Section 自动外扩的联合节点变更列表，确保单步原子入栈。
 * @param {{ data: any, model: any, movingBoards: any[], previousById: any, positionsById: any }} params
 */
export function planArrangedNodesWithSectionExpand({
  data,
  model,
  movingBoards,
  previousById,
  positionsById,
}) {
  if (!Array.isArray(movingBoards) || !movingBoards.length) return [];
  /** @type {Record<string, any>} */
  const beforeNodes = {};
  /** @type {Record<string, any>} */
  const afterNodes = {};
  const items = [];
  for (const board of movingBoards) {
    const current = model?.boards?.get(board.id);
    if (!current || current.parent !== board.parent || !sameBoardPosition(current, board) ||
        current.w !== board.w || current.h !== board.h) {
      return null;
    }
    const targetPos = positionsById instanceof Map ? positionsById.get(board.id) : positionsById?.[board.id];
    if (!targetPos) continue;
    const before = previousById instanceof Map ? previousById.get(board.id) : (previousById?.[board.id] ?? null);
    const after = boardLocalPosition(model, board, targetPos);
    if (sameBoardPosition(before, after) || sameBoardPosition(board, targetPos)) continue;
    beforeNodes[board.id] = before;
    afterNodes[board.id] = after;
    items.push({ id: board.id, parent: board.parent, before, after });
  }
  if (!items.length) return [];

  const expanded = mergeSectionAutoExpand({
    beforeLayout: data?.layout,
    afterCanvas: data?.canvas,
    afterNodes,
    beforeNodes,
    devices: data?.devices,
  });
  const seen = new Set(items.map(item => item.id));
  for (const [id, after] of Object.entries(expanded.after ?? {})) {
    if (seen.has(id)) continue;
    const before = /** @type {Record<string, any>} */ (expanded.before ?? {})[id] ?? null;
    if (!sameRect(before, after)) {
      items.push({ id, before, after });
    }
  }
  return items;
}

/**
 * 将画板/自由元素/混合节点移动封装为统一历史引擎命令。
 * @param {{ entry: any, sceneScopeId?: string | null, patchDocument: any, getModel?: () => any }} params
 */
export function createBoardMoveCommand({ entry, sceneScopeId = null, patchDocument, getModel }) {
  const label = entry.freeElement
    ? '移动自由元素'
    : (entry.kind === 'nodes' || entry.kind === 'batch' ? '批量移动画布对象' : '移动画板');

  /** @type {any[]} */
  const items = entry.kind === 'batch' || entry.kind === 'nodes'
    ? entry.items
    : [entry];
  const focusBoardIds = items.filter(item => !item.freeElement).map(item => item.id).filter(Boolean);

  /** @param {any} snapshot @param {{ redo: boolean }} ctx */
  function validate(snapshot, { redo }) {
    const data = snapshot?.data;
    const nodes = data?.layout?.nodes ?? {};
    const model = getModel?.();

    if (entry.freeElement) {
      const exists = Boolean((data?.canvas?.elements ?? []).some((/** @type {any} */ el) => el?.id === entry.id));
      const expected = redo ? entry.before : entry.after;
      if (!exists || !sameRect(rectOf(nodes[entry.id]), expected)) {
        return { ok: false, conflict: true, label, message: formatConflictMessage(label, '位置或尺寸已变化') };
      }
      return { ok: true };
    }

    if (entry.kind === 'nodes') {
      const sceneIds = new Set((data?.canvas?.scenes ?? []).map((/** @type {any} */ s) => s?.id));
      const groupIds = new Set((data?.canvas?.groups ?? []).map((/** @type {any} */ g) => g?.id));
      const pageIds = new Set((data?.canvas?.pages ?? []).map((/** @type {any} */ p) => p?.id));
      const elementIds = new Set((data?.canvas?.elements ?? []).map((/** @type {any} */ e) => e?.id));
      for (const item of entry.items) {
        const exists = sceneIds.has(item.id) || groupIds.has(item.id) || pageIds.has(item.id) || elementIds.has(item.id);
        const expected = redo ? item.before : item.after;
        if (!exists || !sameRect(rectOf(nodes[item.id]), expected)) {
          return { ok: false, conflict: true, label, message: formatConflictMessage(label, '对象布局已变化') };
        }
      }
      return { ok: true };
    }

    const scenesById = new Map((data?.canvas?.scenes ?? []).map((/** @type {any} */ s) => [s?.id, s]));
    for (const item of items) {
      const scene = scenesById.get(item.id);
      const boardParent = model?.boards?.get(item.id)?.parent ?? (scene?.parent ?? null);
      const node = nodes[item.id];
      const expected = redo ? item.before : item.after;
      const target = redo ? item.after : item.before;
      if (!scene || boardParent !== item.parent || !sameBoardPosition(coordinateOf(node), expected) ||
          (!target && node && Object.keys(node).length !== 2)) {
        return { ok: false, conflict: true, label, message: formatConflictMessage(label, '画板位置或归属已变化') };
      }
    }
    return { ok: true };
  }

  /** @param {{ snapshot: any, redo: boolean }} ctx */
  async function apply({ snapshot, redo }) {
    const nodes = Object.fromEntries(items.map(item => [
      item.id,
      redo ? toNodePatch(item.after, item.before) : toNodePatch(item.before, item.after),
    ]));
    const baseline = Object.fromEntries(items.map(item => [
      item.id,
      redo ? item.before : item.after,
    ]));
    const etag = snapshot?.etags?.layout ?? snapshot?.data?.etags?.layout;
    const res = await patchDocument('layout', { nodes }, etag, { optimistic: true, baseline });
    if (!res?.ok) {
      return {
        ok: false,
        reason: res?.status === 409 ? 'write' : 'write',
        result: res,
        message: '画板移动还原失败，请重试。',
      };
    }
    return { ok: true, result: res };
  }

  return {
    domain: 'boardMove',
    kind: entry.kind ?? 'move',
    label,
    sceneScopeId,
    focusTarget: focusBoardIds.length ? { boardIds: focusBoardIds } : null,
    entry,
    validate,
    undo: (/** @type {any} */ ctx) => apply({ ...ctx, redo: false }),
    redo: (/** @type {any} */ ctx) => apply({ ...ctx, redo: true }),
  };
}

/**
 * 将属性/分组/自由元素/连线等 property-history 条目封装为统一历史引擎命令。
 * @param {{
 *   entry: any,
 *   sceneScopeId?: string | null,
 *   patchDocument: any,
 *   coalesceKey?: string | null,
 *   onRestore?: ((ids: any, entry: any, redo: boolean) => void) | null,
 * }} params
 * @returns {any}
 */
export function createPropertyHistoryCommand({
  entry,
  sceneScopeId = null,
  patchDocument,
  coalesceKey = null,
  onRestore = null,
}) {
  const label = labelForPropertyEntry(entry);
  const assetSrcs = extractEntryAssetSrcs(entry);

  /** @param {any} prev @param {any} next */
  function merge(prev, next) {
    if (!prev?.entry || !next?.entry) return null;
    if (prev.entry.target && next.entry.target && same(prev.entry.target, next.entry.target) && !prev.entry.layout && !next.entry.layout) {
      const mergedBefore = { ...next.entry.before, ...prev.entry.before };
      const mergedAfter = { ...prev.entry.after, ...next.entry.after };
      const mergedEntry = { ...next.entry, before: mergedBefore, after: mergedAfter };
      return createPropertyHistoryCommand({
        entry: mergedEntry,
        sceneScopeId: next.sceneScopeId ?? prev.sceneScopeId,
        patchDocument,
        coalesceKey,
        onRestore,
      });
    }
    return null;
  }

  return {
    domain: 'property',
    kind: entry?.kind ?? 'property',
    label,
    sceneScopeId,
    assetSrcs,
    coalesceKey,
    entry,
    merge,
    /** @param {any} snapshot @param {{ redo: boolean }} ctx */
    validate(snapshot, { redo }) {
      const data = snapshot?.data;
      if (!data) return { ok: false, conflict: true, label, message: formatConflictMessage(label, '画布数据不可用') };
      const plan = planPropertyRestore(entry, data, redo);
      if (!plan.ok) {
        return {
          ok: false,
          conflict: true,
          label,
          message: formatConflictMessage(label),
        };
      }
      return { ok: true };
    },
    /** @param {{ snapshot: any, getSnapshot?: () => any }} ctx */
    async undo({ snapshot, getSnapshot }) {
      const data = snapshot?.data;
      const res = await executePropertyRestore({
        entry,
        data,
        patchDocument,
        redo: false,
        getLayoutEtag: /** @type {any} */ (() => getSnapshot?.()?.etags?.layout ?? data?.etags?.layout ?? null),
      });
      if (!res.ok) {
        return {
          ok: false,
          conflict: res.reason === 'stale' || res.reason === 'missing',
          reason: res.reason,
          result: res.result,
          message: res.reason === 'stale' ? formatConflictMessage(label) : (res.result?.diagnostics?.[0]?.message ?? ''),
        };
      }
      onRestore?.(restoredSceneIds(entry, false), entry, false);
      return { ok: true, result: res };
    },
    /** @param {{ snapshot: any, getSnapshot?: () => any }} ctx */
    async redo({ snapshot, getSnapshot }) {
      const data = snapshot?.data;
      const res = await executePropertyRestore({
        entry,
        data,
        patchDocument,
        redo: true,
        getLayoutEtag: /** @type {any} */ (() => getSnapshot?.()?.etags?.layout ?? data?.etags?.layout ?? null),
      });
      if (!res.ok) {
        return {
          ok: false,
          conflict: res.reason === 'stale' || res.reason === 'missing',
          reason: res.reason,
          result: res.result,
          message: res.reason === 'stale' ? formatConflictMessage(label) : (res.result?.diagnostics?.[0]?.message ?? ''),
        };
      }
      onRestore?.(restoredSceneIds(entry, true), entry, true);
      return { ok: true, result: res };
    },
  };
}

/**
 * 从 Agent `undoDelta` 中收集关联的贴图与本地 Frame 资产路径，防止历史栈存活期间被 `/api/assets/cleanup` 误删。
 * @param {{
 *   collections?: Record<string, Array<{ before?: { item?: Record<string, unknown> } | null, after?: { item?: Record<string, unknown> } | null }>>,
 *   frames?: Array<{ frameId?: string, path?: string }>,
 * } | null | undefined} undoDelta
 * @returns {string[]}
 */
function extractAgentDeltaAssetSrcs(undoDelta) {
  if (!undoDelta || typeof undoDelta !== 'object') return [];
  /** @type {Record<string, unknown>[]} */
  const elements = [];
  /** @type {Record<string, unknown>[]} */
  const scenes = [];
  const collections = undoDelta.collections && typeof undoDelta.collections === 'object' ? undoDelta.collections : null;
  if (collections) {
    for (const entry of collections.elements ?? []) {
      if (entry?.before?.item) elements.push(entry.before.item);
      if (entry?.after?.item) elements.push(entry.after.item);
    }
    for (const entry of collections.scenes ?? []) {
      if (entry?.before?.item) scenes.push(entry.before.item);
      if (entry?.after?.item) scenes.push(entry.after.item);
    }
  }
  const refs = new Set(collectImageAssetSrcs(/** @type {Parameters<typeof collectImageAssetSrcs>[0]} */ (elements)));
  collectSceneAssetRefs(scenes, refs);
  for (const frame of undoDelta.frames ?? []) {
    if (typeof frame?.frameId === 'string' && /^[a-z0-9][a-z0-9_-]{1,63}$/i.test(frame.frameId)) {
      refs.add(`frames/${frame.frameId}.html`);
    }
    collectSceneSourceRef(frame?.path, refs);
  }
  return [...refs];
}

/**
 * 按顺序恢复或还原 Agent 差量中的本地 Frame HTML 文件。
 * @param {Array<{ frameId: string, beforeHtml?: string | null, afterHtml?: string | null }>} frameDeltas
 * @param {(frameId: string, html: string | null) => Promise<unknown>} restoreFrame
 * @param {boolean} redo
 */
async function applyAgentFrameDeltas(frameDeltas, restoreFrame, redo) {
  let lastRes = null;
  for (const fd of frameDeltas) {
    const targetHtml = redo ? (fd.afterHtml ?? null) : (fd.beforeHtml ?? null);
    try {
      lastRes = await restoreFrame(fd.frameId, targetHtml);
    } catch (error) {
      const err = /** @type {{ status?: number, message?: string }} */ (error);
      return {
        ok: false,
        conflict: err?.status === 409,
        message: err?.message || '还原 AI Frame 内容失败，请重试',
      };
    }
  }
  return { ok: true, result: lastRes };
}

/**
 * 将服务端 `op_log` 中 Agent 画布/布局/Frame HTML 变更记录封装为 `actorKind: 'agent'` 的可逆历史命令：
 * - 足迹校验仅比对 Agent 实际触碰的实体与非被动固化布局节点，不阻塞也不覆盖人类对无关画板的操作；
 * - 撤销/重做通过 `PATCH /api/canvas { op: 'applyEntityDelta' }`、`PATCH /api/layout` 与 `PATCH /api/frames/:frameId { op: 'restore_html' }` 精确落盘；
 * - 收集关联贴图与 Frame 资源路径至 `assetSrcs`，避免历史栈存续期间被资产清理误删。
 * @param {{
 *   op: Record<string, unknown>,
 *   patchDocument: Record<string, unknown> & ((name: string, body: Record<string, unknown>, etag?: string | null) => Promise<Record<string, unknown>>),
 *   restoreFrame?: (frameId: string, html: string | null) => Promise<unknown>,
 * }} params
 * @returns {Record<string, unknown> | null}
 */
export function createAgentOpCommand({ op, patchDocument, restoreFrame = restoreFrameHtml }) {
  const command = /** @type {Record<string, unknown> | undefined} */ (op?.command);
  const undoDelta = /** @type {{ truncated?: boolean, collections?: Record<string, Array<{ id: string, before?: { index?: number, item?: Record<string, unknown> } | null, after?: { index?: number, item?: Record<string, unknown> } | null }>>, layout?: { before?: Record<string, unknown>, after?: Record<string, unknown>, frozenLayoutIds?: string[] }, frames?: Array<{ frameId: string, path?: string, beforeHtml: string | null, afterHtml: string | null }> } | undefined} */ (command?.undoDelta);
  if (!undoDelta || typeof undoDelta !== 'object' || undoDelta.truncated) return null;
  const collections = undoDelta.collections && typeof undoDelta.collections === 'object' ? undoDelta.collections : null;
  const layoutDelta = undoDelta.layout && typeof undoDelta.layout === 'object' ? undoDelta.layout : null;
  const frameDeltas = Array.isArray(undoDelta.frames) && undoDelta.frames.length > 0
    ? undoDelta.frames.filter(item => item && typeof item.frameId === 'string' && item.frameId)
    : null;
  if (!collections && !layoutDelta && (!frameDeltas || frameDeltas.length === 0)) return null;

  const label = String(op?.label || command?.label || 'AI 画布修改');
  const footprint = /** @type {{ boardIds?: string[] } | undefined} */ (op?.footprint);
  const boardIds = Array.isArray(footprint?.boardIds) ? footprint.boardIds : [];
  const assetSrcs = extractAgentDeltaAssetSrcs(undoDelta);

  /** @param {{ data?: { canvas?: Record<string, unknown>, layout?: { nodes?: Record<string, unknown> }, etags?: Record<string, string | null> }, etags?: Record<string, string | null> }} snapshot @param {{ redo: boolean }} ctx */
  function validate(snapshot, { redo }) {
    const data = snapshot?.data;
    if (!data?.canvas) {
      return { ok: false, conflict: true, label, message: formatConflictMessage(label, '画布数据不可用') };
    }
    if (collections) {
      for (const [col, entries] of Object.entries(collections)) {
        if (!Array.isArray(entries) || !entries.length) continue;
        const currentList = /** @type {Array<{ id?: string }>} */ (Array.isArray(data.canvas[col]) ? data.canvas[col] : []);
        for (const entry of entries) {
          const expected = redo ? (entry?.before?.item ?? null) : (entry?.after?.item ?? null);
          const actual = currentList.find(item => item?.id === entry?.id) ?? null;
          if (!same(actual, expected)) {
            return { ok: false, conflict: true, label, message: formatConflictMessage(label) };
          }
        }
      }
    }
    if (layoutDelta) {
      const expectedNodes = redo ? layoutDelta.before : layoutDelta.after;
      const check = checkLayoutNodes(data.layout?.nodes, expectedNodes, {
        frozenLayoutIds: layoutDelta.frozenLayoutIds,
        label,
      });
      if (!check.ok) return check;
    }
    return { ok: true };
  }

  /** @param {{ snapshot?: { data?: { etags?: Record<string, string | null> }, etags?: Record<string, string | null> }, getSnapshot?: () => { etags?: Record<string, string | null> }, redo: boolean }} ctx */
  async function apply({ snapshot, getSnapshot, redo }) {
    /** @type {Record<string, Array<{ id: string, index: number | null, item: Record<string, unknown> | null }>>} */
    const canvasPatchCollections = {};
    if (collections) {
      for (const [col, entries] of Object.entries(collections)) {
        if (!Array.isArray(entries) || !entries.length) continue;
        canvasPatchCollections[col] = entries.map(entry => {
          const side = redo ? entry.after : entry.before;
          return {
            id: entry.id,
            index: Number.isInteger(side?.index) ? /** @type {number} */ (side?.index) : null,
            item: side?.item ? structuredClone(side.item) : null,
          };
        });
      }
    }
    const hasCanvasPatch = Object.keys(canvasPatchCollections).length > 0;

    /** @type {Record<string, unknown> | null} */
    let layoutPatchNodes = null;
    if (layoutDelta) {
      const rawTarget = redo ? layoutDelta.after : layoutDelta.before;
      const rawPrev = redo ? layoutDelta.before : layoutDelta.after;
      const stripped = stripFrozenLayoutNodes(rawTarget, layoutDelta.frozenLayoutIds);
      if (stripped && Object.keys(stripped).length > 0) {
        layoutPatchNodes = Object.fromEntries(
          Object.entries(stripped).map(([id, target]) => [id, toNodePatch(target, rawPrev?.[id] ?? null)]),
        );
      }
    }

    const execute = async () => {
      let lastRes = null;
      if (hasCanvasPatch) {
        const canvasEtag = getSnapshot?.()?.etags?.canvas ?? snapshot?.etags?.canvas ?? snapshot?.data?.etags?.canvas ?? null;
        const canvasRes = await patchDocument('canvas', { op: 'applyEntityDelta', collections: canvasPatchCollections }, canvasEtag);
        if (!canvasRes?.ok) {
          const diags = /** @type {Array<{ message?: string }> | undefined} */ (canvasRes?.diagnostics);
          return {
            ok: false,
            conflict: canvasRes?.status === 409,
            result: canvasRes,
            message: diags?.[0]?.message || '撤销 AI 改动失败，请重试',
          };
        }
        lastRes = canvasRes;
      }
      if (layoutPatchNodes && Object.keys(layoutPatchNodes).length > 0) {
        let layoutEtag = getSnapshot?.()?.etags?.layout ?? snapshot?.etags?.layout ?? snapshot?.data?.etags?.layout ?? null;
        let layoutRes = await patchDocument('layout', { nodes: layoutPatchNodes }, layoutEtag);
        const fetchLatestEtag = /** @type {((doc: string) => Promise<string | null>) | undefined} */ (patchDocument.fetchLatestEtag);
        if (!layoutRes?.ok && layoutRes?.status === 409 && typeof fetchLatestEtag === 'function') {
          layoutEtag = await fetchLatestEtag('layout');
          layoutRes = await patchDocument('layout', { nodes: layoutPatchNodes }, layoutEtag);
        }
        if (!layoutRes?.ok) {
          const diags = /** @type {Array<{ message?: string }> | undefined} */ (layoutRes?.diagnostics);
          return {
            ok: false,
            conflict: layoutRes?.status === 409,
            result: layoutRes,
            message: diags?.[0]?.message || '还原 AI 布局改动失败，请重试',
          };
        }
        lastRes = layoutRes;
      }
      if (frameDeltas && frameDeltas.length > 0) {
        const frameRes = await applyAgentFrameDeltas(frameDeltas, restoreFrame, redo);
        if (!frameRes.ok) return frameRes;
        lastRes = frameRes.result;
      }
      return { ok: true, result: lastRes };
    };

    const withDeferred = /** @type {((fn: () => Promise<Record<string, unknown>>) => Promise<Record<string, unknown>>) | undefined} */ (patchDocument.withDeferredRefresh);
    return typeof withDeferred === 'function' ? withDeferred(execute) : execute();
  }

  return {
    domain: 'agentOp',
    kind: typeof op?.opType === 'string' ? op.opType : 'agent_op',
    actorKind: 'agent',
    opRev: op?.rev ?? null,
    opId: op?.opId ?? null,
    label,
    sceneScopeId: op?.sceneId ?? null,
    focusTarget: boardIds.length ? { boardIds } : null,
    ...(assetSrcs.length ? { assetSrcs } : {}),
    validate,
    undo: (/** @type {{ snapshot?: Record<string, unknown>, getSnapshot?: () => Record<string, unknown> }} */ ctx) => apply({ ...ctx, redo: false }),
    redo: (/** @type {{ snapshot?: Record<string, unknown>, getSnapshot?: () => Record<string, unknown> }} */ ctx) => apply({ ...ctx, redo: true }),
  };
}
