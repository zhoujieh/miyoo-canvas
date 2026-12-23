import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { isPlainObject as isObject, resolveSafeCwd } from './runtime-utils.mjs';
import { promisify } from 'node:util';
import { within } from './project-location.mjs';
import { sanitizeDisplayName } from './presence.mjs';

const execFileAsync = promisify(execFile);

export const ORCA_MAX_CONCURRENT_PROCESSES = 4;
export const ORCA_MAX_CONCURRENT_WAITS = 3;
export const ORCA_LIMITER_MAX_QUEUE_SIZE = 64;
export const ORCA_LIMITER_QUEUE_TIMEOUT_MS = 30_000;
export const ORCA_AGENT_LIST_CACHE_TTL_MS = 12_000;
const ORCA_SESSION_PREFIX = 'orca_session_id:';
const RAW_UUID_RE = /^[0-9a-f][0-9a-f-]{7,63}$/i;
export const VALID_ORCA_REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * 清理 Orca CLI 原始错误消息：剥离 `Command failed:` 命令行回显与本机绝对路径，
 * 防止敏感本机路径落盘到仓库文件（如 `canvas/changes.json`）或返回给前端。
 */
export function sanitizeOrcaCliErrorMessage(raw, maxLen = 160) {
  if (typeof raw !== 'string') return '';
  const cleanedLines = raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !/^Command failed:/i.test(line));
  const joined = cleanedLines.join(' ');
  if (!joined) return '';
  const redacted = joined
    .replace(/\bid:[^\s"']+::(?:\/|[A-Za-z]:\\)[^\s"']+/g, '[worktree]')
    .replace(/(?:^|[\s"'(=:,])(?:\/(?:Users|home|var|tmp|private|opt|etc|Volumes|mnt|root|srv|Library|Applications)\/[^\s"'(),;:]+)/g, match => {
      const prefix = /^[\s"'(=:,]/.test(match) ? match[0] : '';
      return `${prefix}[path]`;
    })
    .replace(/(?:^|[\s"'(=:,])[A-Za-z]:\\[^\s"'(),;:]+/g, match => {
      const prefix = /^[\s"'(=:,]/.test(match) ? match[0] : '';
      return `${prefix}[path]`;
    });
  return sanitizeDisplayName(redacted, maxLen) || '';
}

export function normalizeOrcaSessionId(rawId) {
  if (typeof rawId !== 'string') return null;
  const trimmed = rawId.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith(ORCA_SESSION_PREFIX)) {
    const bare = trimmed.slice(ORCA_SESSION_PREFIX.length);
    return RAW_UUID_RE.test(bare) ? `${ORCA_SESSION_PREFIX}${bare}` : null;
  }
  return RAW_UUID_RE.test(trimmed) ? `${ORCA_SESSION_PREFIX}${trimmed}` : null;
}

export function bareOrcaSessionId(sessionId) {
  if (typeof sessionId !== 'string') return null;
  const trimmed = sessionId.trim();
  if (!trimmed) return null;
  const bare = trimmed.startsWith(ORCA_SESSION_PREFIX)
    ? trimmed.slice(ORCA_SESSION_PREFIX.length)
    : trimmed;
  return VALID_ORCA_REQUEST_ID_RE.test(bare) ? bare : null;
}

export function tryParseOrcaJson(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    const lines = text.trim().split(/\r?\n/).reverse();
    for (const line of lines) {
      try {
        return JSON.parse(line);
      } catch { /* 尝试下一行 */ }
    }
    return null;
  }
}

/**
 * 创建 Orca 子进程并发上限控制信号量（默认上限 4，带队列上限与排队超时，防止子进程风暴与交互饿死）。
 */
export function createConcurrencyLimiter(
  maxConcurrent = ORCA_MAX_CONCURRENT_PROCESSES,
  {
    maxQueueSize = ORCA_LIMITER_MAX_QUEUE_SIZE,
    queueTimeoutMs = ORCA_LIMITER_QUEUE_TIMEOUT_MS,
  } = {},
) {
  const limit = Number.isInteger(maxConcurrent) && maxConcurrent > 0 ? maxConcurrent : ORCA_MAX_CONCURRENT_PROCESSES;
  const normalizedMaxQueue = Number.isInteger(maxQueueSize) && maxQueueSize >= 0 ? maxQueueSize : ORCA_LIMITER_MAX_QUEUE_SIZE;
  const defaultQueueTimeoutMs = Number.isFinite(queueTimeoutMs) && queueTimeoutMs >= 0 ? queueTimeoutMs : ORCA_LIMITER_QUEUE_TIMEOUT_MS;
  let active = 0;
  let peak = 0;
  const queue = [];

  function drain() {
    while (active < limit && queue.length > 0) {
      const next = queue.shift();
      next.cleanup();
      active += 1;
      if (active > peak) peak = active;
      next.run();
    }
  }

  return {
    limit,
    stats() {
      return { active, queued: queue.length, peak, limit };
    },
    run(fn, { signal = null, queueTimeoutMs: callQueueTimeoutMs = defaultQueueTimeoutMs } = {}) {
      if (signal?.aborted) {
        return Promise.reject(Object.assign(new Error('操作已取消'), { name: 'AbortError', code: 'ABORT_ERR' }));
      }
      if (active >= limit && normalizedMaxQueue > 0 && queue.length >= normalizedMaxQueue) {
        return Promise.reject(Object.assign(new Error('Orca CLI 并发队列已满，请稍后重试'), { code: 'ORCA_QUEUE_FULL' }));
      }
      return new Promise((resolve, reject) => {
        let settled = false;
        let timeoutTimer = null;
        let onAbort = null;

        const cleanup = () => {
          if (timeoutTimer) {
            clearTimeout(timeoutTimer);
            timeoutTimer = null;
          }
          if (signal && onAbort) {
            signal.removeEventListener('abort', onAbort);
            onAbort = null;
          }
        };

        const entry = {
          cleanup,
          run: () => {
            if (settled) {
              active -= 1;
              drain();
              return;
            }
            if (signal?.aborted) {
              settled = true;
              active -= 1;
              drain();
              reject(Object.assign(new Error('操作已取消'), { name: 'AbortError', code: 'ABORT_ERR' }));
              return;
            }
            Promise.resolve()
              .then(fn)
              .then(resolve, reject)
              .finally(() => {
                active -= 1;
                drain();
              });
          },
        };

        if (signal) {
          onAbort = () => {
            const idx = queue.indexOf(entry);
            if (idx >= 0) {
              queue.splice(idx, 1);
              settled = true;
              cleanup();
              reject(Object.assign(new Error('操作已取消'), { name: 'AbortError', code: 'ABORT_ERR' }));
            }
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }

        queue.push(entry);
        drain();

        // 若仍滞留在队列中且设置了排队超时，则定时清理并拒绝，避免调用方无限期挂起
        const effectiveTimeout = Number.isFinite(callQueueTimeoutMs) && callQueueTimeoutMs > 0 ? callQueueTimeoutMs : 0;
        if (effectiveTimeout > 0 && queue.includes(entry)) {
          timeoutTimer = setTimeout(() => {
            const idx = queue.indexOf(entry);
            if (idx >= 0) {
              queue.splice(idx, 1);
              settled = true;
              cleanup();
              reject(Object.assign(new Error('等待 Orca CLI 并发槽位超时'), { code: 'ORCA_QUEUE_TIMEOUT' }));
            }
          }, effectiveTimeout);
          timeoutTimer.unref?.();
        }
      });
    },
  };
}

/**
 * 从 Orca worktree 对象或 worktreeId 字符串中提取文件系统路径部分。
 * 支持：`id:<repoId>::<rawPath>`、`<repoId>::<rawPath>`、`path:<rawPath>` 以及 worktree 对象的 `.path` / `.git.path`。
 */
export function extractWorktreePath(worktreeOrId) {
  if (!worktreeOrId) return null;
  if (isObject(worktreeOrId)) {
    const direct = worktreeOrId.path ?? worktreeOrId.git?.path ?? worktreeOrId.dir ?? worktreeOrId.root;
    if (typeof direct === 'string' && direct.trim()) return direct.trim();
    return extractWorktreePath(worktreeOrId.worktreeId ?? worktreeOrId.id ?? null);
  }
  if (typeof worktreeOrId !== 'string') return null;
  let raw = worktreeOrId.trim();
  if (!raw) return null;
  if (raw.startsWith('id:')) raw = raw.slice(3);
  if (raw.startsWith('path:')) {
    const p = raw.slice(5).trim();
    return p || null;
  }
  if (raw.startsWith('folder:')) return null;
  const sepIdx = raw.indexOf('::');
  if (sepIdx >= 0) {
    const tail = raw.slice(sepIdx + 2).trim();
    return tail || null;
  }
  return path.isAbsolute(raw) ? raw : null;
}

/**
 * 将 Orca worktree 条目或 ID 规范化为可传给 `--worktree` 的精确选择器（`id:<repoId>::<rawPath>` 或 `folder:<id>`）。
 */
export function formatOrcaWorktreeSelector(worktreeOrId) {
  const rawId = isObject(worktreeOrId)
    ? (worktreeOrId.worktreeId ?? worktreeOrId.id ?? null)
    : worktreeOrId;
  if (typeof rawId !== 'string') return null;
  const trimmed = rawId.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('id:') || trimmed.startsWith('folder:') || trimmed.startsWith('identity:')) {
    return trimmed;
  }
  if (trimmed.includes('::')) {
    return `id:${trimmed}`;
  }
  return trimmed;
}

export async function safeRealpath(targetPath, realpathImpl = realpath) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return null;
  const resolved = path.resolve(targetPath.trim());
  try {
    return await realpathImpl(resolved);
  } catch {
    return resolved;
  }
}

export function extractWorktreeList(payload) {
  if (!isObject(payload)) return [];
  const root = isObject(payload.result) ? payload.result : payload;
  const list = [];
  if (Array.isArray(root.worktrees)) list.push(...root.worktrees);
  if (Array.isArray(root.folders)) list.push(...root.folders);
  if (Array.isArray(payload)) list.push(...payload);
  return list.filter(isObject);
}

export function extractAgentList(payload) {
  if (!isObject(payload)) return [];
  const root = isObject(payload.result) ? payload.result : payload;
  if (Array.isArray(root.agents)) return root.agents.filter(isObject);
  if (Array.isArray(payload)) return payload.filter(isObject);
  return [];
}

/**
 * 通过 `realpath` 归一化比对 Orca 工作区列表与画布 `projectDir`，返回精确的 Orca `worktreeId` 与 `--worktree` 选择器。
 * 同时供 #129 与后续 #101（`orca agent launch --worktree`）直接复用。
 */
export async function resolveOrcaWorktree({
  projectDir,
  execFileImpl = execFileAsync,
  orcaBin = 'orca',
  environment = null,
  timeoutMs = 8000,
  realpathImpl = realpath,
  worktrees = null,
  homeDir = homedir(),
} = {}) {
  const projectReal = await safeRealpath(projectDir, realpathImpl);
  if (!projectReal) {
    return { ok: false, reason: 'invalid_project_dir', message: '项目路径无效' };
  }
  const homeReal = homeDir ? await safeRealpath(homeDir, realpathImpl) : null;

  let items = Array.isArray(worktrees) ? worktrees : null;
  if (!items) {
    const args = ['worktree', 'list', '--json'];
    if (environment) args.push('--environment', environment);
    try {
      const safeCwd = resolveSafeCwd(projectReal, homeDir);
      const { stdout } = await execFileImpl(orcaBin, args, {
        timeout: timeoutMs,
        ...(safeCwd ? { cwd: safeCwd } : {}),
      });
      const parsed = tryParseOrcaJson(stdout);
      if (!parsed || parsed.ok === false) {
        return {
          ok: false,
          reason: 'worktree_list_failed',
          message: parsed?.error?.message ?? parsed?.message ?? '无法读取 Orca 工作区列表',
        };
      }
      items = extractWorktreeList(parsed);
    } catch (error) {
      return {
        ok: false,
        reason: error?.code === 'ENOENT' ? 'channel_unavailable' : 'worktree_list_failed',
        message: error?.code === 'ENOENT' ? '未检测到 Orca CLI' : (error?.message || '读取 Orca 工作区列表失败'),
      };
    }
  }

  let bestParent = null;
  for (const wt of items) {
    const rawPath = extractWorktreePath(wt);
    if (!rawPath) continue;
    const wtReal = await safeRealpath(rawPath, realpathImpl);
    if (!wtReal) continue;
    if (wtReal === projectReal) {
      const rawId = wt.id ?? wt.worktreeId ?? null;
      const selector = formatOrcaWorktreeSelector(wt);
      return {
        ok: true,
        worktreeId: rawId,
        selector,
        rawPath,
        realPath: wtReal,
        worktree: wt,
      };
    }
    // 向上匹配父工作区时严格排除文件系统根目录与当前用户家目录（防止误把未挂载项目匹配到 ~ 或 /）
    if (path.parse(wtReal).root === wtReal) continue;
    if (homeReal && wtReal === homeReal) continue;
    if (within(wtReal, projectReal)) {
      if (!bestParent || wtReal.length > bestParent.realPath.length) {
        bestParent = {
          ok: true,
          worktreeId: wt.id ?? wt.worktreeId ?? null,
          selector: formatOrcaWorktreeSelector(wt),
          rawPath,
          realPath: wtReal,
          worktree: wt,
        };
      }
    }
  }

  if (bestParent) {
    return bestParent;
  }

  return {
    ok: false,
    reason: 'worktree_not_found',
    message: '未在 Orca 工作区列表中找到与当前项目匹配的目录',
    realPath: projectReal,
  };
}

const NESTED_CANVAS_CACHE_TTL_MS = 10_000;
const nestedCanvasManifestCache = new Map();

export function extractSessionCwd(item) {
  if (!isObject(item)) return null;
  for (const candidate of [item.cwd, item.workingDirectory, item.workingDir]) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed && path.isAbsolute(trimmed)) return trimmed;
    }
  }
  return null;
}

async function hasCanvasManifestCached(dir, { lstatImpl = lstat, nowFn = () => Date.now(), useCache = true } = {}) {
  const now = nowFn();
  if (useCache) {
    const cached = nestedCanvasManifestCache.get(dir);
    if (cached && (now - cached.at) < NESTED_CANVAS_CACHE_TTL_MS) return cached.exists;
  }
  const exists = await lstatImpl(path.join(dir, 'canvas', 'canvas.json')).then(s => s.isFile()).catch(() => false);
  if (useCache) {
    if (nestedCanvasManifestCache.size > 512) nestedCanvasManifestCache.clear();
    nestedCanvasManifestCache.set(dir, { exists, at: now });
  }
  return exists;
}

async function hasNestedCanvasBetween(projectReal, targetReal, { lstatImpl = lstat, hasCanvasManifestImpl = null, nowFn = () => Date.now() } = {}) {
  let curr = targetReal;
  const useCache = lstatImpl === lstat && !hasCanvasManifestImpl;
  for (let depth = 0; depth < 64 && curr && curr !== projectReal; depth += 1) {
    const exists = hasCanvasManifestImpl
      ? Boolean(await hasCanvasManifestImpl(curr))
      : await hasCanvasManifestCached(curr, { lstatImpl, nowFn, useCache });
    if (exists) return true;
    const parent = path.dirname(curr);
    if (!parent || parent === curr || !within(projectReal, parent)) break;
    curr = parent;
  }
  return false;
}

/**
 * 使用 `realpath` 归一化筛选属于当前项目（含子仓目录）的 Orca 会话列表。
 */
export async function matchProjectOrcaSessions({
  projectDir,
  agents = [],
  worktrees = [],
  includeSubdirs = true,
  includeTerminals = false,
  realpathImpl = realpath,
  lstatImpl = lstat,
  hasCanvasManifestImpl = null,
  nowFn = () => Date.now(),
} = {}) {
  const projectReal = await safeRealpath(projectDir, realpathImpl);
  if (!projectReal) return [];

  const worktreePathById = new Map();
  for (const wt of worktrees ?? []) {
    if (!isObject(wt)) continue;
    const rawPath = extractWorktreePath(wt);
    if (!rawPath) continue;
    const id = wt.id ?? wt.worktreeId;
    if (typeof id === 'string' && id.trim()) {
      worktreePathById.set(id.trim(), rawPath);
      const sel = formatOrcaWorktreeSelector(id.trim());
      if (sel) worktreePathById.set(sel, rawPath);
    }
  }

  const realCache = new Map();
  async function resolveCachedReal(rawPath) {
    if (!rawPath) return null;
    if (realCache.has(rawPath)) return realCache.get(rawPath);
    const resolved = await safeRealpath(rawPath, realpathImpl);
    realCache.set(rawPath, resolved);
    return resolved;
  }

  const matched = [];
  for (const item of agents ?? []) {
    if (!isObject(item)) continue;
    const kind = String(item.kind ?? item.type ?? 'chat').toLowerCase();
    if (!includeTerminals && (kind === 'terminal' || item.isTerminal === true)) continue;
    const sessionId = normalizeOrcaSessionId(item.orcaSessionId ?? item.sessionId ?? item.id);
    if (!sessionId) continue;

    const wtId = typeof item.worktreeId === 'string' ? item.worktreeId.trim() : '';
    const rawPath = extractSessionCwd(item)
      ?? extractWorktreePath(item)
      ?? (wtId ? worktreePathById.get(wtId) ?? worktreePathById.get(formatOrcaWorktreeSelector(wtId)) : null);
    if (!rawPath) continue;
    const wtReal = await resolveCachedReal(rawPath);
    if (!wtReal) continue;

    const exact = wtReal === projectReal;
    const isSubdir = includeSubdirs && !exact && within(projectReal, wtReal);
    if (!exact && !isSubdir) continue;
    if (isSubdir && await hasNestedCanvasBetween(projectReal, wtReal, { lstatImpl, hasCanvasManifestImpl, nowFn })) continue;

    matched.push({
      sessionId,
      kind,
      provider: sanitizeDisplayName(item.agent ?? item.provider ?? item.agentType ?? '', 40) || null,
      title: sanitizeDisplayName(item.title ?? '', 60) || null,
      state: typeof item.state === 'string' ? item.state.trim().toLowerCase() : null,
      worktreeId: wtId || null,
      worktreeSelector: formatOrcaWorktreeSelector(wtId),
      rawPath,
      realPath: wtReal,
      relativePath: exact ? '.' : path.relative(projectReal, wtReal),
      lastAssistantMessage: typeof item.lastAssistantMessage === 'string' ? item.lastAssistantMessage : null,
      updatedAt: item.updatedAt ?? null,
    });
  }

  return matched;
}

/**
 * 10–15s 共享缓存的 `orca agent list --json` 封装，面板刷新与标题同步共用同一份缓存，避免子进程风暴。
 */
export function createOrcaListCache({
  ttlMs = ORCA_AGENT_LIST_CACHE_TTL_MS,
  nowFn = () => Date.now(),
} = {}) {
  const entries = new Map();
  return {
    async get(key, fetcher, { force = false } = {}) {
      const now = nowFn();
      const existing = entries.get(key);
      if (!force && existing?.data && (now - existing.fetchedAt) < ttlMs) {
        return existing.data;
      }
      if (existing?.inFlight) {
        return existing.inFlight;
      }
      const inFlight = Promise.resolve()
        .then(fetcher)
        .then(data => {
          entries.set(key, {
            data: data?.ok ? data : (existing?.data ?? data),
            fetchedAt: data?.ok ? nowFn() : (existing?.fetchedAt ?? 0),
            inFlight: null,
          });
          return data;
        })
        .catch(error => {
          entries.set(key, {
            data: existing?.data ?? null,
            fetchedAt: existing?.fetchedAt ?? 0,
            inFlight: null,
          });
          throw error;
        });
      entries.set(key, {
        data: existing?.data ?? null,
        fetchedAt: existing?.fetchedAt ?? 0,
        inFlight,
      });
      return inFlight;
    },
    clear() {
      entries.clear();
    },
  };
}

/**
 * 解析 `orca agent wait <requestId> --json` 的输出结果。
 */
export function parseOrcaWaitOutput({ stdout = '', stderr = '', error = null } = {}) {
  const parsed = tryParseOrcaJson(stdout) ?? tryParseOrcaJson(error?.stdout) ?? tryParseOrcaJson(stderr) ?? tryParseOrcaJson(error?.stderr);
  const root = parsed && isObject(parsed.result) ? parsed.result : parsed;
  const rawState = root?.state ?? root?.status ?? parsed?.state ?? parsed?.status ?? null;
  const state = typeof rawState === 'string' && rawState.trim() ? rawState.trim().toLowerCase() : null;
  const rawOutcome = root?.outcome ?? root?.turnOutcome ?? parsed?.outcome ?? null;
  const outcome = typeof rawOutcome === 'string' && rawOutcome.trim() ? rawOutcome.trim().toLowerCase() : null;
  const exitCode = typeof error?.code === 'number' ? error.code : null;
  const rawErrText = `${stderr || ''}\n${error?.stderr || ''}\n${error?.message || ''}`;
  const isCliUsageError = /\b(usage:|unknown option|unknown flag|unrecognized option|unexpected argument|missing required|invalid.*(argument|option|flag|value))\b/i.test(rawErrText)
    || ['invalid_argument', 'invalid_option', 'usage_error', 'bad_request'].includes(String(parsed?.error?.code ?? parsed?.code ?? '').toLowerCase());
  const isProcessTimeout = Boolean(error?.killed || error?.signal === 'SIGTERM' || error?.code === 'ETIMEDOUT');

  if (state === 'timed_out' || state === 'timeout' || isProcessTimeout || (exitCode === 2 && !isCliUsageError)) {
    return { ok: false, state: 'timed_out', outcome: null, raw: parsed };
  }
  if (state === 'refused' || state === 'fenced' || state === 'unproven') {
    const rawMsg = root?.message ?? parsed?.error?.message ?? parsed?.message ?? null;
    return {
      ok: false,
      state,
      outcome,
      message: rawMsg ? (sanitizeOrcaCliErrorMessage(rawMsg, 160) || null) : null,
      raw: parsed,
    };
  }
  if (parsed && parsed.ok !== false && state === 'done') {
    const succeeded = !outcome || outcome === 'success' || outcome === 'ok' || outcome === 'completed';
    const rawMsg = root?.message ?? parsed?.error?.message ?? null;
    return {
      ok: succeeded,
      state: 'done',
      outcome: outcome ?? (succeeded ? 'success' : 'failed'),
      message: rawMsg ? (sanitizeOrcaCliErrorMessage(rawMsg, 160) || null) : null,
      raw: parsed,
    };
  }
  if (parsed && parsed.ok !== false && state === 'shared') {
    const succeeded = !outcome || outcome === 'success' || outcome === 'ok' || outcome === 'completed';
    return {
      ok: succeeded,
      state: 'shared',
      outcome: outcome ?? (succeeded ? 'success' : 'failed'),
      raw: parsed,
    };
  }
  if (error) {
    const rawMsg = parsed?.error?.message ?? parsed?.message ?? error.message ?? '';
    return {
      ok: false,
      state: isCliUsageError ? 'error' : (state || 'error'),
      outcome: null,
      message: sanitizeOrcaCliErrorMessage(rawMsg, 160) || '等待 Orca 会话响应失败',
      raw: parsed,
    };
  }
  return {
    ok: false,
    state: state || 'unproven',
    outcome,
    message: parsed ? (sanitizeOrcaCliErrorMessage(root?.message ?? parsed?.error?.message ?? parsed?.message ?? '', 160) || null) : '无法解析 Orca 等待结果',
    raw: parsed,
  };
}

/**
 * 从 `orca agent read --json` 载荷中提取最后一段助手回复文本作为摘要（过滤工具调用与系统噪音）。
 */
export function extractLastAssistantReply(payload, maxLen = 400) {
  if (!isObject(payload)) return '';
  const root = isObject(payload.result) ? payload.result : payload;
  const entries = Array.isArray(root.entries)
    ? root.entries
    : (Array.isArray(root.messages) ? root.messages : []);

  const extractText = entry => {
    if (!entry) return '';
    if (typeof entry === 'string') return entry;
    if (!isObject(entry)) return '';
    for (const key of ['text', 'content', 'message', 'body']) {
      const val = entry[key];
      if (typeof val === 'string' && val.trim()) return val;
      if (Array.isArray(val)) {
        const parts = val
          .map(part => (typeof part === 'string' ? part : (isObject(part) && part.type === 'text' ? part.text : '')))
          .filter(Boolean);
        if (parts.length) return parts.join('\n');
      }
    }
    return '';
  };

  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!isObject(entry)) continue;
    const role = String(entry.role ?? '').trim().toLowerCase();
    const kind = String(entry.kind ?? entry.type ?? '').trim().toLowerCase();
    if (['tool', 'tool_call', 'tool_use', 'tool_result', 'system', 'thinking', 'reasoning', 'status'].includes(kind)) {
      continue;
    }
    if (role && role !== 'assistant') continue;
    if (!role && kind && !['assistant', 'message', 'text', 'reply', 'output'].includes(kind)) continue;
    const text = extractText(entry).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (text) {
      return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
    }
  }

  const fallback = typeof root.lastAssistantMessage === 'string'
    ? root.lastAssistantMessage.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
    : '';
  return fallback.length > maxLen ? `${fallback.slice(0, maxLen - 1)}…` : fallback;
}

/**
 * 构建带并发上限（交互通道 ≤ 4 + 长 wait 独立通道 ≤ 3）与共享列表缓存（10–15s）的 Orca CLI 操作集，供 host-wakeup 与 #101 复用。
 */
export function createOrcaCliOps({
  execFileImpl = execFileAsync,
  orcaBin = 'orca',
  timeoutMs = 8000,
  maxConcurrent = ORCA_MAX_CONCURRENT_PROCESSES,
  maxConcurrentWaits = ORCA_MAX_CONCURRENT_WAITS,
  maxQueueSize = ORCA_LIMITER_MAX_QUEUE_SIZE,
  queueTimeoutMs = ORCA_LIMITER_QUEUE_TIMEOUT_MS,
  maxWaitQueueSize = ORCA_LIMITER_MAX_QUEUE_SIZE,
  waitQueueTimeoutMs = 0,
  listCacheTtlMs = ORCA_AGENT_LIST_CACHE_TTL_MS,
  realpathImpl = realpath,
  nowFn = () => Date.now(),
} = {}) {
  const limiter = createConcurrencyLimiter(maxConcurrent, { maxQueueSize, queueTimeoutMs });
  const waitLimiter = createConcurrencyLimiter(maxConcurrentWaits, {
    maxQueueSize: maxWaitQueueSize,
    queueTimeoutMs: waitQueueTimeoutMs,
  });
  const listCache = createOrcaListCache({ ttlMs: listCacheTtlMs, nowFn });

  const withSafeCwd = (options = {}) => {
    const { cwd: _ignored, ...rest } = options;
    const cwd = resolveSafeCwd(options.cwd);
    return cwd ? { ...rest, cwd } : rest;
  };
  const runExec = (args, options = {}) => limiter.run(
    () => execFileImpl(orcaBin, args, withSafeCwd(options)),
    { signal: options.signal ?? null },
  );
  const runWaitExec = (args, options = {}) => waitLimiter.run(
    () => execFileImpl(orcaBin, args, withSafeCwd(options)),
    { signal: options.signal ?? null },
  );

  async function listSessions({ environment = null, force = false } = {}) {
    const cacheKey = `agents:${environment ?? 'default'}`;
    return listCache.get(cacheKey, async () => {
      const args = ['agent', 'list', '--json', ...(environment ? ['--environment', environment] : [])];
      try {
        const { stdout } = await runExec(args, { timeout: timeoutMs });
        const data = tryParseOrcaJson(stdout);
        if (!data || data.ok === false) return { ok: false, agents: [], raw: data };
        return { ok: true, agents: extractAgentList(data), raw: data };
      } catch {
        return { ok: false, agents: [], raw: null };
      }
    }, { force });
  }

  async function listWorktrees({ environment = null, force = false } = {}) {
    const cacheKey = `worktrees:${environment ?? 'default'}`;
    return listCache.get(cacheKey, async () => {
      const args = ['worktree', 'list', '--json', ...(environment ? ['--environment', environment] : [])];
      try {
        const { stdout } = await runExec(args, { timeout: timeoutMs });
        const data = tryParseOrcaJson(stdout);
        if (!data || data.ok === false) return { ok: false, worktrees: [], raw: data };
        return { ok: true, worktrees: extractWorktreeList(data), raw: data };
      } catch {
        return { ok: false, worktrees: [], raw: null };
      }
    }, { force });
  }

  return {
    limiter,
    waitLimiter,
    listCache,
    runExec,
    runWaitExec,
    listSessions,
    listWorktrees,
    async resolveWorktree({ projectDir, environment = null, force = false } = {}) {
      const wtRes = await listWorktrees({ environment, force });
      return resolveOrcaWorktree({
        projectDir,
        environment,
        timeoutMs,
        realpathImpl,
        worktrees: wtRes.ok ? wtRes.worktrees : undefined,
        execFileImpl: (bin, args, opts) => limiter.run(() => execFileImpl(bin, args, withSafeCwd(opts))),
        orcaBin,
      });
    },
    async listProjectSessions({ projectDir, environment = null, includeSubdirs = true, includeTerminals = false, force = false } = {}) {
      const [agentRes, wtRes] = await Promise.all([
        listSessions({ environment, force }),
        listWorktrees({ environment, force }),
      ]);
      if (!agentRes.ok) return { ok: false, sessions: [] };
      const sessions = await matchProjectOrcaSessions({
        projectDir,
        agents: agentRes.agents,
        worktrees: wtRes.ok ? wtRes.worktrees : [],
        includeSubdirs,
        includeTerminals,
        realpathImpl,
      });
      return { ok: true, sessions };
    },
    async waitForRequest({ requestId, timeoutSec = 600, environment = null, signal = null } = {}) {
      const cleanRequestId = typeof requestId === 'string' ? requestId.trim() : '';
      if (!VALID_ORCA_REQUEST_ID_RE.test(cleanRequestId)) {
        return { ok: false, state: 'error', outcome: null, message: '请求 ID 格式无效', raw: null };
      }
      const clampedSec = Math.max(1, Math.min(600, Math.floor(Number(timeoutSec) || 600)));
      const args = ['agent', 'wait', cleanRequestId, '--timeout', String(clampedSec), '--json'];
      if (environment) args.push('--environment', environment);
      try {
        const { stdout, stderr } = await runWaitExec(args, {
          timeout: (clampedSec + 15) * 1000,
          ...(signal ? { signal } : {}),
        });
        return parseOrcaWaitOutput({ stdout, stderr });
      } catch (error) {
        if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') throw error;
        return parseOrcaWaitOutput({ error });
      }
    },
    async readSession({ sessionId, limit = 20, environment = null, signal = null } = {}) {
      const cleanSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
      if (!VALID_ORCA_REQUEST_ID_RE.test(cleanSessionId)) {
        return { ok: false, reply: '', error: new Error('会话 ID 格式无效') };
      }
      const clampedLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
      const args = ['agent', 'read', cleanSessionId, '--limit', String(clampedLimit), '--json'];
      if (environment) args.push('--environment', environment);
      try {
        const { stdout } = await runExec(args, { timeout: timeoutMs, ...(signal ? { signal } : {}) });
        const parsed = tryParseOrcaJson(stdout);
        if (!parsed || parsed.ok === false) {
          return { ok: false, reply: '', raw: parsed };
        }
        return { ok: true, reply: extractLastAssistantReply(parsed), raw: parsed };
      } catch (error) {
        if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') throw error;
        return { ok: false, reply: '', error };
      }
    },
  };
}

