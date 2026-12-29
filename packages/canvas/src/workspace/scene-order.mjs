// @ts-check
/**
 * 场景列表纯排序工具：顺序直接持久化在 canvas/canvas.json 的 groups 数组，不再写入 localStorage。
 * @template {{ id: string }} T
 * @param {T[]} items
 * @param {string} sourceId
 * @param {string} targetId
 * @param {'before' | 'after' | string} edge
 * @returns {T[]}
 */
export function moveScene(items, sourceId, targetId, edge) {
  if (sourceId === targetId) return items;
  const sourceIndex = items.findIndex(item => item.id === sourceId);
  const targetIndex = items.findIndex(item => item.id === targetId);
  if (sourceIndex < 0 || targetIndex < 0) return items;
  const insertion = targetIndex + (edge === 'after' ? 1 : 0) - (sourceIndex < targetIndex ? 1 : 0);
  if (sourceIndex === insertion) return items;
  const next = [...items];
  const [source] = next.splice(sourceIndex, 1);
  next.splice(insertion, 0, source);
  return next;
}
