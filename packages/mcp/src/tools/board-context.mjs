// @ts-check
import { mergeBoardContextPatch } from '@miyoo/schema/canvas-mutations';

/**
 * @param {any} existing
 * @param {any} patchContext
 * @returns {Record<string, any> | null}
 */
export function normalizeContextPatch(existing, patchContext) {
  if (patchContext === null) return null;
  if (patchContext === undefined || typeof patchContext !== 'object' || Array.isArray(patchContext)) {
    throw new Error('工具参数无效：context');
  }
  return mergeBoardContextPatch(existing, patchContext) ?? null;
}
