// @ts-check
/**
 * 轻量 SSE 主题分发器（subscribe / emit），让扩展模块按需直连订阅事件，避免触发顶层 useCanvasData 重渲染
 */
export function createSseTopicHub() {
  /** @type {Map<string, Set<(payload: any) => void>>} */
  const topics = new Map();
  return Object.freeze({
    /**
     * @param {string} topic
     * @param {(payload: any) => void} handler
     * @returns {() => void}
     */
    subscribe(topic, handler) {
      if (!topic || typeof handler !== 'function') return () => {};
      let bucket = topics.get(topic);
      if (!bucket) {
        bucket = new Set();
        topics.set(topic, bucket);
      }
      bucket.add(handler);
      return () => {
        const cur = topics.get(topic);
        if (!cur) return;
        cur.delete(handler);
        if (cur.size === 0) topics.delete(topic);
      };
    },
    /**
     * @param {string} topic
     * @param {any} [payload]
     */
    emit(topic, payload = undefined) {
      const bucket = topic ? topics.get(topic) : null;
      if (!bucket || bucket.size === 0) return;
      for (const listener of [...bucket]) {
        try { listener(payload); } catch { /* 忽略单个订阅回调异常 */ }
      }
    },
  });
}

export const sseTopicHub = createSseTopicHub();
