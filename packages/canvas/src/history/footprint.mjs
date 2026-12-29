// @ts-check
import { sameJson as same } from '../canvas/shared-utils.mjs';

/**
 * 实体 + 字段级精确足迹校验（Entity-Field Footprint）。
 * 仅比对命令实际触碰的实体与字段，未触碰的兄弟实体或无关字段变化不视为冲突；
 * 对 freezeUnplacedScopeNodes 产生的被动固化节点（frozenLayoutIds），既不回删为 null，也不误判冲突。
 */

/** @param {any} node */
export const coordinateOf = node => (
  node && Number.isFinite(node.x) && Number.isFinite(node.y)
    ? { x: node.x, y: node.y }
    : null
);

/** @param {any} node */
export const rectOf = node => (
  node && Number.isFinite(node.x) && Number.isFinite(node.y)
    ? {
        x: node.x,
        y: node.y,
        ...(Number.isFinite(node.w) ? { w: node.w } : {}),
        ...(Number.isFinite(node.h) ? { h: node.h } : {}),
      }
    : null
);

/**
 * @param {string | null | undefined} label
 * @param {string} [detail]
 */
export function formatConflictMessage(label, detail = '') {
  const subject = label ? `「${label}」` : '该操作目标';
  const suffix = detail ? `（${detail}）` : '';
  return `${subject}已被外部修改${suffix}，已跳过该步骤。`;
}

/**
 * 校验单个实体上指定字段是否与预期一致。
 * @param {Record<string, any> | null | undefined} entity
 * @param {Record<string, any> | null | undefined} expectedFields
 * @param {string} [label]
 */
export function checkEntityFields(entity, expectedFields, label = '目标对象') {
  if (!entity) {
    return {
      ok: false,
      conflict: true,
      label,
      message: formatConflictMessage(label, '对象已不存在'),
    };
  }
  for (const [key, expected] of Object.entries(expectedFields ?? {})) {
    const actual = entity[key] ?? null;
    if (!same(expected, actual)) {
      return {
        ok: false,
        conflict: true,
        label,
        field: key,
        message: formatConflictMessage(label, `字段 ${key} 已变化`),
      };
    }
  }
  return { ok: true };
}

/**
 * 从 layout diff 中剥离被动固化节点（frozenLayoutIds），确保撤销时不会把被动固化的节点回删为 null。
 * @param {Record<string, any> | null | undefined} layoutPatch
 * @param {Iterable<string> | null | undefined} frozenLayoutIds
 */
export function stripFrozenLayoutNodes(layoutPatch, frozenLayoutIds) {
  if (!layoutPatch || typeof layoutPatch !== 'object') return layoutPatch;
  const frozenSet = frozenLayoutIds instanceof Set
    ? frozenLayoutIds
    : new Set(Array.isArray(frozenLayoutIds) ? frozenLayoutIds : []);
  if (frozenSet.size === 0) return layoutPatch;
  /** @type {Record<string, any>} */
  const filtered = {};
  for (const [id, value] of Object.entries(layoutPatch)) {
    if (frozenSet.has(id) && value === null) continue;
    filtered[id] = value;
  }
  return Object.keys(filtered).length > 0 ? filtered : null;
}

/**
 * 校验 layout.nodes 中受影响节点的精确足迹：
 * - 自动忽略 frozenLayoutIds（被动固化节点被其他操作移动不应阻塞当前撤销）；
 * - rectIds 中的节点按完整矩形（x/y/w/h）比对，其余按坐标（x/y）或带尺寸矩形比对。
 * @param {Record<string, any> | null | undefined} nodes
 * @param {Record<string, any> | null | undefined} expectedNodes
 * @param {{ frozenLayoutIds?: Iterable<string> | null, rectIds?: Iterable<string> | null, label?: string }} [options]
 */
export function checkLayoutNodes(nodes, expectedNodes, {
  frozenLayoutIds = null,
  rectIds = null,
  label = '画布布局',
} = {}) {
  if (!expectedNodes || typeof expectedNodes !== 'object') return { ok: true };
  const frozenSet = frozenLayoutIds instanceof Set
    ? frozenLayoutIds
    : new Set(Array.isArray(frozenLayoutIds) ? frozenLayoutIds : []);
  const rectSet = rectIds instanceof Set
    ? rectIds
    : new Set(Array.isArray(rectIds) ? rectIds : []);
  const currentNodes = nodes ?? {};

  for (const [id, expected] of Object.entries(expectedNodes)) {
    if (frozenSet.has(id)) continue;
    const useRect = rectSet.has(id) || Boolean(expected && (Number.isFinite(expected.w) || Number.isFinite(expected.h)));
    const actual = useRect ? rectOf(currentNodes[id]) : coordinateOf(currentNodes[id]);
    if (!same(actual, expected ?? null)) {
      return {
        ok: false,
        conflict: true,
        label,
        nodeId: id,
        message: formatConflictMessage(label, '位置或尺寸已变化'),
      };
    }
  }
  return { ok: true };
}
