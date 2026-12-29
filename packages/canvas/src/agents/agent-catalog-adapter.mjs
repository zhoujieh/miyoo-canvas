// @ts-check
import { projectUrl, withPageTokenHeaders } from '../canvas/project-path.mjs';
import { filterLaunchableAgents } from './agent-launch-model.mjs';

export function readPageAuthHeaders(/** @type {any} */ extra = {}) {
  return withPageTokenHeaders(extra);
}

/** @param {Response} response */
async function readJsonOrEmpty(response) {
  return response.json().catch((/** @type {unknown} */ err) => {
    console.debug?.('[agent-catalog] 解析响应 JSON 失败', err);
    return {};
  });
}

/**
 * 创建 Orca 宿主 Agent 目录与拉起适配器。
 * 保持 provider/adapter 抽象（fetchCatalog / fetchModels / launchSession），便于后续接入非 Orca 来源。
 * @param {{ fetchImpl?: typeof fetch, resolveUrl?: (p: string) => string, getHeaders?: (extra?: Record<string, string>) => Record<string, string> }} [options]
 */
export function createOrcaAgentCatalogAdapter(/** @type {any} */ {
  fetchImpl = (/** @type {any} */ input, /** @type {any} */ init) => fetch(input, init),
  resolveUrl = projectUrl,
  getHeaders = readPageAuthHeaders,
} = {}) {
  /** @type {any} */
  let cachedBotsResult = null;
  /** @type {Promise<any> | null} */
  let botsInflight = null;
  return {
    id: 'orca',
    /** @param {{ force?: boolean }} [opts] */
    async fetchCatalog(/** @type {any} */ { force = false } = {}) {
      try {
        const qs = force ? '?force=1' : '';
        const response = await fetchImpl(resolveUrl(`/api/agents/orca-catalog${qs}`));
        const data = await readJsonOrEmpty(response);
        const agents = filterLaunchableAgents(data?.agents);
        const rawDefault = data?.defaultAgentId ?? null;
        const defaultAgentId = rawDefault && agents.some((/** @type {any} */ item) => item.id === rawDefault)
          ? rawDefault
          : ((agents.find((/** @type {any} */ item) => item.isDefault) ?? agents[0])?.id ?? null);
        const rawModels = data?.modelsByAgent && typeof data.modelsByAgent === 'object' && !Array.isArray(data.modelsByAgent)
          ? data.modelsByAgent
          : {};
        /** @type {Record<string, any[]>} */
        const modelsByAgent = {};
        for (const item of agents) {
          if (item?.id && Array.isArray(rawModels[item.id])) modelsByAgent[item.id] = rawModels[item.id];
        }
        return {
          loaded: true,
          available: Boolean(response.ok && data?.ok !== false && data?.available && agents.length > 0),
          agents,
          defaultAgentId,
          modelsByAgent,
          reason: data?.reason ?? null,
          message: data?.message ?? '',
        };
      } catch {
        return {
          loaded: true,
          available: false,
          agents: [],
          defaultAgentId: null,
          reason: 'network_error',
          message: '无法检测本机 Agent 环境',
        };
      }
    },

    async fetchModels(/** @type {any} */ agentId, /** @type {any} */ { force = false } = {}) {
      if (!agentId) return { ok: true, models: [], message: '' };
      try {
        const qs = `agent=${encodeURIComponent(agentId)}${force ? '&force=1' : ''}`;
        const response = await fetchImpl(resolveUrl(`/api/agents/orca-models?${qs}`));
        const data = await readJsonOrEmpty(response);
        if (!response.ok || data?.ok === false) {
          return {
            ok: false,
            unsupported: Boolean(data?.unsupported),
            models: [],
            message: data?.message || '读取模型目录失败',
          };
        }
        return {
          ok: true,
          unsupported: false,
          models: Array.isArray(data?.models) ? data.models : [],
          message: '',
        };
      } catch {
        return {
          ok: false,
          models: [],
          message: '读取模型目录失败，请重试',
        };
      }
    },

    async launchSession(/** @type {any} */ payload = {}) {
      try {
        const response = await fetchImpl(resolveUrl('/api/agents/sessions/launch'), {
          method: 'POST',
          headers: getHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(payload),
        });
        const data = await readJsonOrEmpty(response);
        if (!response.ok || data?.ok === false) {
          return {
            ok: false,
            available: data?.available !== false,
            code: data?.code ?? null,
            retryable: Boolean(data?.retryable && data?.operationId),
            operationId: data?.operationId ?? null,
            message: data?.message || '新建会话失败',
          };
        }
        return {
          ok: true,
          agent: data?.agent ?? null,
          dispatched: Boolean(data?.dispatched),
          dispatchError: data?.dispatchError ?? null,
        };
      } catch {
        return {
          ok: false,
          available: true,
          code: 'NETWORK_ERROR',
          retryable: false,
          operationId: null,
          message: '网络异常，未能启动新会话',
        };
      }
    },

    async fetchBots(/** @type {any} */ { force = false } = {}) {
      if (!force && cachedBotsResult) return cachedBotsResult;
      if (!force && botsInflight) return botsInflight;
      const run = (async () => {
        try {
          const qs = force ? '?force=1' : '';
          const response = await fetchImpl(resolveUrl(`/api/agents/bots${qs}`), {
            headers: getHeaders(),
          });
          const data = await readJsonOrEmpty(response);
          const bots = Array.isArray(data?.bots)
            ? data.bots
              .filter((/** @type {any} */ item) => item && typeof item.id === 'string')
              .map((/** @type {any} */ item) => (
                typeof item.avatarUrl === 'string' && item.avatarUrl.startsWith('/api/')
                  ? { ...item, avatarUrl: resolveUrl(item.avatarUrl) }
                  : item
              ))
            : [];
          const result = {
            loaded: true,
            ok: Boolean(response.ok && data?.ok !== false),
            supported: Boolean(data?.supported),
            host: typeof data?.host === 'string' ? data.host : null,
            bots,
            selectedBot: data?.selectedBot ?? null,
            sceneBots: data?.sceneBots && typeof data.sceneBots === 'object' ? data.sceneBots : {},
            message: data?.message ?? '',
          };
          if (result.ok) cachedBotsResult = result;
          return result;
        } catch {
          return {
            loaded: true,
            ok: false,
            supported: false,
            host: null,
            bots: [],
            selectedBot: null,
            sceneBots: {},
            message: '无法读取可用总管列表',
          };
        } finally {
          botsInflight = null;
        }
      })();
      botsInflight = run;
      return run;
    },

    async selectBot(/** @type {any} */ payload = {}) {
      try {
        const response = await fetchImpl(resolveUrl('/api/agents/bots/select'), {
          method: 'POST',
          headers: getHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(payload),
        });
        const data = await readJsonOrEmpty(response);
        if (!response.ok || data?.ok === false) {
          return {
            ok: false,
            code: data?.code ?? null,
            message: data?.message || '保存总管选择失败',
          };
        }
        const nextSelectedBot = data?.selectedBot ?? null;
        const nextSceneBots = data?.sceneBots && typeof data.sceneBots === 'object' ? data.sceneBots : {};
        if (cachedBotsResult) {
          cachedBotsResult = {
            ...cachedBotsResult,
            selectedBot: nextSelectedBot ?? cachedBotsResult.selectedBot,
            sceneBots: { ...(cachedBotsResult.sceneBots ?? {}), ...nextSceneBots },
          };
        }
        return {
          ok: true,
          selection: data?.selection ?? null,
          selectedBot: nextSelectedBot,
          sceneBots: nextSceneBots,
        };
      } catch {
        return {
          ok: false,
          code: 'NETWORK_ERROR',
          message: '网络异常，未能保存总管选择',
        };
      }
    },
  };
}

export const defaultAgentCatalogAdapter = createOrcaAgentCatalogAdapter();
