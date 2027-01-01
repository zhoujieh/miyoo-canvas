// @ts-check
import { disposeQuietly } from '@miyoo/schema/errors';
import { isPlainObject as isObject } from '../kernel/runtime-utils.mjs';
import {
  bareOrcaSessionId,
  normalizeOrcaSessionId,
  sanitizeOrcaCliErrorMessage,
  tryParseOrcaJson,
} from './orca-workspace.mjs';
import { sanitizeDisplayName } from '../collab/presence.mjs';

export const ORCA_CATALOG_CACHE_TTL_MS = 5 * 60 * 1000;
export const ORCA_MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
export const ORCA_LAUNCH_ERROR_CACHE_TTL_MS = 15_000;
export const MAX_LAUNCH_PROMPT_CHARS = 16_000;

export const VALID_ORCA_AGENT_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
export const VALID_ORCA_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
export const VALID_ORCA_EFFORT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
export const VALID_ORCA_OPERATION_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const EXCLUDED_LAUNCH_AGENT_IDS = new Set(['claude-agent-teams']);

export function isLaunchAgentExcluded(/** @type {unknown} */ agentId) {
  return typeof agentId === 'string' && EXCLUDED_LAUNCH_AGENT_IDS.has(agentId.trim().toLowerCase());
}

function isCapabilityUnsupported(/** @type {unknown} */ code, /** @type {unknown} */ message) {
  if (typeof code === 'string' && code.trim().toLowerCase() === 'capability_unsupported') return true;
  return typeof message === 'string'
    && /does not support --model|not support discovery|capability_unsupported/i.test(message);
}

/**
 * 格式化绑定场景的新建会话标题：`MiYoo · <场景名>`。
 */
export function formatSceneChatTitle(/** @type {unknown} */ groupTitle, maxLen = 60) {
  const cleaned = sanitizeDisplayName(groupTitle, Math.max(8, maxLen - 8));
  if (!cleaned) return null;
  const full = `MiYoo · ${cleaned}`;
  return [...full].slice(0, maxLen).join('');
}

/**
 * 解析 `orca agent installed --json` 输出，仅保留合法 Agent ID 与展示名。
 */
export function parseInstalledAgentsPayload(/** @type {any} */ parsed) {
  if (!isObject(parsed) || parsed.ok === false) return null;
  const root = isObject(parsed.result) ? parsed.result : parsed;
  const rawList = Array.isArray(root.agents)
    ? root.agents
    : (Array.isArray(parsed.agents) ? parsed.agents : null);
  if (!rawList) return null;

  const seen = new Set();
  const agents = [];
  for (const item of rawList) {
    if (!isObject(item)) continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id || !VALID_ORCA_AGENT_RE.test(id) || isLaunchAgentExcluded(id) || seen.has(id)) continue;
    seen.add(id);
    const name = sanitizeDisplayName(item.name || id, 40) || id;
    agents.push({
      id,
      name,
      isDefault: Boolean(item.default ?? item.isDefault),
    });
  }
  return agents;
}

function normalizeEfforts(/** @type {any} */ rawEfforts) {
  if (!Array.isArray(rawEfforts)) return [];
  const seen = new Set();
  const efforts = [];
  for (const entry of rawEfforts) {
    if (typeof entry === 'string') {
      const value = entry.trim();
      if (!value || !VALID_ORCA_EFFORT_RE.test(value) || seen.has(value)) continue;
      seen.add(value);
      efforts.push({ value, label: value, description: null });
      continue;
    }
    if (!isObject(entry)) continue;
    const value = typeof entry.value === 'string' ? entry.value.trim() : '';
    if (!value || !VALID_ORCA_EFFORT_RE.test(value) || seen.has(value)) continue;
    seen.add(value);
    efforts.push({
      value,
      label: sanitizeDisplayName(entry.label || value, 32) || value,
      description: sanitizeDisplayName(entry.description, 160) || null,
    });
  }
  return efforts;
}

/**
 * 解析 `orca agent models --agent <id> --json` 输出，绝不硬编码模型目录。
 */
export function parseAgentModelsPayload(/** @type {any} */ parsed, /** @type {string | null} */ fallbackAgentId = null) {
  if (!isObject(parsed) || parsed.ok === false) return null;
  const root = isObject(parsed.result) ? parsed.result : parsed;
  const rawModels = Array.isArray(root.models)
    ? root.models
    : (Array.isArray(parsed.models) ? parsed.models : null);
  if (!rawModels) return null;

  const seen = new Set();
  const models = [];
  for (const item of rawModels) {
    if (!isObject(item)) continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id || !VALID_ORCA_MODEL_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    const efforts = normalizeEfforts(item.efforts);
    const rawDefaultEffort = typeof item.defaultEffort === 'string'
      ? item.defaultEffort.trim()
      : (typeof item.declaredDefaultEffort === 'string' ? item.declaredDefaultEffort.trim() : '');
    const defaultEffort = rawDefaultEffort && efforts.some(e => e.value === rawDefaultEffort)
      ? rawDefaultEffort
      : null;
    models.push({
      id,
      label: sanitizeDisplayName(item.label || item.name || id, 80) || id,
      description: sanitizeDisplayName(item.description, 160) || null,
      isDefault: Boolean(item.isDefault ?? item.default),
      defaultEffort,
      efforts,
    });
  }

  return {
    agent: typeof root.agent === 'string' && root.agent.trim() ? root.agent.trim() : fallbackAgentId,
    origin: typeof root.origin === 'string' ? root.origin : null,
    fetchedAt: Number.isFinite(root.fetchedAt) ? root.fetchedAt : Date.now(),
    models,
  };
}

/**
 * 从 `orca agent launch --json` 输出或错误载荷中提取 sessionId / operationId / requestId。
 */
export /** @returns {any} */
function parseLaunchSessionPayload(/** @type {any} */ parsed) {
  if (!isObject(parsed)) {
    return { ok: false, sessionId: null, requestId: null, operationId: null, message: '无法解析 Orca 启动返回结果' };
  }
  const root = isObject(parsed.result) ? parsed.result : parsed;
  const rawOperationId = root.operationId
    ?? root.receipt?.operationId
    ?? root.outcome?.operationId
    ?? parsed.operationId
    ?? parsed.error?.operationId
    ?? parsed.error?.details?.operationId
    ?? null;
  const operationId = typeof rawOperationId === 'string' && VALID_ORCA_OPERATION_RE.test(rawOperationId.trim())
    ? rawOperationId.trim()
    : null;

  if (parsed.ok === false) {
    const rawMsg = parsed.error?.message ?? parsed.message ?? root.message ?? 'Orca 启动新会话失败';
    return {
      ok: false,
      sessionId: null,
      requestId: null,
      operationId,
      code: typeof parsed.error?.code === 'string' ? parsed.error.code : null,
      message: sanitizeDisplayName(rawMsg, 160) || 'Orca 启动新会话失败',
    };
  }

  const rawSessionCandidates = [
    root.orcaSessionId,
    root.chatSessionId,
    root.sessionId,
    root.session?.orcaSessionId,
    root.session?.sessionId,
    root.session?.id,
    root.outcome?.orcaSessionId,
    root.outcome?.chatSessionId,
    root.outcome?.sessionId,
    root.receipt?.orcaSessionId,
    root.receipt?.chatSessionId,
    root.receipt?.sessionId,
    root.agent?.orcaSessionId,
    root.agent?.sessionId,
    parsed.orcaSessionId,
    parsed.sessionId,
  ];
  let sessionId = null;
  for (const candidate of rawSessionCandidates) {
    const normalized = normalizeOrcaSessionId(candidate);
    if (normalized) {
      sessionId = normalized;
      break;
    }
  }

  const rawRequestCandidates = [
    root.requestId,
    root.request_id,
    root.receipt?.requestId,
    root.outcome?.requestId,
    root.promptReceipt?.requestId,
    parsed.requestId,
  ];
  let requestId = null;
  for (const candidate of rawRequestCandidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      requestId = candidate.trim();
      break;
    }
  }

  const outcomeKind = typeof root.outcome?.kind === 'string'
    ? root.outcome.kind
    : (typeof root.kind === 'string' ? root.kind : null);
  const detail = sanitizeDisplayName(root.receipt?.detail ?? root.detail ?? '', 160) || null;

  if (!sessionId) {
    return {
      ok: false,
      sessionId: null,
      requestId,
      operationId,
      outcomeKind,
      detail,
      message: detail || 'Orca 未返回有效的新会话 ID',
    };
  }

  return {
    ok: true,
    sessionId,
    requestId,
    operationId,
    outcomeKind,
    detail,
    raw: parsed,
  };
}

function createTtlDedupCache({ nowFn = Date.now } = {}) {
  /** @type {Map<string, any>} */ const entries = new Map();
  /** @type {Map<string, Promise<any>>} */ const inflight = new Map();

  return {
    /** @param {string} key @param {() => Promise<any>} loader @param {{ ttlMs?: number, errorTtlMs?: number, force?: boolean }} [opts] */
    get(key, loader, { ttlMs = 0, errorTtlMs = ORCA_LAUNCH_ERROR_CACHE_TTL_MS, force = false } = {}) {
      const now = nowFn();
      if (!force) {
        const hit = entries.get(key);
        if (hit && hit.expiresAt > now) {
          return Promise.resolve(hit.value);
        }
      }
      if (inflight.has(key)) {
        return inflight.get(key);
      }
      const promise = Promise.resolve()
        .then(loader)
        .then(value => {
          const duration = value?.ok ? ttlMs : errorTtlMs;
          if (duration > 0) {
            entries.set(key, { value, expiresAt: nowFn() + duration });
          }
          return value;
        })
        .finally(() => {
          inflight.delete(key);
        });
      inflight.set(key, promise);
      return promise;
    },
    clear() {
      entries.clear();
      inflight.clear();
    },
    peek(/** @type {string} */ key) {
      const hit = entries.get(key);
      return hit && hit.expiresAt > nowFn() ? hit.value : null;
    },
  };
}

/** @returns {any} */
function classifyCliError(/** @type {any} */ error, /** @type {string} */ fallbackMessage) {
  const stdoutParsed = tryParseOrcaJson(error?.stdout ?? '');
  if (stdoutParsed) {
    const parsed = parseLaunchSessionPayload(stdoutParsed);
    if (!parsed.ok) {
      return {
        ...parsed,
        unavailable: false,
      };
    }
  }
  const stderrParsed = tryParseOrcaJson(error?.stderr ?? '');
  if (stderrParsed) {
    const parsed = parseLaunchSessionPayload(stderrParsed);
    if (!parsed.ok) {
      return {
        ...parsed,
        unavailable: false,
      };
    }
  }
  const code = error?.code;
  const raw = `${error?.stderr || ''}\n${/** @type {Error} */ (error)?.message || ''}`;
  const isMissingBin = code === 'ENOENT';
  const isDaemonDown = /ECONNREFUSED|not running|no running orca|cannot connect|socket/i.test(raw);
  const opMatch = /--retry-launch\s+([A-Za-z0-9][A-Za-z0-9._:-]{0,127})/.exec(raw);
  const sanitizedErrorMsg = sanitizeOrcaCliErrorMessage(error?.stderr || '', 160)
    || sanitizeOrcaCliErrorMessage(/** @type {Error} */ (error)?.message || '', 160);
  return {
    ok: false,
    unavailable: isMissingBin || isDaemonDown,
    operationId: opMatch ? opMatch[1] : null,
    message: isMissingBin
      ? '本机未检测到 Orca CLI'
      : (isDaemonDown ? '无法连接本机 Orca 服务' : (sanitizedErrorMsg || fallbackMessage)),
  };
}

/**
 * 构建 Orca 反向新建会话与动态目录查询操作集合，复用 orca-workspace.mjs 的并发限流（≤ 4）与 realpath 工作区解析。
 */
/** @param {Record<string, any>} [opts] */
export function createOrcaLaunchOps({
  cli,
  timeoutMs = 15_000,
  modelsTimeoutMs = 30_000,
  launchTimeoutMs = 30_000,
  catalogCacheTtlMs = ORCA_CATALOG_CACHE_TTL_MS,
  modelsCacheTtlMs = ORCA_MODELS_CACHE_TTL_MS,
  nowFn = Date.now,
} = {}) {
  if (!cli || typeof cli.runExec !== 'function' || typeof cli.resolveWorktree !== 'function') {
    throw new Error('createOrcaLaunchOps requires a valid cli instance from createOrcaCliOps');
  }

  const cache = createTtlDedupCache({ nowFn });

  /** @param {{ worktreeSelector?: string | null, environment?: any, force?: boolean }} [opts] */
  async function listInstalledAgents({ worktreeSelector = null, environment = null, force = false } = {}) {
    const cacheKey = `installed:${worktreeSelector ?? 'host'}:${environment ?? 'default'}`;
    return cache.get(cacheKey, async () => {
      const args = ['agent', 'installed', '--json'];
      if (worktreeSelector) args.push('--worktree', worktreeSelector);
      if (environment) args.push('--environment', environment);
      try {
        const { stdout } = await cli.runExec(args, { timeout: timeoutMs });
        const parsed = tryParseOrcaJson(stdout);
        const agents = parseInstalledAgentsPayload(parsed);
        if (!agents) {
          return { ok: false, unavailable: false, agents: [], message: '无法解析已安装 Agent 列表' };
        }
        return { ok: true, available: true, agents };
      } catch (error) {
        const classified = classifyCliError(error, '查询已安装 Agent 失败');
        return { ok: false, unavailable: classified.unavailable, agents: [], message: classified.message };
      }
    }, { ttlMs: catalogCacheTtlMs, force });
  }

  /** @param {Record<string, any>} [opts] */
  async function listAgentModels({
    agentId,
    projectDir = null,
    worktreeSelector = null,
    environment = null,
    force = false,
  } = {}) {
    const cleanAgent = typeof agentId === 'string' ? agentId.trim() : '';
    if (!cleanAgent || !VALID_ORCA_AGENT_RE.test(cleanAgent)) {
      return { ok: false, available: false, agent: cleanAgent, models: [], message: 'Agent ID 无效' };
    }

    let resolvedSelector = worktreeSelector;
    if (!resolvedSelector && projectDir) {
      /** @type {any} */ let wt = null;
      try { wt = await cli.resolveWorktree({ projectDir, environment, force: false }); } catch { wt = null; }
      if (!wt?.ok || !wt.selector) {
        return {
          ok: false,
          available: false,
          agent: cleanAgent,
          models: [],
          message: '当前项目未挂载在 Orca 工作区中',
        };
      }
      resolvedSelector = wt.selector;
    }

    const cacheKey = `models:${cleanAgent}:${resolvedSelector ?? 'host'}:${environment ?? 'default'}`;
    return cache.get(cacheKey, async () => {
      const args = ['agent', 'models', '--agent', cleanAgent, '--json'];
      if (resolvedSelector) args.push('--worktree', resolvedSelector);
      if (environment) args.push('--environment', environment);
      try {
        const { stdout } = await cli.runExec(args, { timeout: modelsTimeoutMs });
        const parsed = tryParseOrcaJson(stdout);
        const catalog = parseAgentModelsPayload(parsed, cleanAgent);
        if (!catalog) {
          return {
            ok: false,
            available: true,
            unsupported: false,
            agent: cleanAgent,
            models: [],
            message: `未能获取 ${cleanAgent} 的模型目录`,
          };
        }
        return {
          ok: true,
          available: true,
          unsupported: false,
          agent: catalog.agent,
          origin: catalog.origin,
          fetchedAt: catalog.fetchedAt,
          models: catalog.models,
        };
      } catch (error) {
        const classified = classifyCliError(error, `查询 ${cleanAgent} 模型目录失败`);
        return {
          ok: false,
          available: !classified.unavailable,
          unsupported: isCapabilityUnsupported(classified.code, classified.message),
          code: classified.code ?? null,
          agent: cleanAgent,
          models: [],
          message: classified.message,
        };
      }
    }, { ttlMs: modelsCacheTtlMs, force });
  }

  /** @param {{ agentId?: string, worktreeSelector?: string | null, environment?: any }} params */
  function prewarmModels({ agentId, worktreeSelector = null, environment = null }) {
    if (!agentId || !VALID_ORCA_AGENT_RE.test(agentId)) return;
    void disposeQuietly(() => listAgentModels({ agentId, worktreeSelector, environment, force: false }));
  }

  /** @param {{ projectDir?: string, environment?: any, force?: boolean, prewarm?: boolean }} [opts] */
  async function getLaunchCapability({ projectDir, environment = null, force = false, prewarm = true } = {}) {
    if (!projectDir) {
      return {
        ok: true,
        available: false,
        reason: 'missing_project_dir',
        message: '缺少项目目录，无法检测 Orca 宿主环境',
        worktreeId: null,
        agents: [],
        defaultAgentId: null,
      };
    }

    /** @type {any} */ let wt = null;
    try { wt = await cli.resolveWorktree({ projectDir, environment, force }); }
    catch { wt = null; }
    if (!wt?.ok || !wt.selector) {
      return {
        ok: true,
        available: false,
        reason: 'not_in_orca_workspace',
        message: '当前项目未挂载在 Orca 工作区中',
        worktreeId: null,
        agents: [],
        defaultAgentId: null,
      };
    }

    const installed = await listInstalledAgents({ worktreeSelector: wt.selector, environment, force });
    if (!installed.ok) {
      return {
        ok: true,
        available: false,
        reason: installed.unavailable ? 'orca_unavailable' : 'installed_query_failed',
        message: installed.message || '无法读取本机已安装的 Agent',
        worktreeId: wt.selector,
        agents: [],
        defaultAgentId: null,
      };
    }
    if (!installed.agents.length) {
      return {
        ok: true,
        available: false,
        reason: 'no_installed_agents',
        message: '本机未检测到可启动的 Agent',
        worktreeId: wt.selector,
        agents: [],
        defaultAgentId: null,
      };
    }

    const probeResults = await Promise.all(installed.agents.map(async (/** @type {any} */ agent) => {
      if (isLaunchAgentExcluded(agent.id)) return null;
      const modelsRes = await listAgentModels({
        agentId: agent.id,
        worktreeSelector: wt.selector,
        environment,
        force,
      }).then(v => v, () => null);
      // 正向实证准入：仅 ok===true 且返回非空模型的 Agent 允许展示
      if (modelsRes?.ok !== true || !Array.isArray(modelsRes.models) || modelsRes.models.length === 0) return null;
      return { agent, models: modelsRes.models };
    }));
    const validProbes = probeResults.filter(Boolean);
    const launchableAgents = validProbes.map(item => item.agent);
    const modelsByAgent = Object.fromEntries(validProbes.map(item => [item.agent.id, item.models]));
    if (!launchableAgents.length) {
      return {
        ok: true,
        available: false,
        reason: 'no_launchable_agents',
        message: '本机未检测到可新建会话的 Agent',
        worktreeId: wt.selector,
        agents: [],
        defaultAgentId: null,
        modelsByAgent: {},
      };
    }

    const defaultAgentId = (launchableAgents.find(a => a.isDefault) ?? launchableAgents[0])?.id ?? null;
    if (prewarm && defaultAgentId && !modelsByAgent[defaultAgentId]) {
      prewarmModels({ agentId: defaultAgentId, worktreeSelector: wt.selector, environment });
    }

    return {
      ok: true,
      available: true,
      worktreeId: wt.selector,
      agents: launchableAgents,
      defaultAgentId,
      modelsByAgent,
    };
  }

  /** @param {Record<string, any>} [opts] */
  async function launchSession({
    projectDir,
    agent,
    model = null,
    effort = null,
    prompt = null,
    environment = null,
    retryLaunch = null,
  } = {}) {
    const cleanAgent = typeof agent === 'string' ? agent.trim() : '';
    if (!cleanAgent || !VALID_ORCA_AGENT_RE.test(cleanAgent)) {
      return { ok: false, available: true, code: 'INVALID_AGENT', message: '请选择有效的 Agent 类型' };
    }
    const cleanModel = typeof model === 'string' && model.trim() ? model.trim() : null;
    if (cleanModel && !VALID_ORCA_MODEL_RE.test(cleanModel)) {
      return { ok: false, available: true, code: 'INVALID_MODEL', message: '模型 ID 无效' };
    }
    const cleanEffort = typeof effort === 'string' && effort.trim() ? effort.trim() : null;
    if (cleanEffort && !VALID_ORCA_EFFORT_RE.test(cleanEffort)) {
      return { ok: false, available: true, code: 'INVALID_EFFORT', message: '思考深度参数无效' };
    }
    const cleanRetry = typeof retryLaunch === 'string' && retryLaunch.trim() ? retryLaunch.trim() : null;
    if (cleanRetry && !VALID_ORCA_OPERATION_RE.test(cleanRetry)) {
      return { ok: false, available: true, code: 'INVALID_RETRY_LAUNCH', message: '重试操作 ID 无效' };
    }
    const cleanPrompt = typeof prompt === 'string' && prompt.trim()
      ? [...prompt.trim()].slice(0, MAX_LAUNCH_PROMPT_CHARS).join('')
      : null;

    /** @type {any} */ let wt = null;
    try { wt = await cli.resolveWorktree({ projectDir, environment, force: false }); } catch { wt = null; }
    if (!wt?.ok || !wt.selector) {
      return {
        ok: false,
        available: false,
        code: 'ORCA_UNAVAILABLE',
        message: '当前项目未挂载在 Orca 工作区中，无法自动新建会话',
      };
    }

    // 后台开启不传 --focus；--effort 仅在提供 --model 时传递（符合 orca agent launch 规范）。
    const args = [
      'agent', 'launch',
      '--agent', cleanAgent,
      '--worktree', wt.selector,
      '--surface', 'chat',
      '--json',
    ];
    if (cleanModel) args.push('--model', cleanModel);
    if (cleanModel && cleanEffort) args.push('--effort', cleanEffort);
    if (cleanPrompt) args.push('--prompt', cleanPrompt);
    if (cleanRetry) args.push('--retry-launch', cleanRetry);
    if (environment) args.push('--environment', environment);

    try {
      const { stdout } = await cli.runExec(args, { timeout: launchTimeoutMs });
      const parsed = tryParseOrcaJson(stdout);
      const result = parseLaunchSessionPayload(parsed);
      if (!result.ok) {
        return {
          ...result,
          available: true,
          code: result.operationId ? 'LAUNCH_UNCONFIRMED' : (result.code || 'LAUNCH_FAILED'),
        };
      }
      return {
        ...result,
        available: true,
        worktreeId: wt.selector,
        agent: cleanAgent,
        model: cleanModel,
        effort: cleanModel ? cleanEffort : null,
      };
    } catch (error) {
      const classified = classifyCliError(error, '启动 Orca Agent 会话失败');
      return {
        ok: false,
        available: !classified.unavailable,
        code: classified.unavailable
          ? 'ORCA_UNAVAILABLE'
          : (classified.operationId ? 'LAUNCH_UNCONFIRMED' : 'LAUNCH_FAILED'),
        operationId: classified.operationId ?? null,
        message: classified.message,
      };
    }
  }

  /** @param {{ sessionId?: any, name?: any, environment?: any }} [opts] */
  async function renameChatSession({ sessionId, name, environment = null } = {}) {
    const bareId = bareOrcaSessionId(sessionId);
    const cleanName = sanitizeDisplayName(name, 60);
    if (!bareId || !cleanName) return { ok: false, message: '会话 ID 或名称无效' };
    const args = ['chat', 'rename', '--session', bareId, '--name', cleanName, '--json'];
    if (environment) args.push('--environment', environment);
    try {
      const { stdout } = await cli.runExec(args, { timeout: timeoutMs });
      const parsed = tryParseOrcaJson(stdout);
      if (parsed && parsed.ok === false) {
        return { ok: false, message: parsed.error?.message || parsed.message || '重命名会话失败' };
      }
      return { ok: true, name: cleanName };
    } catch (error) {
      return { ok: false, message: sanitizeOrcaCliErrorMessage(/** @type {Error} */ (error)?.message || '', 120) || '重命名会话失败' };
    }
  }

  return {
    listInstalledAgents,
    listAgentModels,
    getLaunchCapability,
    launchSession,
    renameChatSession,
    clearCaches: () => cache.clear(),
  };
}
