// @ts-check
import { createHash } from 'node:crypto';

/**
 * 判断值是否为非数组普通对象
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 根据 Orca 会话 ID 推导预期的 `orca-<12位hex>` Agent ID
 * @param {string} sessionId
 * @returns {string}
 */
export function expectedOrcaAgentId(sessionId) {
  return 'orca-' + createHash('sha256').update(sessionId).digest('hex').slice(0, 12);
}

/**
 * 从 `canvas.json` 的 `parent` 链实时解析画板当前所属顶级分组（`groupId`）；未分组画板返回 `null`
 * @param {any} canvas
 * @param {any} sceneId
 * @returns {string | null}
 */
export function resolveBoardGroupId(canvas, sceneId) {
  if (!isPlainObject(canvas) || typeof sceneId !== 'string' || !sceneId.trim()) return null;
  const groupIds = new Set((canvas.groups ?? []).map((/** @type {any} */ item) => item?.id).filter(Boolean));
  const parentById = new Map();
  for (const list of [canvas.groups, canvas.pages, canvas.scenes]) {
    for (const item of list ?? []) {
      if (item?.id && typeof item.parent === 'string' && item.parent.trim()) {
        parentById.set(item.id, item.parent.trim());
      }
    }
  }
  let current = sceneId.trim();
  let topGroup = groupIds.has(current) ? current : null;
  const visited = new Set([current]);
  for (let depth = 0; depth < 32; depth += 1) {
    const parent = parentById.get(current);
    if (!parent || visited.has(parent)) break;
    visited.add(parent);
    if (groupIds.has(parent)) topGroup = parent;
    current = parent;
  }
  return topGroup;
}
