// @ts-check
import { formatErrorMessage } from '@miyoo/schema/errors';

export const GITHUB_REPO = 'zhoujieh/miyoo-canvas';
export const GITHUB_RELEASE_URL = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
export const GITHUB_REPO_GIT_URL = `https://github.com/${GITHUB_REPO}.git`;
export const PLUGIN_ID = 'miyoo-canvas';
export const DEFAULT_PLUGIN_KEY = `zhoujieh.${PLUGIN_ID}`;
export const LEGACY_PLUGIN_ID = 'miyoo-ux-canvas';
export const LEGACY_DEFAULT_PLUGIN_KEY = `zhoujieh.${LEGACY_PLUGIN_ID}`;
export const REMOTE_CHECK_INTERVAL_MS = 3 * 60 * 60 * 1000;
export const REMOTE_CHECK_TIMEOUT_MS = 8000;
export const RECEIPT_RUNNING_TIMEOUT_MS = 3 * 60 * 1000;
export const RECEIPT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * @typedef {{
 *   major: number,
 *   minor: number,
 *   patch: number,
 *   prerelease: string[],
 *   version: string,
 * }} ParsedSemver
 */

/**
 * @param {unknown} pluginKey
 * @returns {boolean}
 */
export function isLegacyPluginKey(pluginKey) {
  if (typeof pluginKey !== 'string') return false;
  const trimmed = pluginKey.trim();
  return trimmed === LEGACY_PLUGIN_ID
    || trimmed === LEGACY_DEFAULT_PLUGIN_KEY
    || trimmed.endsWith(`.${LEGACY_PLUGIN_ID}`);
}

/**
 * @param {string} [pluginKey]
 * @returns {string}
 */
function legacyMigrationCommand(pluginKey = LEGACY_DEFAULT_PLUGIN_KEY) {
  const legacyKey = typeof pluginKey === 'string' && pluginKey.trim() ? pluginKey.trim() : LEGACY_DEFAULT_PLUGIN_KEY;
  return legacyKey.startsWith('local.')
    ? `orca plugin remove ${legacyKey}`
    : `orca plugin install ${GITHUB_REPO} && orca plugin remove ${legacyKey}`;
}

/**
 * @param {string} [pluginKey]
 * @returns {string}
 */
export function formatLegacyPluginMigrationMessage(pluginKey = LEGACY_DEFAULT_PLUGIN_KEY) {
  const legacyKey = typeof pluginKey === 'string' && pluginKey.trim() ? pluginKey.trim() : LEGACY_DEFAULT_PLUGIN_KEY;
  const cmd = legacyMigrationCommand(legacyKey);
  const action = legacyKey.startsWith('local.')
    ? `请从更名后的本地仓库目录重新安装插件，并执行：${cmd}`
    : `请执行以下命令切换到新插件 ID：${cmd}（如遇授权提示，确认后按提示追加 --approve）`;
  return `检测到旧版插件 ID（${legacyKey}），插件已更名为 ${PLUGIN_ID}（仓库 ${GITHUB_REPO}），已有 ~/.miyoo/projects/ 项目数据不受影响。${action}`;
}

/**
 * @param {string} pluginKey
 * @param {{ fromVersion?: string | null, targetVersion?: string | null }} [options]
 */
export function buildLegacyPluginMigrationReceipt(pluginKey, { fromVersion = null, targetVersion = null } = {}) {
  const legacyKey = typeof pluginKey === 'string' && pluginKey.trim() ? pluginKey.trim() : LEGACY_DEFAULT_PLUGIN_KEY;
  return {
    ok: false,
    status: 'failed',
    code: 'plugin_renamed',
    pluginKey: legacyKey,
    fromVersion,
    targetVersion,
    migrationCommand: legacyMigrationCommand(legacyKey),
    message: formatLegacyPluginMigrationMessage(legacyKey),
    finishedAt: Date.now(),
  };
}

/**
 * @param {{ pluginKey?: string, isDev?: boolean, fromVersion?: string | null, targetVersion?: string | null }} [options]
 */
export function resolveUpdatePrecheck({ pluginKey = '', isDev = false, fromVersion = null, targetVersion = null } = {}) {
  if (isDev) {
    return {
      ok: false,
      status: 'dev_plugin',
      isDev: true,
      pluginKey,
      message: '当前为开发态插件（isDev），请直接在源码工作区拉取并构建，不支持一键自更新。',
    };
  }
  if (isLegacyPluginKey(pluginKey)) {
    return buildLegacyPluginMigrationReceipt(pluginKey, { fromVersion, targetVersion });
  }
  return null;
}

const SEMVER_RE = /^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;

/**
 * 解析标准 SemVer 字符串（允许可选 `v`/`V` 前缀）。
 * @param {unknown} input
 * @returns {ParsedSemver | null}
 */
export function parseSemver(input) {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const prerelease = match[4] ? match[4].split('.').filter(Boolean) : [];
  return {
    major,
    minor,
    patch,
    prerelease,
    version: `${major}.${minor}.${patch}${prerelease.length ? `-${prerelease.join('.')}` : ''}`,
  };
}

/**
 * 按 SemVer 规则比较两个版本号：a > b 返回 1，a < b 返回 -1，相等返回 0。
 * @param {string | ParsedSemver | null | undefined} a
 * @param {string | ParsedSemver | null | undefined} b
 * @returns {number}
 */
export function compareSemver(a, b) {
  const pa = typeof a === 'string' ? parseSemver(a) : a;
  const pb = typeof b === 'string' ? parseSemver(b) : b;
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;

  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  const preA = pa.prerelease;
  const preB = pb.prerelease;
  if (preA.length === 0 && preB.length === 0) return 0;
  if (preA.length === 0) return 1;
  if (preB.length === 0) return -1;

  const len = Math.max(preA.length, preB.length);
  for (let i = 0; i < len; i++) {
    const idA = preA[i];
    const idB = preB[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    const numA = /^\d+$/.test(idA) ? Number(idA) : null;
    const numB = /^\d+$/.test(idB) ? Number(idB) : null;
    if (numA !== null && numB !== null) {
      if (numA !== numB) return numA > numB ? 1 : -1;
    } else if (numA !== null) {
      return -1;
    } else if (numB !== null) {
      return 1;
    } else if (idA !== idB) {
      return idA > idB ? 1 : -1;
    }
  }
  return 0;
}

/**
 * 判断远端版本是否严格高于当前已安装版本。
 * @param {unknown} latest
 * @param {unknown} current
 * @returns {boolean}
 */
export function isNewerVersion(latest, current) {
  const parsedLatest = parseSemver(latest);
  const parsedCurrent = parseSemver(current);
  if (!parsedLatest || !parsedCurrent) return false;
  return compareSemver(parsedLatest, parsedCurrent) > 0;
}

/**
 * 解析 GitHub Releases `/releases/latest` 响应体。
 * @param {any} payload
 */
export function parseGithubReleasePayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.draft === true || payload.prerelease === true) return null;
  const rawTag = typeof payload.tag_name === 'string' && payload.tag_name.trim()
    ? payload.tag_name.trim()
    : (typeof payload.name === 'string' ? payload.name.trim() : '');
  const parsed = parseSemver(rawTag);
  if (!parsed) return null;
  const tag = rawTag.startsWith('v') || rawTag.startsWith('V') ? `v${parsed.version}` : `v${parsed.version}`;
  return {
    version: parsed.version,
    tag,
    notes: typeof payload.body === 'string' ? payload.body.trim() : '',
    url: typeof payload.html_url === 'string' && payload.html_url
      ? payload.html_url
      : `https://github.com/${GITHUB_REPO}/releases/tag/${tag}`,
    publishedAt: typeof payload.published_at === 'string' ? payload.published_at : null,
    source: 'github-release',
  };
}

/**
 * 解析 `git ls-remote --tags` 输出并选取最大 SemVer `vX.Y.Z` Tag。
 * @param {unknown} stdout
 */
export function parseLsRemoteTags(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) return null;
  /** @type {{ parsed: ParsedSemver, version: string, tag: string, notes: string, url: string, publishedAt: string | null, source: string } | null} */
  let best = null;
  for (const line of stdout.split(/\r?\n/)) {
    const match = /refs\/tags\/(v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\^\{\})?\s*$/.exec(line.trim());
    if (!match) continue;
    const rawTag = match[1];
    const parsed = parseSemver(rawTag);
    if (!parsed || parsed.prerelease.length > 0) continue;
    if (!best || compareSemver(parsed, best.parsed) > 0) {
      const tag = `v${parsed.version}`;
      best = {
        parsed,
        version: parsed.version,
        tag,
        notes: '',
        url: `https://github.com/${GITHUB_REPO}/releases/tag/${tag}`,
        publishedAt: null,
        source: 'git-tags',
      };
    }
  }
  if (!best) return null;
  const { parsed: _ignored, ...result } = best;
  return result;
}

/**
 * 异步检测远端最新版本：优先请求 GitHub Releases API，失败时回退 `git ls-remote --tags`。
 * 断网、超时或限流时静默降级返回 `{ ok: false }`，绝不抛出异常。
 * @param {{
 *   currentVersion?: string,
 *   fetchImpl?: typeof globalThis.fetch,
 *   execImpl?: (cmd: string, args: string[], opts: Record<string, any>) => Promise<any>,
 *   timeoutMs?: number,
 *   releaseUrl?: string,
 *   gitUrl?: string,
 * }} [options]
 * @returns {Promise<{
 *   ok: boolean,
 *   version?: string,
 *   tag?: string,
 *   notes?: string,
 *   url?: string,
 *   publishedAt?: string | null,
 *   source?: string,
 *   hasUpdate?: boolean,
 *   error?: string,
 *   checkedAt: number,
 * }>}
 */
export async function checkRemoteLatestVersion({
  currentVersion = '0.0.0',
  fetchImpl = globalThis.fetch,
  execImpl = undefined,
  timeoutMs = REMOTE_CHECK_TIMEOUT_MS,
  releaseUrl = GITHUB_RELEASE_URL,
  gitUrl = GITHUB_REPO_GIT_URL,
} = {}) {
  /** @type {string | null} */
  let releaseError = null;
  if (typeof fetchImpl === 'function') {
    try {
      const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined;
      const response = await fetchImpl(releaseUrl, {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `miyoo-canvas-orca-plugin/${currentVersion}`,
        },
        signal,
      });
      if (response?.ok) {
        const data = await response.json();
        const parsed = parseGithubReleasePayload(data);
        if (parsed) {
          return {
            ok: true,
            ...parsed,
            hasUpdate: isNewerVersion(parsed.version, currentVersion),
            checkedAt: Date.now(),
          };
        }
        releaseError = 'invalid_release_payload';
      } else {
        releaseError = `http_${response?.status ?? 'error'}`;
      }
    } catch (error) {
      releaseError = formatErrorMessage(error);
    }
  }

  if (typeof execImpl === 'function') {
    try {
      const res = await execImpl('git', ['ls-remote', '--tags', gitUrl], {
        timeout: timeoutMs,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
      if (res?.ok) {
        const parsed = parseLsRemoteTags(res.stdout);
        if (parsed) {
          return {
            ok: true,
            ...parsed,
            hasUpdate: isNewerVersion(parsed.version, currentVersion),
            checkedAt: Date.now(),
          };
        }
      }
      return {
        ok: false,
        error: res?.stderr || releaseError || 'git_ls_remote_failed',
        checkedAt: Date.now(),
      };
    } catch (error) {
      return {
        ok: false,
        error: formatErrorMessage(error, releaseError ?? 'check_failed'),
        checkedAt: Date.now(),
      };
    }
  }

  return {
    ok: false,
    error: releaseError || 'no_transport',
    checkedAt: Date.now(),
  };
}

/**
 * 格式化 Orca 底栏状态栏项（`statusBar.update`）。
 * @param {{
 *   status?: any,
 *   port?: number,
 *   label?: string,
 *   currentVersion?: string,
 *   latestVersion?: string | null,
 *   hasUpdate?: boolean,
 * }} [options]
 */
export function formatStatusBarState({
  status,
  port,
  label = 'idle',
  currentVersion = '0.0.0',
  latestVersion = null,
  hasUpdate = false,
} = {}) {
  const running = Boolean(status?.ok);
  const ver = status?.version || currentVersion;
  const updateAvailable = Boolean(hasUpdate && latestVersion && isNewerVersion(latestVersion, currentVersion));

  if (running && updateAvailable) {
    return {
      id: 'miyoo-status',
      text: 'MiYoo · 有新版',
      tone: 'accent',
      tooltip: `发现新版本 v${latestVersion}（当前 v${currentVersion}）· 点击查看更新内容或一键更新`,
    };
  }
  if (running) {
    return {
      id: 'miyoo-status',
      text: 'MiYoo',
      tone: 'success',
      tooltip: `MiYoo v${ver} · 运行中（${label}）· 点击查看状态或检查更新`,
    };
  }
  return {
    id: 'miyoo-status',
    text: 'MiYoo',
    tone: 'warning',
    tooltip: updateAvailable
      ? `MiYoo 未运行（端口 ${port}）· 点击打开面板启动（有新版 v${latestVersion}）`
      : `MiYoo 未运行（端口 ${port}）· 点击打开面板启动`,
  };
}

/**
 * 从 `orca plugin list --json` 输出中提取目标插件条目；优先匹配 `preferredKey`，
 * 其次匹配新版 `miyoo-canvas`，未命中时兼容识别旧版 `miyoo-ux-canvas`。
 * @param {unknown} stdout
 * @param {string | { preferredKey?: string | null, pluginId?: string, legacyPluginId?: string | null }} [options]
 * @returns {Record<string, any> | null}
 */
export function parseOrcaPluginList(stdout, options = {}) {
  if (typeof stdout !== 'string' || !stdout.trim()) return null;
  const {
    preferredKey = null,
    pluginId = PLUGIN_ID,
    legacyPluginId = pluginId === PLUGIN_ID ? LEGACY_PLUGIN_ID : null,
  } = typeof options === 'string' ? { pluginId: options } : (options ?? {});
  try {
    const parsed = JSON.parse(stdout);
    const plugins = parsed?.result?.plugins ?? parsed?.plugins;
    if (!Array.isArray(plugins)) return null;
    const trimmedPreferred = typeof preferredKey === 'string' ? preferredKey.trim() : '';
    if (trimmedPreferred) {
      const preferred = plugins.find(item => item?.pluginKey === trimmedPreferred);
      if (preferred) return preferred;
    }
    const exact = plugins.find(item => item?.pluginKey === DEFAULT_PLUGIN_KEY);
    if (exact) return exact;
    const byId = plugins.find(item => typeof item?.pluginKey === 'string' && item.pluginKey.endsWith(`.${pluginId}`));
    if (byId) return byId;
    if (legacyPluginId) {
      const legacyExact = plugins.find(item => item?.pluginKey === LEGACY_DEFAULT_PLUGIN_KEY);
      if (legacyExact) return legacyExact;
      return plugins.find(item => typeof item?.pluginKey === 'string' && item.pluginKey.endsWith(`.${legacyPluginId}`)) ?? null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 收敛并过滤更新回执：超时运行态转为失败，过期或已被更新版本覆盖的历史回执自动隐藏。
 * @param {any} receipt
 * @param {{
 *   currentVersion?: string | null,
 *   hasUpdate?: boolean,
 *   now?: number,
 *   runningTimeoutMs?: number,
 *   maxAgeMs?: number,
 * }} [options]
 * @returns {Record<string, any> | null}
 */
export function normalizeUpdateReceipt(
  receipt,
  {
    currentVersion = null,
    hasUpdate = false,
    now = Date.now(),
    runningTimeoutMs = RECEIPT_RUNNING_TIMEOUT_MS,
    maxAgeMs = RECEIPT_MAX_AGE_MS,
  } = {},
) {
  if (!receipt || typeof receipt !== 'object') return null;
  if (receipt.status === 'running') {
    if (typeof receipt.startedAt === 'number' && now - receipt.startedAt > runningTimeoutMs) {
      return {
        ...receipt,
        status: 'failed',
        code: 'timeout',
        message: '上次更新进程超时或已中断，请重试。',
      };
    }
    return receipt;
  }

  const ts = typeof receipt.finishedAt === 'number'
    ? receipt.finishedAt
    : (typeof receipt.startedAt === 'number' ? receipt.startedAt : null);
  if (typeof ts === 'number' && now - ts > maxAgeMs) {
    return null;
  }

  if (
    receipt.status === 'succeeded' &&
    currentVersion &&
    receipt.fromVersion &&
    currentVersion !== receipt.fromVersion &&
    hasUpdate
  ) {
    return null;
  }

  if (
    receipt.status === 'approval_required' &&
    currentVersion &&
    receipt.targetVersion &&
    !isNewerVersion(receipt.targetVersion, currentVersion)
  ) {
    return null;
  }

  return receipt;
}

/**
 * 解析 `orca plugin update <key> --json` 的执行结果，重点识别 exit 3 授权拦截。
 * @param {{ code?: number, stdout?: string, stderr?: string, pluginKey?: string }} [options]
 */
export function parseOrcaUpdateOutput({ code = 0, stdout = '', stderr = '', pluginKey = DEFAULT_PLUGIN_KEY } = {}) {
  /** @type {any} */
  let json = null;
  const trimmedOut = String(stdout ?? '').trim();
  if (trimmedOut) {
    try {
      json = JSON.parse(trimmedOut);
    } catch {
      const lines = trimmedOut.split(/\r?\n/).reverse();
      for (const line of lines) {
        try {
          json = JSON.parse(line);
          break;
        } catch {
          // continue searching last JSON line
        }
      }
    }
  }

  const errorObj = json?.error ?? null;
  const errorCode = errorObj?.code ?? null;
  const data = errorObj?.data && typeof errorObj.data === 'object' ? errorObj.data : {};

  if (code === 3 || errorCode === 'approval_required' || errorCode === 'approval_stale') {
    const rawCommand = typeof data.command === 'string'
      ? data.command
      : (typeof data.approveCommand === 'string' ? data.approveCommand : '');
    const fpMatch = /--approve\s+(\S+)/.exec(rawCommand) || /--approve\s+(\S+)/.exec(String(stderr ?? ''));
    const fingerprint = typeof data.fingerprint === 'string' && data.fingerprint
      ? data.fingerprint
      : (typeof data.consentFingerprint === 'string' && data.consentFingerprint
        ? data.consentFingerprint
        : (fpMatch ? fpMatch[1] : null));
    const approveCommand = rawCommand || (fingerprint ? `orca plugin update ${pluginKey} --approve ${fingerprint}` : `orca plugin update ${pluginKey}`);
    const capabilities = Array.isArray(data.capabilities)
      ? data.capabilities
      : (Array.isArray(data.grants) ? data.grants : []);
    return {
      ok: false,
      status: 'approval_required',
      code: errorCode || 'approval_required',
      message: errorObj?.message || '插件更新涉及新权限或清单变更，需要人工批准后才能完成更新。',
      approval: {
        fingerprint,
        command: approveCommand,
        capabilities,
      },
      raw: json,
    };
  }

  if (code === 0 && (json?.ok !== false)) {
    return {
      ok: true,
      status: 'succeeded',
      message: '插件已更新到最新版本',
      result: json?.result ?? json,
    };
  }

  return {
    ok: false,
    status: 'failed',
    code: errorCode || `exit_${code}`,
    message: errorObj?.message || String(stderr || trimmedOut || `更新失败 (exit ${code})`).trim(),
    raw: json,
  };
}
