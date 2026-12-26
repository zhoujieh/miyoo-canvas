import { projectUrl, withPageTokenHeaders } from '../canvas/project-path.mjs';
import { filterLaunchableAgents } from './agent-launch-model.mjs';

export function readPageAuthHeaders(extra = {}) {
  return withPageTokenHeaders(extra);
}

/**
 * 创建 Orca 宿主 Agent 目录与拉起适配器。
 * 保持 provider/adapter 抽象（fetchCatalog / fetchModels / launchSession），便于后续接入非 Orca 来源。
 */
export function createOrcaAgentCatalogAdapter({
  fetchImpl = (...args) => fetch(...args),
  resolveUrl = projectUrl,
  getHeaders = readPageAuthHeaders,
} = {}) {
  return {
    id: 'orca',
    async fetchCatalog({ force = false } = {}) {
      try {
        const qs = force ? '?force=1' : '';
        const response = await fetchImpl(resolveUrl(`/api/agents/orca-catalog${qs}`));
        const data = await response.json().catch(() => ({}));
        const agents = filterLaunchableAgents(data?.agents);
        const rawDefault = data?.defaultAgentId ?? null;
        const defaultAgentId = rawDefault && agents.some(item => item.id === rawDefault)
          ? rawDefault
          : ((agents.find(item => item.isDefault) ?? agents[0])?.id ?? null);
        const rawModels = data?.modelsByAgent && typeof data.modelsByAgent === 'object' && !Array.isArray(data.modelsByAgent)
          ? data.modelsByAgent
          : {};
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

    async fetchModels(agentId, { force = false } = {}) {
      if (!agentId) return { ok: true, models: [], message: '' };
      try {
        const qs = `agent=${encodeURIComponent(agentId)}${force ? '&force=1' : ''}`;
        const response = await fetchImpl(resolveUrl(`/api/agents/orca-models?${qs}`));
        const data = await response.json().catch(() => ({}));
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

    async launchSession(payload = {}) {
      try {
        const response = await fetchImpl(resolveUrl('/api/agents/sessions/launch'), {
          method: 'POST',
          headers: getHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(payload),
        });
        const data = await response.json().catch(() => ({}));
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
  };
}

export const defaultAgentCatalogAdapter = createOrcaAgentCatalogAdapter();
