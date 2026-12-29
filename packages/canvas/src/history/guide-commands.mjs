// @ts-check
import { readGuides, writeGuides } from '../canvas/canvas-guides.mjs';
import { sameJson as same } from '../canvas/shared-utils.mjs';
import { formatConflictMessage } from './footprint.mjs';

/**
 * 画布辅助线可逆命令工厂：
 * - 支持增 / 移 / 删 / 清空；
 * - 按 (scope, sceneScopeId) 跨场景精确寻址 localStorage；
 * - 过滤空点击（beforeLines 与 afterLines 相同则不入栈）。
 * @param {{
 *   scope: string,
 *   sceneScopeId: string,
 *   label?: string,
 *   beforeLines: any[],
 *   afterLines: any[],
 *   visibleAfter?: boolean,
 *   storage: Storage | null | undefined,
 *   onSyncSceneGuides?: ((scope: string, sceneScopeId: string, next: any) => void) | null,
 * }} params
 */
export function createGuideCommand({
  scope,
  sceneScopeId,
  label = '调整辅助线',
  beforeLines,
  afterLines,
  visibleAfter = undefined,
  storage,
  onSyncSceneGuides = null,
}) {
  const beforeSnap = structuredClone(beforeLines ?? []);
  const afterSnap = structuredClone(afterLines ?? []);
  if (same(beforeSnap, afterSnap)) return null;

  /**
   * @param {any[]} targetLines
   * @param {boolean} [forceVisible]
   */
  function applyLines(targetLines, forceVisible) {
    const current = readGuides(storage, scope, sceneScopeId);
    const next = {
      ...current,
      lines: structuredClone(targetLines),
      ...(typeof forceVisible === 'boolean' ? { visible: forceVisible } : {}),
    };
    writeGuides(storage, scope, sceneScopeId, next);
    onSyncSceneGuides?.(scope, sceneScopeId, next);
    return { ok: true };
  }

  return {
    domain: 'guide',
    kind: 'guideChange',
    label,
    scope,
    sceneScopeId,
    /** @param {any} _snapshot @param {{ redo: boolean }} ctx */
    validate(_snapshot, { redo }) {
      const current = readGuides(storage, scope, sceneScopeId);
      const expected = redo ? beforeSnap : afterSnap;
      if (!same(current.lines, expected)) {
        return {
          ok: false,
          conflict: true,
          label,
          message: formatConflictMessage(label, '辅助线状态已变化'),
        };
      }
      return { ok: true };
    },
    undo: () => applyLines(beforeSnap),
    redo: () => applyLines(afterSnap, visibleAfter),
  };
}
