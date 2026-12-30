// @ts-check

/**
 * 构造画板 `data` 字段的局部更新补丁（合并写入 identity / mock，并顺手收口旧 data.mode）
 * @param {any} currentData
 * @param {{ identity?: any, mock?: any }} changes
 */
export function buildScenarioDataPatch(currentData, { identity, mock }) {
  const patch = /** @type {Record<string, any>} */ ({});
  if (identity !== undefined) {
    patch.identity = identity || null;
  }
  if (mock !== undefined) {
    patch.mock = mock || null;
    if (currentData?.mode !== undefined) {
      patch.mode = null;
    }
  }
  return Object.keys(patch).length ? patch : null;
}
