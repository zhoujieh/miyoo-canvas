// @ts-check
import { deepEqualJson } from '@miyoo/schema/canvas-mutations';
import { appendOpLog } from './sqlite-ledger.mjs';

export const MAX_AGENT_UNDO_DELTA_BYTES = 128 * 1024;
const CANVAS_DELTA_COLLECTIONS = Object.freeze(['groups', 'pages', 'scenes', 'links', 'elements']);

/** @param {unknown} list */
function indexById(list) {
  /** @type {Map<string, { index: number, item: Record<string, unknown> }>} */
  const map = new Map();
  if (!Array.isArray(list)) return map;
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const rec = /** @type {Record<string, unknown>} */ (item);
      if (typeof rec.id === 'string' && rec.id) map.set(rec.id, { index: i, item: rec });
    }
  }
  return map;
}

/** @param {unknown} node */
function normalizeLayoutNode(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return null;
  const rec = /** @type {Record<string, unknown>} */ (node);
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const key of ['x', 'y', 'w', 'h', 'collapsed']) {
    if (rec[key] !== undefined) out[key] = rec[key];
  }
  return Object.keys(out).length ? out : null;
}

/**
 * 归一化并去重合并 Frame HTML 变更差量（同一 frameId 保留首次 beforeHtml 与末次 afterHtml，过滤无变化项）。
 * @param {Array<{ frameId?: unknown, path?: unknown, beforeHtml?: unknown, afterHtml?: unknown }> | null | undefined} frameDiffs
 * @returns {Array<{ frameId: string, path?: string, beforeHtml: string | null, afterHtml: string | null }>}
 */
function normalizeFrameDiffs(frameDiffs) {
  if (!Array.isArray(frameDiffs) || !frameDiffs.length) return [];
  /** @type {Map<string, { frameId: string, path?: string, beforeHtml: string | null, afterHtml: string | null }>} */
  const byId = new Map();
  for (const item of frameDiffs) {
    if (!item || typeof item !== 'object') continue;
    const frameId = typeof item.frameId === 'string' && item.frameId.trim() ? item.frameId.trim() : '';
    if (!frameId) continue;
    const beforeHtml = typeof item.beforeHtml === 'string' ? item.beforeHtml : null;
    const afterHtml = typeof item.afterHtml === 'string' ? item.afterHtml : null;
    const relPath = typeof item.path === 'string' && item.path.trim() ? item.path.trim() : undefined;
    const prev = byId.get(frameId);
    byId.set(frameId, {
      frameId,
      ...(relPath ? { path: relPath } : (prev?.path ? { path: prev.path } : {})),
      beforeHtml: prev ? prev.beforeHtml : beforeHtml,
      afterHtml,
    });
  }
  return [...byId.values()].filter(entry => entry.beforeHtml !== entry.afterHtml);
}

/**
 * 计算 Agent 画布/布局/Frame HTML 变更的最小实体级可逆差量（before / after），控制在安全大小上限内。
 * @param {{
 *   priorCanvas?: Record<string, unknown> | null,
 *   nextCanvas?: Record<string, unknown> | null,
 *   priorLayout?: { nodes?: Record<string, unknown> } | null,
 *   nextLayout?: { nodes?: Record<string, unknown> } | null,
 *   frameDiffs?: Array<{ frameId?: unknown, path?: unknown, beforeHtml?: unknown, afterHtml?: unknown }> | null,
 *   frozenLayoutIds?: Iterable<string>,
 *   maxBytes?: number,
 * }} params
 */
export function buildAgentReversibleDelta({
  priorCanvas = null,
  nextCanvas = null,
  priorLayout = null,
  nextLayout = null,
  frameDiffs = null,
  frozenLayoutIds = [],
  maxBytes = MAX_AGENT_UNDO_DELTA_BYTES,
}) {
  /** @type {Record<string, Array<{ id: string, before: { index: number, item: Record<string, unknown> } | null, after: { index: number, item: Record<string, unknown> } | null }>>} */
  const collections = {};
  let hasCollectionDiff = false;

  if (priorCanvas && nextCanvas) {
    for (const col of CANVAS_DELTA_COLLECTIONS) {
      const prevMap = indexById(priorCanvas[col]);
      const nextMap = indexById(nextCanvas[col]);
      /** @type {Array<{ id: string, before: { index: number, item: Record<string, unknown> } | null, after: { index: number, item: Record<string, unknown> } | null }>} */
      const entries = [];
      const seen = new Set([...prevMap.keys(), ...nextMap.keys()]);
      for (const id of seen) {
        const before = prevMap.get(id) ?? null;
        const after = nextMap.get(id) ?? null;
        if (!before && !after) continue;
        if (before && after && deepEqualJson(before.item, after.item)) continue;
        entries.push({
          id,
          before: before ? { index: before.index, item: structuredClone(before.item) } : null,
          after: after ? { index: after.index, item: structuredClone(after.item) } : null,
        });
      }
      if (entries.length) {
        collections[col] = entries;
        hasCollectionDiff = true;
      }
    }
  }

  /** @type {Record<string, Record<string, unknown> | null>} */
  const layoutBefore = {};
  /** @type {Record<string, Record<string, unknown> | null>} */
  const layoutAfter = {};
  let hasLayoutDiff = false;

  if (priorLayout && nextLayout) {
    const prevNodes = priorLayout.nodes && typeof priorLayout.nodes === 'object' ? priorLayout.nodes : {};
    const nextNodes = nextLayout.nodes && typeof nextLayout.nodes === 'object' ? nextLayout.nodes : {};
    const nodeIds = new Set([...Object.keys(prevNodes), ...Object.keys(nextNodes)]);
    for (const id of nodeIds) {
      const before = Object.hasOwn(prevNodes, id) ? normalizeLayoutNode(prevNodes[id]) : null;
      const after = Object.hasOwn(nextNodes, id) ? normalizeLayoutNode(nextNodes[id]) : null;
      if (deepEqualJson(before, after)) continue;
      layoutBefore[id] = before;
      layoutAfter[id] = after;
      hasLayoutDiff = true;
    }
  }

  const normalizedFrames = normalizeFrameDiffs(frameDiffs);
  const hasFrameDiff = normalizedFrames.length > 0;

  if (!hasCollectionDiff && !hasLayoutDiff && !hasFrameDiff) return null;

  const frozenList = [...new Set(Array.from(frozenLayoutIds ?? []).filter(id => typeof id === 'string' && id))];
  const delta = {
    version: 1,
    ...(hasCollectionDiff ? { collections } : {}),
    ...(hasLayoutDiff
      ? {
          layout: {
            before: layoutBefore,
            after: layoutAfter,
            ...(frozenList.length ? { frozenLayoutIds: frozenList } : {}),
          },
        }
      : {}),
    ...(hasFrameDiff ? { frames: normalizedFrames } : {}),
  };

  if (Buffer.byteLength(JSON.stringify(delta), 'utf8') > maxBytes) {
    return { version: 1, truncated: true, reason: 'DELTA_TOO_LARGE' };
  }
  return delta;
}

/** @param {string} opType @param {string | null | undefined} [customLabel] */
export function formatAgentOpLabel(opType, customLabel = null) {
  if (typeof customLabel === 'string' && customLabel.trim()) return customLabel.trim().slice(0, 80);
  switch (opType) {
    case 'upsert_board': return 'AI 更新画板';
    case 'batch_mutate': return 'AI 批量修改画布';
    case 'plan_boards': return 'AI 规划画板';
    case 'arrange_section': return 'AI 整理分组布局';
    case 'upsert_link': return 'AI 更新连线';
    case 'remove': return 'AI 删除画布对象';
    default: return 'AI 画布修改';
  }
}

/**
 * 写入 Agent `op_log`（含实体级逆向恢复载荷 `undoDelta`）并通过 SSE 实时广播给在线前端标签页。
 * @param {{
 *   projectDir?: string | null,
 *   profileDir?: string | null,
 *   rt?: { events?: { emitOpLog?: (payload: Record<string, unknown>) => void } } | null,
 *   actorId?: string | null,
 *   rev?: number | null,
 *   doc?: string,
 *   opType: string,
 *   label?: string | null,
 *   sceneId?: string | null,
 *   footprint?: Record<string, unknown> | null,
 *   command?: Record<string, unknown>,
 *   priorCanvas?: Record<string, unknown> | null,
 *   nextCanvas?: Record<string, unknown> | null,
 *   priorLayout?: { nodes?: Record<string, unknown> } | null,
 *   nextLayout?: { nodes?: Record<string, unknown> } | null,
 *   frameDiffs?: Array<{ frameId?: unknown, path?: unknown, beforeHtml?: unknown, afterHtml?: unknown }> | null,
 *   frozenLayoutIds?: Iterable<string>,
 *   layoutOps?: Array<{ kind?: string, nodes?: Record<string, unknown> }>,
 *   touchedIds?: Iterable<string>,
 * }} params
 */
export function recordAgentFastpathOp(params) {
  const {
    projectDir = null, profileDir = null, rt = null, actorId = 'mcp-agent', rev = null,
    doc = 'canvas', opType, label = null, sceneId = null, footprint = null, command = {},
    priorCanvas = null, nextCanvas = null, priorLayout = null, nextLayout = null,
    frameDiffs = null, frozenLayoutIds = null, layoutOps = null, touchedIds = null,
  } = params;
  const resolvedFrozen = frozenLayoutIds
    ? [...frozenLayoutIds]
    : (() => {
        if (!Array.isArray(layoutOps) || !layoutOps.length) return [];
        const touchedSet = new Set(touchedIds ?? []);
        return layoutOps
          .filter(op => op?.kind === 'pin_nodes')
          .flatMap(op => Object.keys(op.nodes ?? {}))
          .filter(id => !touchedSet.has(id));
      })();
  const undoDelta = buildAgentReversibleDelta({
    priorCanvas, nextCanvas, priorLayout, nextLayout, frameDiffs, frozenLayoutIds: resolvedFrozen,
  });
  const frameIds = normalizeFrameDiffs(frameDiffs).map(f => f.frameId);
  const mergedFootprint = frameIds.length
    ? { ...(footprint ?? {}), frameIds: [...new Set([...(Array.isArray(footprint?.frameIds) ? footprint.frameIds : []), ...frameIds])] }
    : footprint;
  const resolvedLabel = formatAgentOpLabel(opType, label);
  const fullCommand = {
    ...command,
    label: resolvedLabel,
    ...(undoDelta ? { undoDelta } : {}),
  };
  /** @type {Record<string, unknown> | null} */
  let recorded = null;
  if (profileDir) {
    try {
      recorded = appendOpLog({
        projectDir, profileDir, actorKind: 'agent', actorId: actorId ?? 'mcp-agent', rev,
        doc, opType, sceneId, footprint: mergedFootprint, command: fullCommand,
      });
    } catch { /* op_log 异常不阻断主写路径 */ }
  }
  if (undoDelta && !('truncated' in undoDelta && undoDelta.truncated) && rt?.events?.emitOpLog) {
    const effectiveRev = typeof recorded?.rev === 'number' ? recorded.rev : (typeof rev === 'number' ? rev : null);
    if (effectiveRev !== null) {
      rt.events.emitOpLog({
        opId: typeof recorded?.opId === 'number' ? recorded.opId : null,
        rev: effectiveRev,
        actorKind: 'agent',
        actorId: actorId ?? 'mcp-agent',
        doc,
        opType,
        label: resolvedLabel,
        sceneId,
        footprint: mergedFootprint,
        command: fullCommand,
        createdAt: typeof recorded?.createdAt === 'string' ? recorded.createdAt : new Date().toISOString(),
      });
    }
  }
  return recorded;
}

/**
 * 广播 MCP 创建或更新的 Frame HTML 变更至状态引擎。
 * @param {{ events?: { notifyMutation?: (payload: Record<string, unknown>) => unknown } } | null | undefined} rt
 * @param {Array<{ frameId: string, path: string, etag: string, created?: boolean, updated?: boolean }> | null | undefined} frameResults
 */
export function notifyFastpathFrameResults(rt, frameResults) {
  if (!Array.isArray(frameResults) || !frameResults.length) return;
  for (const fr of frameResults) {
    if (!fr || (!fr.created && !fr.updated)) continue;
    rt?.events?.notifyMutation?.({
      doc: 'frame',
      etag: fr.etag,
      patch: {
        op: fr.created ? 'frame_create' : 'frame_patch',
        action: fr.created ? 'created' : 'updated',
        frameId: fr.frameId,
        path: fr.path,
      },
    });
  }
}
