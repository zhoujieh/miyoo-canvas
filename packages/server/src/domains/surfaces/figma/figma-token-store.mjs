// @ts-check
/**
 * Figma Token 安全保险箱：
 * - 优先读 `MIYOO_FIGMA_TOKEN` 环境变量，其次读 `~/.miyoo/figma.json`（0600 权限，防软链）；
 * - 公网评审模式（`serverMode === 'public-review'`）物理短路返回未配置；
 * - 校验接口硬编码请求官方 `https://api.figma.com/v1/me` 防 SSRF；
 * - 永不向调用方或前端回传明文 Token。
 */

import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { miyooHome } from '../../kernel/project-location.mjs';

export const FIGMA_ME_URL = 'https://api.figma.com/v1/me';
export const FIGMA_TOKEN_ENV = 'MIYOO_FIGMA_TOKEN';
export const FIGMA_TOKEN_FILENAME = 'figma.json';
export const FIGMA_VERIFY_TIMEOUT_MS = 8000;
const MAX_TOKEN_FILE_BYTES = 16 * 1024;
const CONTROL_CHAR_RE = /[\r\n\0\t]/;

/**
 * @typedef {{ id: string, handle: string, email: string | null }} FigmaAccount
 * @typedef {{ configured: boolean, source: 'env' | 'file' | 'none', maskedHint: string | null, account: FigmaAccount | null }} FigmaTokenStatus
 */

export class FigmaTokenError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   */
  constructor(status, code, message) {
    super(message);
    this.name = 'FigmaTokenError';
    this.status = status;
    this.code = code;
  }
}

/**
 * 生成脱敏提示文本（例如 `figd_••••abcd`），永不暴露完整明文。
 * @param {string} token
 * @returns {string}
 */
export function maskFigmaToken(token) {
  const trimmed = typeof token === 'string' ? token.trim() : '';
  if (!trimmed) return '';
  if (trimmed.length <= 6) return '••••';
  if (trimmed.startsWith('figd_') && trimmed.length >= 10) {
    return `figd_••••${trimmed.slice(-4)}`;
  }
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

/**
 * 解析 Token 配置文件路径。
 * @param {string} [miyooHomeOverride]
 * @returns {string}
 */
export function resolveFigmaTokenPath(miyooHomeOverride) {
  return path.join(miyooHome(miyooHomeOverride), FIGMA_TOKEN_FILENAME);
}

/**
 * 校验目标路径不是符号链接；不存在时返回 `null`。
 * @param {string} targetPath
 * @returns {Promise<import('node:fs').Stats | null>}
 */
async function lstatNoSymlink(targetPath) {
  /** @type {import('node:fs').Stats} */
  let st;
  try {
    st = await lstat(targetPath);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new FigmaTokenError(400, 'FIGMA_TOKEN_SYMLINK_FORBIDDEN', '安全校验失败：Figma 凭证路径不允许为符号链接');
  }
  return st;
}

/**
 * 归一化账号元数据对象。
 * @param {unknown} raw
 * @returns {FigmaAccount | null}
 */
function normalizeAccount(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = /** @type {Record<string, unknown>} */ (raw);
  const handle = typeof obj.handle === 'string' ? obj.handle.trim() : '';
  const id = obj.id !== undefined && obj.id !== null ? String(obj.id).trim() : '';
  const email = typeof obj.email === 'string' && obj.email.trim() ? obj.email.trim() : null;
  if (!handle && !id && !email) return null;
  return { id, handle, email };
}

/**
 * 从 `~/.miyoo/figma.json` 安全读取已保存的 Token 记录。
 * @param {string} [miyooHomeOverride]
 * @returns {Promise<{ token: string, account: FigmaAccount | null } | null>}
 */
async function readStoredTokenRecord(miyooHomeOverride) {
  const homeDir = miyooHome(miyooHomeOverride);
  await lstatNoSymlink(homeDir);
  const filePath = path.join(homeDir, FIGMA_TOKEN_FILENAME);
  const st = await lstatNoSymlink(filePath);
  if (!st) return null;
  if (!st.isFile()) {
    throw new FigmaTokenError(400, 'FIGMA_TOKEN_INVALID_FILE', 'Figma 凭证文件必须是普通文件');
  }
  if (st.size > MAX_TOKEN_FILE_BYTES) {
    throw new FigmaTokenError(400, 'FIGMA_TOKEN_FILE_TOO_LARGE', 'Figma 凭证文件体积异常');
  }
  let parsed;
  try {
    parsed = JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    throw new FigmaTokenError(400, 'FIGMA_TOKEN_CORRUPTED', 'Figma 凭证文件 JSON 解析失败');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const token = typeof parsed.token === 'string' ? parsed.token.trim() : '';
  if (!token) return null;
  return { token, account: normalizeAccount(parsed.account) };
}

/**
 * 解析当前可用的 Figma Token（供服务端内部调用，公网评审模式物理短路）。
 * @param {{ serverMode?: string, miyooHome?: string, env?: Record<string, string | undefined> }} [options]
 * @returns {Promise<{ token: string | null, source: 'env' | 'file' | 'none', account: FigmaAccount | null }>}
 */
export async function resolveFigmaToken(options = {}) {
  const { serverMode = 'local', miyooHome: miyooHomeOverride, env = process.env } = options;
  if (serverMode === 'public-review') {
    return { token: null, source: 'none', account: null };
  }
  const envToken = typeof env?.[FIGMA_TOKEN_ENV] === 'string' ? env[FIGMA_TOKEN_ENV].trim() : '';
  if (envToken) {
    return { token: envToken, source: 'env', account: null };
  }
  const record = await readStoredTokenRecord(miyooHomeOverride);
  if (!record) {
    return { token: null, source: 'none', account: null };
  }
  return { token: record.token, source: 'file', account: record.account };
}

/**
 * 返回脱敏后的 Token 配置状态（绝不泄露明文）。
 * @param {{ serverMode?: string, miyooHome?: string, env?: Record<string, string | undefined> }} [options]
 * @returns {Promise<FigmaTokenStatus>}
 */
export async function getFigmaTokenStatus(options = {}) {
  if (options.serverMode === 'public-review') {
    return { configured: false, source: 'none', maskedHint: null, account: null };
  }
  const resolved = await resolveFigmaToken(options);
  if (!resolved.token) {
    return { configured: false, source: 'none', maskedHint: null, account: null };
  }
  return {
    configured: true,
    source: resolved.source,
    maskedHint: maskFigmaToken(resolved.token),
    account: resolved.account,
  };
}

/**
 * 向 Figma 官方 `/v1/me` 校验 Token 有效性（固定域名防 SSRF，8s 超时）。
 * @param {string} rawToken
 * @param {{ fetchImpl?: typeof globalThis.fetch, timeoutMs?: number }} [options]
 * @returns {Promise<FigmaAccount>}
 */
export async function verifyFigmaToken(rawToken, options = {}) {
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!token || token.length < 8 || CONTROL_CHAR_RE.test(token)) {
    throw new FigmaTokenError(400, 'FIGMA_TOKEN_INVALID_FORMAT', 'Figma Personal Access Token 格式无效');
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Number.isFinite(options.timeoutMs) && (options.timeoutMs ?? 0) > 0
    ? /** @type {number} */ (options.timeoutMs)
    : FIGMA_VERIFY_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(FIGMA_ME_URL, {
      method: 'GET',
      headers: {
        'X-Figma-Token': token,
        Accept: 'application/json',
      },
      redirect: 'error',
      signal: controller.signal,
    });
    if (res.status === 401 || res.status === 403) {
      throw new FigmaTokenError(401, 'FIGMA_TOKEN_UNAUTHORIZED', 'Figma Token 无效或已过期，请检查后重试');
    }
    if (!res.ok) {
      throw new FigmaTokenError(502, 'FIGMA_VERIFY_FAILED', `Figma 校验接口返回异常状态（HTTP ${res.status}）`);
    }
    const data = await res.json();
    const account = normalizeAccount(data);
    if (!account) {
      throw new FigmaTokenError(502, 'FIGMA_VERIFY_INVALID_PAYLOAD', 'Figma 校验接口返回了无效的账号数据');
    }
    return account;
  } catch (err) {
    if (err instanceof FigmaTokenError) throw err;
    if (err && typeof err === 'object' && 'name' in err && err.name === 'AbortError') {
      throw new FigmaTokenError(504, 'FIGMA_VERIFY_TIMEOUT', '连接 Figma 校验超时，请检查本机网络后重试');
    }
    throw new FigmaTokenError(502, 'FIGMA_VERIFY_NETWORK_ERROR', '无法连接 Figma 官方接口，请检查网络或代理设置');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 原子持久化 Token 到 `~/.miyoo/figma.json`（目录 `0700`，文件 `0600`，拒绝软链）。
 * @param {{ token: string, account?: FigmaAccount | null, miyooHome?: string }} input
 * @returns {Promise<FigmaTokenStatus>}
 */
export async function saveFigmaToken(input) {
  const token = typeof input?.token === 'string' ? input.token.trim() : '';
  if (!token || token.length < 8 || CONTROL_CHAR_RE.test(token)) {
    throw new FigmaTokenError(400, 'FIGMA_TOKEN_INVALID_FORMAT', 'Figma Personal Access Token 格式无效');
  }
  const homeDir = miyooHome(input.miyooHome);
  await lstatNoSymlink(homeDir);
  await mkdir(homeDir, { recursive: true, mode: 0o700 });
  await chmod(homeDir, 0o700);

  const filePath = path.join(homeDir, FIGMA_TOKEN_FILENAME);
  await lstatNoSymlink(filePath);

  const account = normalizeAccount(input.account ?? null);
  const payload = JSON.stringify({
    version: 1,
    token,
    account,
    updatedAt: new Date().toISOString(),
  }, null, 2) + '\n';

  const tmpName = `.${FIGMA_TOKEN_FILENAME}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(homeDir, tmpName);
  try {
    await writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, filePath);
  } catch (err) {
    try {
      await unlink(tmpPath);
    } catch {
      // 临时文件可能尚未创建或已被移动，忽略清理异常。
    }
    throw err;
  }

  return {
    configured: true,
    source: 'file',
    maskedHint: maskFigmaToken(token),
    account,
  };
}

/**
 * 清除 `~/.miyoo/figma.json` 中保存的 Token（存在软链时拒绝操作）。
 * @param {{ miyooHome?: string }} [options]
 * @returns {Promise<{ cleared: boolean }>}
 */
export async function clearFigmaToken(options = {}) {
  const homeDir = miyooHome(options.miyooHome);
  await lstatNoSymlink(homeDir);
  const filePath = path.join(homeDir, FIGMA_TOKEN_FILENAME);
  const st = await lstatNoSymlink(filePath);
  if (!st) return { cleared: false };
  await unlink(filePath);
  return { cleared: true };
}
