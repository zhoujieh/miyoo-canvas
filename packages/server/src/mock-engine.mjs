import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { assertSafeExistingTarget, within } from './project-location.mjs';
import { hasForbiddenMockHeaders, sanitizeRecordedResponse } from './mock-sanitizer.mjs';

export const MOCK_ID_PATTERN = /^[a-z][a-z0-9_-]{1,63}$/;
export const MAX_MOCK_DELAY_MS = 60_000;
const VALID_MODES = new Set(['replace', 'patch', 'fault']);
const VALID_FAULTS = new Set(['delay', 'disconnect', 'http-error', 'business-error']);
const VALID_PATH_MATCHES = new Set(['exact', 'prefix', 'glob']);
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const UNSAFE_HEADER_CHARS = /[\r\n\0]/;
const HTTP_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export function isValidMockId(value) {
  return typeof value === 'string' && MOCK_ID_PATTERN.test(value);
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 校验单份模拟方案内容（schema、规则模式、路径与敏感头红线）。
 */
export function validateMockProfile(doc, expectedId = null) {
  const errors = [];
  if (!plainObject(doc)) {
    return ['模拟方案必须是 JSON 对象'];
  }
  if (doc.schema !== SCHEMA_VERSION) {
    errors.push(`schema 必须为 ${SCHEMA_VERSION}`);
  }
  if (!isValidMockId(doc.id)) {
    errors.push('模拟方案 id 格式无效');
  } else if (expectedId && doc.id !== expectedId) {
    errors.push(`模拟方案 id (${doc.id}) 与文件名 (${expectedId}) 不一致`);
  }
  if (doc.name !== undefined && (typeof doc.name !== 'string' || !doc.name.trim() || doc.name.length > 80)) {
    errors.push('模拟方案 name 必须为 1..80 字符的非空字符串');
  }
  if (doc.description !== undefined && (typeof doc.description !== 'string' || doc.description.length > 300)) {
    errors.push('模拟方案 description 必须为不超过 300 字符的字符串');
  }
  if (!Array.isArray(doc.rules)) {
    errors.push('模拟方案 rules 必须是数组');
    return errors;
  }
  if (doc.rules.length > 100) {
    errors.push('单个模拟方案最多包含 100 条规则');
  }
  for (let i = 0; i < doc.rules.length; i++) {
    const rule = doc.rules[i];
    const at = `rules[${i}]`;
    if (!plainObject(rule)) {
      errors.push(`${at} 必须是对象`);
      continue;
    }
    if (!plainObject(rule.match) || typeof rule.match.path !== 'string' || !rule.match.path.startsWith('/')) {
      errors.push(`${at}.match.path 必须是以 / 开头的字符串`);
    }
    if (rule.match?.pathMatch !== undefined && !VALID_PATH_MATCHES.has(rule.match.pathMatch)) {
      errors.push(`${at}.match.pathMatch 必须是 exact、prefix 或 glob`);
    }
    if (rule.match?.method !== undefined) {
      const methods = Array.isArray(rule.match.method) ? rule.match.method : [rule.match.method];
      if (!methods.length || methods.some(m => typeof m !== 'string' || !/^(\*|[A-Za-z][A-Za-z0-9-]*)$/.test(m))) {
        errors.push(`${at}.match.method 格式无效`);
      }
    }
    if (rule.match?.query !== undefined && !plainObject(rule.match.query)) {
      errors.push(`${at}.match.query 必须是对象`);
    }
    if (!VALID_MODES.has(rule.mode)) {
      errors.push(`${at}.mode 必须是 replace、patch 或 fault`);
    }
    if (rule.mode === 'fault') {
      const fault = rule.fault ?? 'http-error';
      if (!VALID_FAULTS.has(fault)) {
        errors.push(`${at}.fault 必须是 delay、disconnect、http-error 或 business-error`);
      }
    }
    if (rule.delayMs !== undefined && (!Number.isFinite(rule.delayMs) || rule.delayMs < 0 || rule.delayMs > MAX_MOCK_DELAY_MS)) {
      errors.push(`${at}.delayMs 必须在 0..${MAX_MOCK_DELAY_MS} 之间`);
    }
    if (rule.status !== undefined && (!Number.isInteger(rule.status) || rule.status < 100 || rule.status > 599)) {
      errors.push(`${at}.status 必须是 100..599 的整数`);
    }
    if (rule.headers !== undefined) {
      if (!plainObject(rule.headers)) {
        errors.push(`${at}.headers 必须是对象`);
      } else {
        const forbidden = hasForbiddenMockHeaders(rule.headers);
        if (forbidden.length) {
          errors.push(`${at}.headers 严禁包含敏感凭证响应头：${forbidden.join(', ')}`);
        }
        for (const [hName, hVal] of Object.entries(rule.headers)) {
          if (!HTTP_HEADER_NAME_PATTERN.test(hName) || UNSAFE_HEADER_CHARS.test(String(hVal ?? ''))) {
            errors.push(`${at}.headers.${hName} 名称或取值非法`);
          }
        }
      }
    }
    if (rule.patch !== undefined && !plainObject(rule.patch)) {
      errors.push(`${at}.patch 必须是 JSON 对象`);
    }
    if (rule.unset !== undefined && (!Array.isArray(rule.unset) || rule.unset.some(item => typeof item !== 'string' || !item))) {
      errors.push(`${at}.unset 必须是字符串路径数组`);
    }
  }
  return errors;
}

export function mocksDirFor(descDir) {
  return path.join(descDir, 'mocks');
}

async function listMockFiles(descDir) {
  const dir = mocksDirFor(descDir);
  const dirStat = await lstat(dir).catch(error => (error.code === 'ENOENT' ? null : Promise.reject(error)));
  if (!dirStat) return { dir, files: [], error: null };
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { dir, files: [], error: 'canvas/mocks 必须是普通目录且不得为符号链接' };
  }
  const baseReal = await realpath(descDir);
  const mocksReal = await realpath(dir);
  if (!within(baseReal, mocksReal)) {
    return { dir, files: [], error: 'canvas/mocks 越出描述目录' };
  }
  const entries = await readdir(mocksReal, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (!entry.name.endsWith('.json')) continue;
    const id = entry.name.slice(0, -5);
    if (!isValidMockId(id)) continue;
    const full = path.join(mocksReal, entry.name);
    const st = await lstat(full).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isFile()) continue;
    files.push({ id, file: full });
  }
  files.sort((a, b) => a.id.localeCompare(b.id));
  return { dir: mocksReal, files, error: null };
}

/**
 * 计算项目 canvas/mocks/*.json 的聚合摘要，供 SSE 轮询热刷新使用。
 */
export async function computeMocksEtag(descDir) {
  const { files, error } = await listMockFiles(descDir);
  if (error || !files.length) return null;
  const hash = createHash('sha256');
  for (const { id, file } of files) {
    try {
      const content = await readFile(file);
      hash.update(id).update('\0').update(content).update('\0');
    } catch { /* 文件可能正在写入，等待下次轮询。 */ }
  }
  return hash.digest('hex');
}

/**
 * 加载项目 canvas/mocks/*.json 全部模拟方案。未配置 mocks 目录时返回空集合，零回归。
 */
export async function loadProjectMocks(descDir) {
  const mocks = new Map();
  const summaries = [];
  const diagnostics = [];
  const { files, error } = await listMockFiles(descDir);
  if (error) {
    diagnostics.push({ level: 'error', path: '/mocks', code: 'MOCK_DIR_INVALID', message: error });
    return { mocks, summaries, etag: null, diagnostics };
  }
  if (!files.length) {
    return { mocks, summaries, etag: null, diagnostics };
  }
  const combined = createHash('sha256');
  for (const { id, file } of files) {
    let raw;
    try {
      raw = await readFile(file);
    } catch {
      diagnostics.push({ level: 'warning', path: `/mocks/${id}.json`, code: 'MOCK_READ_ERROR', message: '无法读取模拟方案文件' });
      continue;
    }
    combined.update(id).update('\0').update(raw).update('\0');
    let parsed;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      diagnostics.push({ level: 'warning', path: `/mocks/${id}.json`, code: 'MOCK_INVALID', message: '模拟方案不是有效 JSON' });
      continue;
    }
    const validationErrors = validateMockProfile(parsed, id);
    if (validationErrors.length) {
      diagnostics.push({
        level: 'warning',
        path: `/mocks/${id}.json`,
        code: 'MOCK_INVALID',
        message: validationErrors[0],
      });
      continue;
    }
    const configHash = createHash('sha256').update(raw).digest('hex').slice(0, 16);
    const profile = {
      ...parsed,
      name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : id,
      configHash,
    };
    mocks.set(id, profile);
    summaries.push({
      id,
      name: profile.name,
      ...(profile.description ? { description: profile.description } : {}),
      ruleCount: profile.rules.filter(r => r.enabled !== false).length,
      totalRules: profile.rules.length,
      configHash,
    });
  }
  return { mocks, summaries, etag: combined.digest('hex'), diagnostics };
}

/**
 * 原子写入模拟方案文件至 `<descDir>/mocks/<id>.json`（防路径穿越与符号链接越界）。
 */
export async function saveMockProfile(descDir, mockProfile) {
  const errors = validateMockProfile(mockProfile);
  if (errors.length) {
    const err = new Error(errors.join('；'));
    err.status = 422;
    throw err;
  }
  const dir = mocksDirFor(descDir);
  const dirStat = await lstat(dir).catch(e => (e.code === 'ENOENT' ? null : Promise.reject(e)));
  if (dirStat?.isSymbolicLink()) {
    const err = new Error('canvas/mocks 禁止符号链接');
    err.status = 400;
    throw err;
  }
  if (!dirStat) await mkdir(dir, { recursive: true });
  const target = path.join(dir, `${mockProfile.id}.json`);
  await assertSafeExistingTarget(descDir, target, { expectFile: true });
  const normalized = {
    schema: SCHEMA_VERSION,
    id: mockProfile.id,
    name: typeof mockProfile.name === 'string' && mockProfile.name.trim() ? mockProfile.name.trim() : mockProfile.id,
    ...(typeof mockProfile.description === 'string' && mockProfile.description ? { description: mockProfile.description } : {}),
    ...(mockProfile.recordedAt ? { recordedAt: mockProfile.recordedAt } : {}),
    rules: mockProfile.rules,
  };
  await writeFile(target, JSON.stringify(normalized, null, 2) + '\n', 'utf8');
  return { file: target, profile: normalized };
}

export async function deleteMockProfile(descDir, mockId) {
  if (!isValidMockId(mockId)) {
    const err = new Error('模拟方案 ID 格式无效');
    err.status = 400;
    throw err;
  }
  const target = path.join(mocksDirFor(descDir), `${mockId}.json`);
  await assertSafeExistingTarget(descDir, target, { expectFile: true });
  try {
    await unlink(target);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp('^' + escaped + '$');
}

function matchesPath(pathname, pattern, mode = 'exact') {
  if (mode === 'prefix') {
    return pathname === pattern || pathname.startsWith(pattern.endsWith('/') ? pattern : pattern + '/');
  }
  if (mode === 'glob') {
    return globToRegExp(pattern).test(pathname);
  }
  return pathname === pattern;
}

/**
 * 匹配请求对应的首条启用模拟规则。
 */
export function matchMockRule(mockProfile, { method = 'GET', url = '/' }) {
  if (!mockProfile || !Array.isArray(mockProfile.rules)) return null;
  const parsed = URL.parse(url, 'http://localhost');
  if (!parsed) return null;
  parsed.searchParams.delete('__miyoo_board');
  const reqMethod = String(method).toUpperCase();
  const pathname = parsed.pathname;

  for (let i = 0; i < mockProfile.rules.length; i++) {
    const rule = mockProfile.rules[i];
    if (!rule || rule.enabled === false) continue;
    const match = rule.match;
    if (!match || typeof match.path !== 'string') continue;

    if (match.method !== undefined && match.method !== '*') {
      const allowed = (Array.isArray(match.method) ? match.method : [match.method])
        .map(m => String(m).toUpperCase());
      if (!allowed.includes('*') && !allowed.includes(reqMethod)) continue;
    }

    const pathMatch = match.pathMatch ?? (match.path.includes('*') ? 'glob' : 'exact');
    if (!matchesPath(pathname, match.path, pathMatch)) continue;

    if (plainObject(match.query)) {
      let queryOk = true;
      for (const [qKey, qVal] of Object.entries(match.query)) {
        if (parsed.searchParams.get(qKey) !== String(qVal)) {
          queryOk = false;
          break;
        }
      }
      if (!queryOk) continue;
    }

    return {
      ...rule,
      id: rule.id || `rule-${i + 1}`,
    };
  }
  return null;
}

function deepMergeObjects(target, patchObj, depth = 0) {
  if (depth > 32 || !plainObject(patchObj)) return patchObj;
  const base = plainObject(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patchObj)) {
    if (PROTOTYPE_KEYS.has(key)) continue;
    if (plainObject(value) && plainObject(base[key])) {
      base[key] = deepMergeObjects(base[key], value, depth + 1);
    } else {
      base[key] = structuredClone(value);
    }
  }
  return base;
}

function unsetDotPath(root, dotPath) {
  if (!plainObject(root) || typeof dotPath !== 'string') return;
  const parts = dotPath.split('.').filter(Boolean);
  if (!parts.length || parts.some(part => PROTOTYPE_KEYS.has(part))) return;
  let cursor = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    if (!plainObject(cursor[key])) return;
    cursor = cursor[key];
  }
  delete cursor[parts.at(-1)];
}

/**
 * 在真实接口 JSON 响应上递归覆盖指定字段（保留未修改字段，支持显式 null 与 unset 删除）。
 */
export function applyDeepPatch(realJson, patchObj, unsetPaths = []) {
  let result = plainObject(patchObj) ? deepMergeObjects(realJson, patchObj) : structuredClone(realJson);
  if (Array.isArray(unsetPaths) && plainObject(result)) {
    for (const dotPath of unsetPaths) unsetDotPath(result, dotPath);
  }
  return result;
}

export function serializeMockBody(body, headers = {}) {
  const normalizedHeaders = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    normalizedHeaders[k.toLowerCase()] = String(v);
  }
  let payload;
  if (body === undefined) {
    payload = Buffer.alloc(0);
  } else if (typeof body === 'string') {
    if (!normalizedHeaders['content-type']) {
      normalizedHeaders['content-type'] = 'text/plain; charset=utf-8';
    }
    payload = Buffer.from(body, 'utf8');
  } else {
    if (!normalizedHeaders['content-type']) {
      normalizedHeaders['content-type'] = 'application/json; charset=utf-8';
    }
    payload = Buffer.from(JSON.stringify(body), 'utf8');
  }
  normalizedHeaders['content-length'] = String(payload.length);
  normalizedHeaders['cache-control'] = 'no-store';
  return { headers: normalizedHeaders, payload };
}

/**
 * 内存脱敏流量环形缓冲区：仅保留近期 API 响应的脱敏副本，供脱敏录制底稿使用。
 */
export function createTrafficRecorder({ maxEntries = 50, maxBodyBytes = 512 * 1024 } = {}) {
  const entries = [];
  let seq = 0;

  return {
    record({ boardId = null, serviceId = null, method = 'GET', url = '/', status = 200, headers = {}, bodyBuffer }) {
      const contentType = String(headers['content-type'] ?? '');
      const isApiText = /\b(?:json|text\/plain|xml)\b/i.test(contentType);
      if (!isApiText) return null;
      if (Buffer.isBuffer(bodyBuffer) && bodyBuffer.length > maxBodyBytes) return null;
      const parsed = URL.parse(url, 'http://localhost');
      if (!parsed || parsed.pathname.startsWith('/__miyoo/')) return null;
      parsed.searchParams.delete('__miyoo_board');
      const sanitized = sanitizeRecordedResponse({
        status,
        headers,
        body: bodyBuffer,
        contentType,
      });
      const entry = {
        id: ++seq,
        recordedAt: new Date().toISOString(),
        boardId,
        serviceId,
        method: String(method).toUpperCase(),
        path: parsed.pathname,
        query: Object.fromEntries(parsed.searchParams.entries()),
        status: sanitized.status,
        headers: sanitized.headers,
        body: sanitized.body,
        redactedFields: sanitized.redactedFields,
      };
      entries.push(entry);
      if (entries.length > maxEntries) entries.shift();
      return entry;
    },
    list({ boardId = null, serviceId = null, path: filterPath = null, method = null } = {}) {
      const upperMethod = method ? String(method).toUpperCase() : null;
      return entries
        .filter(item =>
          (!boardId || item.boardId === boardId) &&
          (!serviceId || item.serviceId === serviceId) &&
          (!filterPath || item.path === filterPath) &&
          (!upperMethod || upperMethod === '*' || item.method === upperMethod))
        .slice()
        .reverse();
    },
    findLatest(filter = {}) {
      return this.list(filter)[0] ?? null;
    },
    clear() {
      entries.length = 0;
    },
  };
}
