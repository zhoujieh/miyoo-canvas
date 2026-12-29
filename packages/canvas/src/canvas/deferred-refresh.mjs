// @ts-check
/**
 * 引用计数的延迟刷新事务控制器。
 * 用于将多步文档写盘（如 PATCH /api/canvas + PATCH /api/layout）合并为单次原子刷新，
 * 拦截中间态的 refresh 与 SSE 推送，避免「新父级 + 旧局部坐标」触发的闪烁与位置跳动。
 */
export function createDeferredRefreshController(/** @type {any} */ flush) {
  let depth = 0;
  let dirty = false;

  return {
    isDeferred() {
      return depth > 0;
    },
    isDirty() {
      return dirty;
    },
    getDepth() {
      return depth;
    },
    markDirty() {
      dirty = true;
    },
    async run(/** @type {any} */ fn) {
      depth += 1;
      try {
        return await fn();
      } catch (error) {
        dirty = true;
        throw error;
      } finally {
        depth = Math.max(0, depth - 1);
        if (depth === 0 && dirty) {
          dirty = false;
          await flush();
        }
      }
    },
  };
}
