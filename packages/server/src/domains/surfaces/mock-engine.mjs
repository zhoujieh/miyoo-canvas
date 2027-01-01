// @ts-check
import { createHash, randomUUID } from 'node:crypto';
import { disposeQuietly, ignoreExpectedError, isExpectedErrorCode } from '@miyoo/schema/errors';
import { lstat, mkdir, readdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { findRepoCredentials, hasRepoCredentialValue, SCHEMA_VERSION } from '@miyoo/schema';
import { assertSafeExistingTarget, within } from '../kernel/project-location.mjs';
import { hasForbiddenMockHeaders, sanitizeRecordedResponse } from './mock-sanitizer.mjs';

export const MOCK_ID_PATTERN = /^[a-z][a-z0-9_-]{1,63}$/;
export const MAX_MOCK_DELAY_MS = 60_000;
const MAX_MOCK_PATH_LENGTH = 512;
const VALID_MODES = new Set(['replace', 'patch', 'fault']);
const VALID_FAULTS = new Set(['delay', 'disconnect', 'http-error', 'business-error']);
const VALID_PATH_MATCHES = new Set(['exact', 'prefix', 'glob']);
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const UNSAFE_HEADER_CHARS = /[\r\n\0]/;
const HTTP_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** @param {unknown} value */
export function isValidMockId(value) {
  return typeof value === 'string' && MOCK_ID_PATTERN.test(value);
}

/** @param {unknown} value @returns {value is Record<string, any>} */
function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 校验单份模拟方案内容（schema、规则模式、路径与敏感头/响应体凭据红线），返回结构化诊断列表。
 */
/**
 * @param {any} doc
 * @param {string | null} [expectedId]
 */
export function validateMockProfileIssues(doc, expectedId = null) {
  /** @type {Array<{ code: string, path: string, message: string }>} */
  const issues = [];
  /** @param {string} code @param {string} at @param {string} message */
  const push = (code, at, message) => issues.push({ code, path: at, message });
  if (!plainObject(doc)) {
    return [{ code: 'MOCK_INVALID', path: '', message: '模拟方案必须是 JSON 对象' }];
  }
  if (doc.schema !== SCHEMA_VERSION) {
    push('MOCK_INVALID', '/schema', `schema 必须为 ${SCHEMA_VERSION}`);
  }
  if (!isValidMockId(doc.id)) {
    push('MOCK_INVALID', '/id', '模拟方案 id 格式无效');
  } else if (expectedId && doc.id !== expectedId) {
    push('MOCK_INVALID', '/id', `模拟方案 id (${doc.id}) 与文件名 (${expectedId}) 不一致`);
  }
  if (doc.name !== undefined && (typeof doc.name !== 'string' || !doc.name.trim() || doc.name.length > 80)) {
    push('MOCK_INVALID', '/name', '模拟方案 name 必须为 1..80 字符的非空字符串');
  } else if (typeof doc.name === 'string' && hasRepoCredentialValue(doc.name)) {
    push('CREDENTIAL_IN_REPO', '/name', '模拟方案名称严禁包含登录凭据');
  }
  if (doc.description !== undefined && (typeof doc.description !== 'string' || doc.description.length > 300)) {
    push('MOCK_INVALID', '/description', '模拟方案 description 必须为不超过 300 字符的字符串');
  } else if (typeof doc.description === 'string' && hasRepoCredentialValue(doc.description)) {
    push('CREDENTIAL_IN_REPO', '/description', '模拟方案说明严禁包含登录凭据');
  }
  if (!Array.isArray(doc.rules)) {
    push('MOCK_INVALID', '/rules', '模拟方案 rules 必须是数组');
    return issues;
  }
  if (doc.rules.length > 100) {
    push('MOCK_INVALID', '/rules', '单个模拟方案最多包含 100 条规则');
  }
  for (let i = 0; i < doc.rules.length; i++) {
    const rule = doc.rules[i];
    const at = `rules[${i}]`;
    const ptr = `/rules/${i}`;
    if (!plainObject(rule)) {
      push('MOCK_INVALID', ptr, `${at} 必须是对象`);
      continue;
    }
    if (!plainObject(rule.match) || typeof rule.match.path !== 'string' || !rule.match.path.startsWith('/')) {
      push('MOCK_INVALID', `${ptr}/match/path`, `${at}.match.path 必须是以 / 开头的字符串`);
    } else if (rule.match.path.length > MAX_MOCK_PATH_LENGTH) {
      push('MOCK_INVALID', `${ptr}/match/path`, `${at}.match.path 长度不得超过 ${MAX_MOCK_PATH_LENGTH}`);
    }
    if (rule.match?.pathMatch !== undefined && !VALID_PATH_MATCHES.has(rule.match.pathMatch)) {
      push('MOCK_INVALID', `${ptr}/match/pathMatch`, `${at}.match.pathMatch 必须是 exact、prefix 或 glob`);
    }
    if (rule.match?.method !== undefined) {
      const methods = Array.isArray(rule.match.method) ? rule.match.method : [rule.match.method];
      if (!methods.length || methods.some((/** @type {unknown} */ m) => typeof m !== 'string' || !/^(\*|[A-Za-z][A-Za-z0-9-]*)$/.test(m))) {
        push('MOCK_INVALID', `${ptr}/match/method`, `${at}.match.method 格式无效`);
      }
    }
    if (rule.match?.query !== undefined && !plainObject(rule.match.query)) {
      push('MOCK_INVALID', `${ptr}/match/query`, `${at}.match.query 必须是对象`);
    }
    if (!VALID_MODES.has(rule.mode)) {
      push('MOCK_INVALID', `${ptr}/mode`, `${at}.mode 必须是 replace、patch 或 fault`);
    }
    if (rule.mode === 'fault') {
      const fault = rule.fault ?? 'http-error';
      if (!VALID_FAULTS.has(fault)) {
        push('MOCK_INVALID', `${ptr}/fault`, `${at}.fault 必须是 delay、disconnect、http-error 或 business-error`);
      }
    }
    if (rule.delayMs !== undefined && (!Number.isFinite(rule.delayMs) || rule.delayMs < 0 || rule.delayMs > MAX_MOCK_DELAY_MS)) {
      push('MOCK_INVALID', `${ptr}/delayMs`, `${at}.delayMs 必须在 0..${MAX_MOCK_DELAY_MS} 之间`);
    }
    if (rule.skipFirst !== undefined && (!Number.isInteger(rule.skipFirst) || rule.skipFirst < 0)) {
      push('MOCK_INVALID', `${ptr}/skipFirst`, `${at}.skipFirst 必须是非负整数`);
    }
    if (rule.times !== undefined && (!Number.isInteger(rule.times) || rule.times < 1)) {
      push('MOCK_INVALID', `${ptr}/times`, `${at}.times 必须是大于等于 1 的整数`);
    }
    if (rule.status !== undefined && (!Number.isInteger(rule.status) || rule.status < 100 || rule.status > 599)) {
      push('MOCK_INVALID', `${ptr}/status`, `${at}.status 必须是 100..599 的整数`);
    }
    if (rule.headers !== undefined) {
      if (!plainObject(rule.headers)) {
        push('MOCK_INVALID', `${ptr}/headers`, `${at}.headers 必须是对象`);
      } else {
        const forbidden = hasForbiddenMockHeaders(rule.headers);
        if (forbidden.length) {
          push('CREDENTIAL_IN_REPO', `${ptr}/headers`, `${at}.headers 严禁包含敏感凭证响应头：${forbidden.join(', ')}`);
        }
        for (const [hName, hVal] of Object.entries(rule.headers)) {
          const valStr = String(hVal ?? '');
          if (!HTTP_HEADER_NAME_PATTERN.test(hName) || UNSAFE_HEADER_CHARS.test(valStr)) {
            push('MOCK_INVALID', `${ptr}/headers/${hName}`, `${at}.headers.${hName} 名称或取值非法`);
          } else if (hasRepoCredentialValue(valStr)) {
            push('CREDENTIAL_IN_REPO', `${ptr}/headers/${hName}`, `${at}.headers.${hName} 严禁包含登录凭据`);
          }
        }
      }
    }
    if (rule.body !== undefined) {
      for (const hit of findRepoCredentials(rule.body, `${ptr}/body`, { allowRedactedValue: true, allowHeadersKey: true })) {
        push('CREDENTIAL_IN_REPO', hit.path, `${at}.body ${hit.message}`);
      }
    }
    if (rule.patch !== undefined) {
      if (!plainObject(rule.patch)) {
        push('MOCK_INVALID', `${ptr}/patch`, `${at}.patch 必须是 JSON 对象`);
      } else {
        for (const hit of findRepoCredentials(rule.patch, `${ptr}/patch`, { allowRedactedValue: true, allowHeadersKey: true })) {
          push('CREDENTIAL_IN_REPO', hit.path, `${at}.patch ${hit.message}`);
        }
      }
    }
    if (rule.unset !== undefined && (!Array.isArray(rule.unset) || rule.unset.some(item => typeof item !== 'string' || !item))) {
      push('MOCK_INVALID', `${ptr}/unset`, `${at}.unset 必须是字符串路径数组`);
    }
  }
  return issues;
}

/**
 * 校验单份模拟方案内容（schema、规则模式、路径与敏感头/响应体凭据红线）。
 */
/**
 * @param {any} doc
 * @param {string | null} [expectedId]
 */
export function validateMockProfile(doc, expectedId = null) {
  return validateMockProfileIssues(doc, expectedId).map(item => item.message);
}

/** @param {string} descDir */
export function mocksDirFor(descDir) {
  return path.join(descDir, 'mocks');
}

/** @param {string} descDir */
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
  /** @type {Array<{ id: string, file: string }>} */
  const files = [];
  for (const entry of entries) {
    if (!entry.name.endsWith('.json')) continue;
    const id = entry.name.slice(0, -5);
    if (!isValidMockId(id)) continue;
    const full = path.join(mocksReal, entry.name);
    const st = await ignoreExpectedError(() => lstat(full), ['ENOENT', 'ENOTDIR'], null);
    if (!st || st.isSymbolicLink() || !st.isFile()) continue;
    files.push({ id, file: full });
  }
  files.sort((a, b) => a.id.localeCompare(b.id));
  return { dir: mocksReal, files, error: null };
}

/**
 * 计算项目 canvas/mocks/*.json 的聚合摘要，供 SSE 轮询热刷新使用。
 */
/** @param {string} descDir */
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
/** @param {string} descDir */
export async function loadProjectMocks(descDir) {
  /** @type {Map<string, any>} */
  const mocks = new Map();
  /** @type {any[]} */
  const summaries = [];
  /** @type {any[]} */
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
    const validationIssues = validateMockProfileIssues(parsed, id);
    if (validationIssues.length) {
      const credentialIssues = validationIssues.filter(item => item.code === 'CREDENTIAL_IN_REPO');
      if (credentialIssues.length) {
        for (const credIssue of credentialIssues) {
          diagnostics.push({
            level: 'error',
            path: `/mocks/${id}.json${credIssue.path}`,
            code: 'CREDENTIAL_IN_REPO',
            message: credIssue.message,
          });
        }
      } else {
        diagnostics.push({
          level: 'warning',
          path: `/mocks/${id}.json${validationIssues[0].path}`,
          code: 'MOCK_INVALID',
          message: validationIssues[0].message,
        });
      }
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
      ruleCount: profile.rules.filter((/** @type {any} */ r) => r.enabled !== false).length,
      totalRules: profile.rules.length,
      configHash,
    });
  }
  return { mocks, summaries, etag: combined.digest('hex'), diagnostics };
}

/**
 * 原子写入模拟方案文件至 `<descDir>/mocks/<id>.json`（防路径穿越与符号链接越界）。
 */
/**
 * @param {string} descDir
 * @param {any} mockProfile
 */
export async function saveMockProfile(descDir, mockProfile) {
  const errors = validateMockProfile(mockProfile);
  if (errors.length) {
    /** @type {Error & { status?: number }} */
    const err = new Error(errors.join('；'));
    err.status = 422;
    throw err;
  }
  const baseReal = await realpath(descDir);
  const dir = mocksDirFor(baseReal);
  const dirStat = await lstat(dir).catch(e => (e.code === 'ENOENT' ? null : Promise.reject(e)));
  if (dirStat?.isSymbolicLink()) {
    /** @type {Error & { status?: number }} */
    const err = new Error('canvas/mocks 禁止符号链接');
    err.status = 400;
    throw err;
  }
  if (!dirStat) await mkdir(dir, { recursive: true });
  const target = path.join(dir, `${mockProfile.id}.json`);
  await assertSafeExistingTarget(baseReal, target, { expectFile: true });
  const normalized = {
    schema: SCHEMA_VERSION,
    id: mockProfile.id,
    name: typeof mockProfile.name === 'string' && mockProfile.name.trim() ? mockProfile.name.trim() : mockProfile.id,
    ...(typeof mockProfile.description === 'string' && mockProfile.description ? { description: mockProfile.description } : {}),
    ...(mockProfile.recordedAt ? { recordedAt: mockProfile.recordedAt } : {}),
    rules: mockProfile.rules,
  };
  const payload = JSON.stringify(normalized, null, 2) + '\n';
  const tempFile = path.join(dir, `.${mockProfile.id}.${process.pid}.${randomUUID()}.tmp`);
  await writeFile(tempFile, payload, { encoding: 'utf8', flag: 'wx', mode: 0o644 });
  try {
    await assertSafeExistingTarget(baseReal, target, { expectFile: true });
    await rename(tempFile, target);
  } catch (error) {
    await disposeQuietly(() => unlink(tempFile), err => { if (!isExpectedErrorCode(err, ['ENOENT'])) console.error('[miyoo-mock] 清理临时文件失败:', err); });
    throw error;
  }
  return { file: target, profile: normalized };
}

/**
 * @param {string} descDir
 * @param {string} mockId
 */
export async function deleteMockProfile(descDir, mockId) {
  if (!isValidMockId(mockId)) {
    /** @type {Error & { status?: number }} */
    const err = new Error('模拟方案 ID 格式无效');
    err.status = 400;
    throw err;
  }
  const baseReal = await realpath(descDir);
  const target = path.join(mocksDirFor(baseReal), `${mockId}.json`);
  await assertSafeExistingTarget(baseReal, target, { expectFile: true });
  try {
    await unlink(target);
    return true;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * 多项式时间通配符匹配（仅支持 `*` 匹配任意字符序列），彻底避免正则回溯 ReDoS。
 */
/**
 * @param {string} pathname
 * @param {string} pattern
 */
export function matchGlobPath(pathname, pattern) {
  if (typeof pathname !== 'string' || typeof pattern !== 'string') return false;
  if (pattern.length > MAX_MOCK_PATH_LENGTH) return false;
  let pi = 0;
  let si = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (si < pathname.length) {
    if (pi < pattern.length && pattern[pi] === pathname[si]) {
      pi += 1;
      si += 1;
    } else if (pi < pattern.length && pattern[pi] === '*') {
      while (pi < pattern.length && pattern[pi] === '*') pi += 1;
      starIdx = pi - 1;
      matchIdx = si;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      si = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') pi += 1;
  return pi === pattern.length;
}

/**
 * @param {string} pathname
 * @param {string} pattern
 * @param {string} [mode]
 */
function matchesPath(pathname, pattern, mode = 'exact') {
  if (mode === 'prefix') {
    return pathname === pattern || pathname.startsWith(pattern.endsWith('/') ? pattern : pattern + '/');
  }
  if (mode === 'glob') {
    return matchGlobPath(pathname, pattern);
  }
  return pathname === pattern;
}

/**
 * 进程内存 Mock 规则命中计数器：按 (boardId, mockId, ruleIndex) 记录 skipFirst/times 规则的已匹配次数。
 * 画板刷新主 HTML 文档或项目 mock 配置 ETag 变更时自动清零重置。
 */
export function createMockHitTracker() {
  /** @type {Map<string, number>} */
  const counts = new Map();
  /** @type {string | null | undefined} */
  let lastEtag = undefined;

  return {
    /** @param {string | null | undefined} etag */
    syncEtag(etag) {
      if (etag !== lastEtag) {
        counts.clear();
        lastEtag = etag;
      }
    },
    /** @param {{ boardId?: string | null, mockId?: string | null, ruleIndex: number, rule: any }} params */
    checkAndRecord({ boardId = null, mockId = null, ruleIndex, rule }) {
      const skip = rule?.skipFirst ?? 0;
      const hasTimes = rule?.times !== undefined;
      if (skip === 0 && !hasTimes) return true;
      const key = `${boardId ?? ''}\0${mockId ?? ''}\0${ruleIndex}`;
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      if (count <= skip) return false;
      if (hasTimes && count > skip + rule.times) return false;
      return true;
    },
    /** @param {string | null | undefined} boardId */
    resetBoard(boardId) {
      const prefix = `${boardId ?? ''}\0`;
      for (const key of counts.keys()) {
        if (key.startsWith(prefix)) counts.delete(key);
      }
    },
    clear() {
      counts.clear();
      lastEtag = undefined;
    },
  };
}

/**
 * 匹配请求对应的首条启用模拟规则。
 */
/**
 * @param {any} mockProfile
 * @param {{ method?: string, url?: string }} req
 * @param {{ hitTracker?: any, boardId?: string | null }} [options]
 */
export function matchMockRule(mockProfile, { method = 'GET', url = '/' }, options = {}) {
  if (!mockProfile || !Array.isArray(mockProfile.rules)) return null;
  const { hitTracker = null, boardId = null } = options && typeof options === 'object' ? options : {};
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
        .map((/** @type {unknown} */ m) => String(m).toUpperCase());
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

    if (hitTracker && ((rule.skipFirst ?? 0) > 0 || rule.times !== undefined)) {
      const active = hitTracker.checkAndRecord({ boardId, mockId: mockProfile.id, ruleIndex: i, rule });
      if (!active) continue;
    }

    return {
      ...rule,
      id: rule.id || `rule-${i + 1}`,
      ruleIndex: i,
    };
  }
  return null;
}

/**
 * @param {any} target
 * @param {any} patchObj
 * @param {number} [depth]
 * @returns {any}
 */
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

/**
 * @param {any} root
 * @param {string} dotPath
 */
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
  const lastKey = parts.at(-1);
  if (lastKey) delete cursor[lastKey];
}

/**
 * 在真实接口 JSON 响应上递归覆盖指定字段（保留未修改字段，支持显式 null 与 unset 删除）。
 */
/**
 * @param {any} realJson
 * @param {any} patchObj
 * @param {string[]} [unsetPaths]
 */
export function applyDeepPatch(realJson, patchObj, unsetPaths = []) {
  let result = plainObject(patchObj) ? deepMergeObjects(realJson, patchObj) : structuredClone(realJson);
  if (Array.isArray(unsetPaths) && plainObject(result)) {
    for (const dotPath of unsetPaths) unsetDotPath(result, dotPath);
  }
  return result;
}

/**
 * @param {any} body
 * @param {Record<string, any>} [headers]
 */
export function serializeMockBody(body, headers = {}) {
  /** @type {Record<string, string>} */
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
  /** @type {any[]} */
  const entries = [];
  let seq = 0;

  return {
    /** @param {{ boardId?: string | null, serviceId?: string | null, method?: string, url?: string, status?: number, headers?: Record<string, any>, bodyBuffer?: any }} params */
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
    /** @param {{ boardId?: string | null, serviceId?: string | null, path?: string | null, method?: string | null, unisolatedOnly?: boolean }} [filter] */
    list({ boardId = null, serviceId = null, path: filterPath = null, method = null, unisolatedOnly = false } = {}) {
      const upperMethod = method ? String(method).toUpperCase() : null;
      return entries
        .filter(item =>
          (unisolatedOnly ? item.boardId === null : (!boardId || item.boardId === boardId)) &&
          (!serviceId || item.serviceId === serviceId) &&
          (!filterPath || item.path === filterPath) &&
          (!upperMethod || upperMethod === '*' || item.method === upperMethod))
        .slice()
        .reverse();
    },
    /** @param {{ boardId?: string | null, serviceId?: string | null, path?: string | null, method?: string | null, unisolatedOnly?: boolean }} [filter] */
    findLatest(filter = {}) {
      return this.list(filter)[0] ?? null;
    },
    clear() {
      entries.length = 0;
    },
  };
}
