// @ts-check

/**
 * @typedef {(payload?: any) => boolean | void} CommandHandler
 * @typedef {{ signal?: AbortSignal | null }} RegisterCommandOptions
 * @typedef {{ priority: number, seq: number, handler: CommandHandler }} CommandEntry
 * @typedef {object} CommandBus
 * @property {(command: string, priority: number, handler: CommandHandler, options?: RegisterCommandOptions) => () => void} register
 * @property {(command: string, payload?: any) => boolean} dispatch
 * @property {(command: string) => boolean} has
 * @property {(command?: string) => void} clear
 */

/**
 * 优先级命令总线：按 priority 降序（同优先级按注册先后）执行处理器，首个返回真值立即短路。
 * @returns {CommandBus}
 */
export function createCommandBus() {
  /** @type {Map<string, CommandEntry[]>} */
  const registry = new Map();
  let seqCounter = 0;

  return {
    register(command, priority, handler, options = {}) {
      if (typeof command !== 'string' || !command || typeof handler !== 'function') {
        return () => {};
      }
      const signal = options?.signal ?? null;
      if (signal?.aborted) {
        return () => {};
      }

      const numericPriority = Number.isFinite(priority) ? Number(priority) : 0;
      const entry = { priority: numericPriority, seq: ++seqCounter, handler };
      let list = registry.get(command);
      if (!list) {
        list = [];
        registry.set(command, list);
      }

      let insertAt = list.length;
      for (let i = 0; i < list.length; i += 1) {
        if (entry.priority > list[i].priority) {
          insertAt = i;
          break;
        }
      }
      list.splice(insertAt, 0, entry);

      let active = true;
      const unregister = () => {
        if (!active) return;
        active = false;
        if (signal) signal.removeEventListener('abort', unregister);
        const current = registry.get(command);
        if (!current) return;
        const idx = current.indexOf(entry);
        if (idx !== -1) current.splice(idx, 1);
        if (current.length === 0) registry.delete(command);
      };

      if (signal) {
        signal.addEventListener('abort', unregister, { once: true });
      }
      return unregister;
    },

    dispatch(command, payload) {
      const list = registry.get(command);
      if (!list || list.length === 0) return false;
      for (const entry of [...list]) {
        if (entry.handler(payload)) {
          return true;
        }
      }
      return false;
    },

    has(command) {
      const list = registry.get(command);
      return Boolean(list && list.length > 0);
    },

    clear(command) {
      if (typeof command === 'string') {
        registry.delete(command);
        return;
      }
      registry.clear();
    },
  };
}
