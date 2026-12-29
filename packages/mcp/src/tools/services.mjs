// @ts-check
import { createHash } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { patch, read, SCHEMA_VERSION, validate, validateDocument, write } from '@miyoo/schema';
import { RESERVED_SERVICE_IDS, SERVICE_ID_PATTERN as SERVICE_ID_RE } from '@miyoo/schema/board-subdomain';
import { isLoginEligibleService, isValidLoggedInCookieName, isVisitorAuthCapableService } from '@miyoo/schema/service-login';
import { ignoreExpectedError } from '@miyoo/schema/errors';
import { setTimeout as delay } from 'node:timers/promises';
import { fetchServerStatus, localRequest, samePath } from '@miyoo/server/control';
import { logMcpStderr } from '../stderr-log.mjs';
import { projectIdFor, resolveProjectLocation, within } from '@miyoo/server/project-location';
import {
  boolean,
  label,
  object,
  resolveEffectiveProfileDir,
  retryConflict,
  serviceId,
  serviceOriginSchema,
  tool,
} from './common.mjs';
import { canFastTrackCreateLoopbackService, scanForSensitiveData, validateServiceLoginFields } from './service-login-fields.mjs';

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  'serviceId',
  'origin',
  'label',
  'aliases',
  'container',
  'loginPath',
  'loggedInCookie',
  'confirm',
  'diffHash',
]);
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTAINER_ALLOWED_KEYS = new Set([
  'kind',
  'label',
  'match',
  'defaults',
  'query',
  'storage',
  'bridge',
  'userAgentAppend',
  'fullscreen',
  'presentation',
]);
const CONTAINER_DEFAULTS_KEYS = new Set(['clientType', 'version']);
const CONTAINER_PARAM_KEYS = new Set(['param']);
const CONTAINER_FULLSCREEN_KEYS = new Set(['param', 'value']);
const CONTAINER_BRIDGE_KEYS = new Set(['global', 'readyEvent', 'handlers', 'legacy']);
const CONTAINER_HANDLER_KEYS = new Set(['methodPath', 'methods']);
const CONTAINER_METHOD_KEYS = new Set(['response', 'as', 'action', 'urlPath', 'url', 'presentation']);
const CONTAINER_LEGACY_KEYS = new Set(['webkitHandler', 'nativeObject', 'nativeMethod', 'calls']);
const CONTAINER_LEGACY_CALL_KEYS = new Set(['action', 'urlPath', 'url', 'label', 'presentation']);

export const serviceTools = [
  tool(
    'miyoo_configure_service',
    '安全配置当前项目本机 profile.json 中单个服务的地址、名称、别名与容器参数（container）。默认仅预览变更差异（confirm: false），经用户确认后传入 confirm: true 与 diffHash 落盘并立即热生效；仅当纯新增本机回环 HTTP 服务（127.0.0.1/localhost/[::1] 且带显式端口）且不含 container 时，允许传入 confirm: true（省略 diffHash）单步落盘；严禁修改 codeRoot、项目身份或写入敏感凭证。',
    {
      serviceId: {
        ...serviceId,
        description: '服务 ID（2–30 位小写字母/数字/单连字符，不得为 canvas/www/api/miyoo）。',
      },
      origin: {
        ...serviceOriginSchema,
        description: '服务源地址（仅支持 http:// 或 https:// 纯 origin，禁止携带账密/路径/查询串）。新增服务时必填，更新已有服务时可选。',
      },
      label: {
        anyOf: [label, { type: 'null' }],
        description: '服务展示名称（可选；传 null 清除）。',
      },
      aliases: {
        anyOf: [
          {
            type: 'array',
            maxItems: 16,
            maxDepth: 2,
            maxBytes: 4096,
            maxStringLength: 512,
            items: serviceOriginSchema,
          },
          { type: 'null' },
        ],
        description: '服务别名源地址列表（可选，仅支持 http(s) 纯 origin；传 null 清除）。',
      },
      container: {
        anyOf: [
          {
            type: 'object',
            additionalProperties: true,
            maxDepth: 7,
            maxProperties: 32,
            maxItems: 32,
            maxBytes: 16384,
            maxStringLength: 1024,
          },
          { type: 'null' },
        ],
        description: '服务容器注入配置（kind/label/defaults/query/storage/bridge/userAgentAppend/fullscreen/presentation；传 null 清除）。严禁包含任何敏感凭证。',
      },
      loginPath: {
        anyOf: [{ type: 'string', minLength: 1, maxLength: 512 }, { type: 'null' }],
        description: '服务快捷登录页相对路径（/ 开头，支持 SPA #/login；传 null 清除）。严禁绝对 URL、// 或敏感查询参数。',
      },
      loggedInCookie: {
        anyOf: [{ type: 'string', minLength: 1, maxLength: 128 }, { type: 'null' }],
        description: '用于判定已登录状态的 Cookie 名称（仅填 Cookie 名如 token/sid，严禁填凭证值，禁用 miyoo_* 前缀；传 null 清除）。',
      },
      confirm: {
        ...boolean,
        description: '是否确认落盘。默认 false（仅预览变更差异与 diffHash，不落盘）；纯新增本机回环 HTTP 服务且无 container 时可仅传 confirm: true 单步落盘，其余场景须同时传入匹配的 diffHash。',
      },
      diffHash: {
        type: 'string',
        minLength: 8,
        maxLength: 64,
        pattern: '^[a-f0-9]{8,64}$',
        description: '预览返回的 diffHash；更新已有服务、非回环源或涉及 container 时 confirm: true 必填且必须精确匹配（若显式传入且不匹配，纯新增也拒绝落盘）。',
      },
    },
    ['serviceId'],
  ),
];

/** @param {Record<string, any>} target
 * @param {Set<string>} allowed
 * @param {string} pointer */
function checkAllowedKeys(target, allowed, pointer) {
  for (const key of Object.keys(target)) {
    if (PROTOTYPE_KEYS.has(key)) {
      throw new Error(`禁止使用原型链保留字段：${pointer}.${key}`);
    }
    if (!allowed.has(key)) {
      throw new Error(`包含禁止或未知字段：${pointer}.${key}`);
    }
  }
}

/** @param {unknown} raw
 * @param {string} pointer */
function validatePureOrigin(raw, pointer) {
  if (typeof raw !== 'string' || !raw.trim() || /[\s\p{Cc}\\]/u.test(raw)) {
    throw new Error(`${pointer} 必须是规范的 HTTP(S) origin`);
  }
  if (/^https?:\/\/[^/]*@/i.test(raw)) {
    throw new Error(`禁止在 ${pointer} 中携带账号或密码凭证`);
  }
  const parsed = URL.parse(raw);
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error(`${pointer} 必须是无账密的 HTTP(S) origin`);
  }
  if (parsed.origin !== raw) {
    throw new Error(`${pointer} 必须为纯 origin（不得包含路径、查询串或 hash）`);
  }
  return parsed.origin;
}

/** @param {any} container */
function validateContainerStructure(container) {
  if (container === null || container === undefined) return;
  if (!object(container)) throw new Error('container 必须是对象或 null');
  checkAllowedKeys(container, CONTAINER_ALLOWED_KEYS, 'container');
  if (container.match !== undefined && container.match !== 'all' && container.match !== 'explicit-app') {
    throw new Error('container.match 仅支持 all 或 explicit-app');
  }
  if (container.defaults !== undefined) {
    if (!object(container.defaults)) throw new Error('container.defaults 必须是对象');
    checkAllowedKeys(container.defaults, CONTAINER_DEFAULTS_KEYS, 'container.defaults');
  }
  if (container.fullscreen !== undefined) {
    if (!object(container.fullscreen)) throw new Error('container.fullscreen 必须是对象');
    checkAllowedKeys(container.fullscreen, CONTAINER_FULLSCREEN_KEYS, 'container.fullscreen');
    const fv = container.fullscreen.value;
    if (fv !== undefined && !['string', 'number', 'boolean'].includes(typeof fv)) throw new Error('container.fullscreen.value 仅支持字符串、数字或布尔值');
  }
  if (container.presentation !== undefined) {
    if (!object(container.presentation)) throw new Error('container.presentation 必须是对象');
    checkAllowedKeys(container.presentation, CONTAINER_PARAM_KEYS, 'container.presentation');
  }
  if (container.query !== undefined && !object(container.query)) {
    throw new Error('container.query 必须是字符串键值对象');
  }
  if (container.storage !== undefined && !object(container.storage)) {
    throw new Error('container.storage 必须是字符串键值对象');
  }
  if (container.bridge !== undefined) {
    if (!object(container.bridge)) throw new Error('container.bridge 必须是对象');
    checkAllowedKeys(container.bridge, CONTAINER_BRIDGE_KEYS, 'container.bridge');
    if (container.bridge.handlers !== undefined) {
      if (!object(container.bridge.handlers)) throw new Error('container.bridge.handlers 必须是对象');
      for (const [handlerName, handler] of Object.entries(container.bridge.handlers)) {
        if (!object(handler)) throw new Error(`container.bridge.handlers.${handlerName} 必须是对象`);
        checkAllowedKeys(handler, CONTAINER_HANDLER_KEYS, `container.bridge.handlers.${handlerName}`);
        if (handler.methods !== undefined) {
          if (!object(handler.methods)) throw new Error(`container.bridge.handlers.${handlerName}.methods 必须是对象`);
          for (const [methodName, methodSpec] of Object.entries(handler.methods)) {
            if (!object(methodSpec)) throw new Error(`container.bridge.handlers.${handlerName}.methods.${methodName} 必须是对象`);
            checkAllowedKeys(methodSpec, CONTAINER_METHOD_KEYS, `container.bridge.handlers.${handlerName}.methods.${methodName}`);
          }
        }
      }
    }
    if (container.bridge.legacy !== undefined) {
      if (!object(container.bridge.legacy)) throw new Error('container.bridge.legacy 必须是对象');
      checkAllowedKeys(container.bridge.legacy, CONTAINER_LEGACY_KEYS, 'container.bridge.legacy');
      if (container.bridge.legacy.calls !== undefined) {
        if (!object(container.bridge.legacy.calls)) throw new Error('container.bridge.legacy.calls 必须是对象');
        for (const [callName, callSpec] of Object.entries(container.bridge.legacy.calls)) {
          if (!object(callSpec)) throw new Error(`container.bridge.legacy.calls.${callName} 必须是对象`);
          checkAllowedKeys(callSpec, CONTAINER_LEGACY_CALL_KEYS, `container.bridge.legacy.calls.${callName}`);
        }
      }
    }
  }
  scanForSensitiveData(container, 'container');
}

/** @param {Record<string, any>} args */
function validateServiceArgs(args) {
  if (!object(args)) {
    throw new Error('参数必须是对象');
  }
  for (const key of Object.keys(args)) {
    if (PROTOTYPE_KEYS.has(key)) {
      throw new Error(`禁止使用原型链保留字段：${key}`);
    }
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      throw new Error(`禁止修改或不支持的字段：${key}（仅允许配置 serviceId/origin/label/aliases/container/loginPath/loggedInCookie/confirm/diffHash）`);
    }
  }
  if (typeof args.serviceId !== 'string' || !SERVICE_ID_RE.test(args.serviceId) || RESERVED_SERVICE_IDS.has(args.serviceId)) {
    throw new Error(`服务 ID 无效或为保留字：${String(args.serviceId ?? '')}`);
  }
  if (args.origin !== undefined) {
    validatePureOrigin(args.origin, 'origin');
  }
  if (args.label !== undefined && args.label !== null) {
    if (typeof args.label !== 'string') throw new Error('label 必须是字符串或 null');
    scanForSensitiveData(args.label, 'label');
  }
  if (args.aliases !== undefined && args.aliases !== null) {
    if (!Array.isArray(args.aliases)) throw new Error('aliases 必须是字符串数组或 null');
    for (let i = 0; i < args.aliases.length; i++) {
      validatePureOrigin(args.aliases[i], `aliases[${i}]`);
    }
  }
  if (args.container !== undefined) {
    validateContainerStructure(args.container);
  }
  validateServiceLoginFields(args);
  if (args.confirm !== undefined && typeof args.confirm !== 'boolean') {
    throw new Error('confirm 必须是布尔值');
  }
  if (args.diffHash !== undefined && (typeof args.diffHash !== 'string' || !/^[a-f0-9]{8,64}$/.test(args.diffHash))) {
    throw new Error('diffHash 格式无效');
  }
}

/** @param {string} targetPath */
async function resolveNearestExistingAncestor(targetPath) {
  let probe = path.resolve(targetPath);
  const segments = [];
  for (;;) {
    const entry = await ignoreExpectedError(() => lstat(probe), 'ENOENT', null);
    if (entry) {
      if (entry.isSymbolicLink()) throw new Error('本机配置目录及其祖先路径禁止符号链接');
      if (!entry.isDirectory()) throw new Error('本机配置目录必须是普通目录');
      const ancestorReal = await realpath(probe);
      return segments.length ? path.join(ancestorReal, ...segments) : ancestorReal;
    }
    const parent = path.dirname(probe);
    if (parent === probe) throw new Error('本机配置路径无效');
    segments.unshift(path.basename(probe));
    probe = parent;
  }
}

/** @param {{ project: string, profile?: string, miyooHomeDir?: string }} params */
async function resolveSafeProfileTarget({ project, profile, miyooHomeDir }) {
  const location = await /** @type {any} */ (resolveProjectLocation)(project);
  const projectReal = await realpath(location.root);
  const projectId = projectIdFor(projectReal);
  const descDir = path.join(projectReal, 'canvas');
  const descStat = await ignoreExpectedError(() => lstat(descDir), 'ENOENT', null);
  if (descStat?.isSymbolicLink()) {
    throw new Error('项目 canvas 目录禁止符号链接');
  }
  const descReal = descStat?.isDirectory() ? await realpath(descDir) : descDir;

  const rawProfileDir = resolveEffectiveProfileDir(projectReal, profile, miyooHomeDir);
  const profileDir = await resolveNearestExistingAncestor(rawProfileDir);
  if (within(projectReal, profileDir) || within(descReal, profileDir)) {
    throw new Error('安全边界拒绝：本机 profile 配置不得写入业务项目目录或其任意子目录');
  }

  const profileFile = path.join(profileDir, 'profile.json');
  const profileStat = await ignoreExpectedError(() => lstat(profileFile), 'ENOENT', null);
  if (profileStat && (profileStat.isSymbolicLink() || !profileStat.isFile())) {
    throw new Error('本机 profile.json 必须是普通文件且不得为符号链接');
  }

  return {
    projectReal,
    projectId,
    descDir: descReal,
    profileDir,
    profileFile,
    exists: Boolean(profileStat),
  };
}

/** @param {any} existing
 * @param {Record<string, any>} args */
function buildNextService(existing, args) {
  const hasExisting = existing !== null;
  if (!hasExisting && args.origin === undefined) {
    throw new Error(`新增服务 "${args.serviceId}" 时必须提供 origin`);
  }
  const next = hasExisting ? structuredClone(existing) : { id: args.serviceId, origin: args.origin };
  if (args.origin !== undefined) next.origin = args.origin;
  if (args.label === null) delete next.label;
  else if (args.label !== undefined) next.label = args.label;
  if (args.aliases === null) delete next.aliases;
  else if (args.aliases !== undefined) next.aliases = [...new Set(args.aliases)];
  if (args.container === null) delete next.container;
  else if (args.container !== undefined) next.container = structuredClone(args.container);
  if (args.loginPath === null) delete next.loginPath;
  else if (args.loginPath !== undefined) next.loginPath = args.loginPath;
  if (args.loggedInCookie === null) delete next.loggedInCookie;
  else if (args.loggedInCookie !== undefined) next.loggedInCookie = args.loggedInCookie;
  return next;
}

/** @param {any} before
 * @param {any} after */
function computeServiceDiff(before, after) {
  const changedFields = [];
  const fields = ['origin', 'label', 'aliases', 'container', 'loginPath', 'loggedInCookie'];
  for (const field of fields) {
    const prevVal = before?.[field];
    const nextVal = after?.[field];
    if (!isDeepStrictEqual(prevVal, nextVal)) {
      changedFields.push(field);
    }
  }
  const action = before === null ? 'create' : (changedFields.length ? 'update' : 'noop');
  const diff = {
    before: before ? structuredClone(before) : null,
    after: structuredClone(after),
    changedFields,
  };
  const diffHash = createHash('sha256')
    .update(JSON.stringify({ serviceId: after.id, action, diff }))
    .digest('hex')
    .slice(0, 16);
  return { action, diff, diffHash };
}

/** @param {string} descDir */
async function readOptionalCanvas(descDir) {
  try {
    return (await read(path.join(descDir, 'canvas.json'))).data;
  } catch {
    return undefined;
  }
}

/** @param {any[]} services */
function checkServiceOriginOverlap(services) {
  const seen = new Map();
  const diagnostics = [];
  for (const [index, service] of (services ?? []).entries()) {
    const base = '/profile.json/services/' + index;
    const sources = [
      [service.origin, base + '/origin'],
      ...(service.aliases ?? []).map((/** @type {any} */ alias, /** @type {number} */ i) => [alias, base + '/aliases/' + i]),
    ];
    for (const [source, pointer] of sources) {
      if (seen.has(source) && seen.get(source) !== index) {
        diagnostics.push({ level: 'error', path: pointer, code: 'SERVICE_ORIGIN_OVERLAP', message: '多个服务登记了相同的来源' });
      }
      seen.set(source, index);
    }
  }
  return diagnostics;
}

/** @param {{ nextProfile: any, canvasData: any, profileDir: string, descDir: string }} params */
async function validateCandidateProfile({ nextProfile, canvasData, profileDir, descDir }) {
  const docIssues = validateDocument('profile', nextProfile);
  const serviceIssues = checkServiceOriginOverlap(nextProfile.services ?? []);
  const placeholderCanvas = { schema: SCHEMA_VERSION, title: 'placeholder', groups: [], pages: [], scenes: [], links: [] };
  const crossIssues = (await validate(
    { canvas: canvasData ?? placeholderCanvas, profile: nextProfile },
    { origin: 'local', profileDir, descDir, realpath },
  )).filter(item => canvasData || !item.path.startsWith('/canvas.json'));
  const combined = [...docIssues, ...serviceIssues, ...crossIssues];
  const errors = combined.filter(item => item.level === 'error');
  if (errors.length) {
    const unique = [...new Map(errors.map(item => [`${item.path}:${item.code}:${item.message}`, item])).values()];
    throw new Error('profile.json 校验失败，未落盘：\n' + unique.map(item => `${item.path} ${item.message}`).join('\n'));
  }
  return combined.filter(item => item.level === 'warning');
}

/** @param {any} svc @param {any} expectedService @param {string[]} changedFields @param {string | null} [beforeConfigHash] */
function isServiceSummarySynced(svc, expectedService, changedFields, beforeConfigHash = null) {
  if (!svc) return false;
  if (!expectedService) return true;
  if (beforeConfigHash && changedFields.length > 0 && svc.configHash === beforeConfigHash) return false;
  const expectEligible = isLoginEligibleService(expectedService);
  const expectCookieValid = isValidLoggedInCookieName(expectedService.loggedInCookie);
  const expectLoginPath = expectEligible ? expectedService.loginPath : undefined;
  const expectCookieCheck = expectEligible
    ? expectCookieValid
    : (isVisitorAuthCapableService(expectedService) && expectCookieValid ? true : undefined);
  if ((svc.loginPath ?? undefined) !== expectLoginPath) return false;
  if (svc.hasLoggedInCookieCheck !== expectCookieCheck) return false;
  if (changedFields.includes('label') && (svc.label ?? undefined) !== (expectedService.label ?? undefined)) return false;
  if (changedFields.includes('origin') && svc.proxy === false && svc.origin !== expectedService.origin) return false;
  if (changedFields.includes('container') && Boolean(svc.container) !== Boolean(expectedService.container)) return false;
  return true;
}

/** @param {URL} origin @param {string} projectReal @param {string} projectId */
async function resolveRegisteredProjectSlug(origin, projectReal, projectId) {
  if (!origin?.href) return { serverRunning: false, matchedSlug: null };
  const serverStatus = await fetchServerStatus(origin.href).catch((/** @type {unknown} */ err) => { logMcpStderr('检查服务配置热生效状态失败', err); return null; });
  if (!serverStatus?.ok) return { serverRunning: false, matchedSlug: null };
  if (Array.isArray(serverStatus.projects)) {
    for (const item of serverStatus.projects) {
      if (!item?.slug) continue;
      if (item.projectId === projectId || (item.projectDir && await samePath(item.projectDir, projectReal))) {
        return { serverRunning: true, matchedSlug: item.slug };
      }
    }
  }
  if (serverStatus.slug && (serverStatus.projectId === projectId || (serverStatus.projectDir && await samePath(serverStatus.projectDir, projectReal)))) {
    return { serverRunning: true, matchedSlug: serverStatus.slug };
  }
  return { serverRunning: true, matchedSlug: null };
}

/** @param {URL} origin @param {string} slug @param {string} targetServiceId */
async function queryLiveProjectService(origin, slug, targetServiceId) {
  const projectRes = await localRequest(origin.href, `/${slug}/api/status`, { timeoutMs: 1500 }).catch((/** @type {unknown} */ err) => { logMcpStderr('查询项目服务状态失败', err); return null; });
  const projectStatus = projectRes?.status === 200 && projectRes.json?.ok ? projectRes.json : null;
  if (!projectStatus || !Array.isArray(projectStatus.services)) return null;
  return projectStatus.services.find((/** @type {any} */ svc) => svc?.id === targetServiceId) ?? null;
}

/** @param {{ origin: URL, projectReal: string, projectId: string, targetServiceId: string, expectedService?: any, changedFields?: string[], beforeConfigHash?: string | null }} params */
async function probeHotReloadStatus({ origin, projectReal, projectId, targetServiceId, expectedService = null, changedFields = [], beforeConfigHash = null }) {
  const { serverRunning, matchedSlug } = await resolveRegisteredProjectSlug(origin, projectReal, projectId);
  if (!serverRunning) return { serverRunning: false, restarted: false, projectRegistered: false, effectiveImmediately: false };
  if (!matchedSlug) return { serverRunning: true, restarted: false, projectRegistered: false, effectiveImmediately: false };
  let visibleService = await queryLiveProjectService(origin, matchedSlug, targetServiceId);
  let synced = isServiceSummarySynced(visibleService, expectedService, changedFields, beforeConfigHash);
  if (!synced) {
    await delay(100);
    visibleService = await queryLiveProjectService(origin, matchedSlug, targetServiceId);
    synced = isServiceSummarySynced(visibleService, expectedService, changedFields, beforeConfigHash);
  }
  return {
    serverRunning: true,
    restarted: false,
    projectRegistered: true,
    effectiveImmediately: synced,
  };
}

/** @param {{ project: string, origin: URL, profile?: string, miyooHomeDir?: string, args: Record<string, any> }} params */
export async function configureService({ project, origin, profile, miyooHomeDir, args }) {
  validateServiceArgs(args);
  const target = await resolveSafeProfileTarget({ project, profile, miyooHomeDir });
  const canvasData = await readOptionalCanvas(target.descDir);

  const computeProposal = async () => {
    let profileRead = null;
    try {
      profileRead = await read(target.profileFile);
    } catch (error) {
      if (/** @type {{ code?: unknown } | null} */ (error)?.code !== 'ENOENT') throw error;
    }
    const baseProfile = profileRead
      ? structuredClone(profileRead.data)
      : {
          schema: SCHEMA_VERSION,
          id: target.projectId,
          codeRoot: target.projectReal,
          services: [],
        };
    const services = Array.isArray(baseProfile.services) ? [...baseProfile.services] : [];
    const index = services.findIndex(item => item?.id === args.serviceId);
    const existing = index >= 0 ? services[index] : null;
    const nextService = buildNextService(existing, args);
    if (index >= 0) services[index] = nextService;
    else services.push(nextService);
    const nextProfile = { ...baseProfile, services };
    const warnings = await validateCandidateProfile({
      nextProfile,
      canvasData,
      profileDir: target.profileDir,
      descDir: target.descDir,
    });
    const { action, diff, diffHash } = computeServiceDiff(existing, nextService);
    return { profileRead, nextProfile, nextService, action, diff, diffHash, warnings };
  };

  if (args.confirm !== true) {
    const proposal = await computeProposal();
    return {
      ok: true,
      applied: false,
      requiresConfirmation: true,
      action: proposal.action,
      serviceId: args.serviceId,
      diff: proposal.diff,
      diffHash: proposal.diffHash,
      ...(proposal.warnings.length ? { warnings: proposal.warnings } : {}),
      nextStep: proposal.action === 'noop'
        ? '目标服务配置与当前一致，无需落盘。'
        : '请先向用户展示上述 diff 变更差异并取得确认；确认后以相同参数并传入 confirm: true 与 diffHash 再次调用 miyoo_configure_service 落盘。',
    };
  }

  /** @type {any} */ let committed = null;
  let rejected = null;
  /** @type {string | null} */
  let beforeConfigHash = null;
  await retryConflict(async () => {
    const proposal = await computeProposal();
    const fastTrack = canFastTrackCreateLoopbackService(args, proposal.action);
    if (!fastTrack && (!args.diffHash || args.diffHash !== proposal.diffHash)) {
      rejected = {
        ok: false,
        applied: false,
        requiresConfirmation: true,
        code: !args.diffHash ? 'DIFF_HASH_REQUIRED' : 'DIFF_HASH_MISMATCH',
        message: !args.diffHash
          ? '确认落盘必须提供预览阶段返回的 diffHash，请先向用户展示 diff 并在确认后附带 diffHash 重试。'
          : `变更差异已漂移（期望 diffHash=${args.diffHash}，当前=${proposal.diffHash}），请重新预览确认后再落盘。`,
        action: proposal.action,
        serviceId: args.serviceId,
        diff: proposal.diff,
        diffHash: proposal.diffHash,
        ...(proposal.warnings.length ? { warnings: proposal.warnings } : {}),
        nextStep: '请先向用户展示最新 diff 变更差异并取得确认；确认后以相同参数并传入 confirm: true 与最新 diffHash 再次调用 miyoo_configure_service 落盘。',
      };
      return;
    }
    if (proposal.action !== 'noop') {
      if (proposal.action === 'update' && beforeConfigHash === null && origin?.href) {
        const reg = await resolveRegisteredProjectSlug(origin, target.projectReal, target.projectId);
        if (reg.serverRunning && reg.matchedSlug) {
          const prevSvc = await queryLiveProjectService(origin, reg.matchedSlug, args.serviceId);
          if (typeof prevSvc?.configHash === 'string') beforeConfigHash = prevSvc.configHash;
        }
      }
      await mkdir(target.profileDir, { recursive: true });
      if (proposal.profileRead) {
        await patch(
          target.profileFile,
          draft => {
            const list = Array.isArray(draft.services) ? [...draft.services] : [];
            const idx = list.findIndex(item => item?.id === args.serviceId);
            if (idx >= 0) list[idx] = proposal.nextService;
            else list.push(proposal.nextService);
            draft.services = list;
          },
          { expectedEtag: proposal.profileRead.etag },
        );
      } else {
        await write(target.profileFile, proposal.nextProfile, { expectedEtag: null });
      }
    }
    committed = { ...proposal, fastTrack };
  });

  if (rejected) return rejected;

  if (!committed) throw new Error('服务配置写入失败');
  const hotReload = await probeHotReloadStatus({
    origin,
    projectReal: target.projectReal,
    projectId: target.projectId,
    targetServiceId: args.serviceId,
    expectedService: committed.nextService,
    changedFields: committed.diff.changedFields,
    beforeConfigHash,
  });
  return {
    ok: true,
    applied: true,
    ...(committed.fastTrack ? { fastTrack: true } : {}),
    action: committed.action,
    serviceId: args.serviceId,
    diff: committed.diff,
    diffHash: committed.diffHash,
    service: committed.nextService,
    ...(committed.warnings.length ? { warnings: committed.warnings } : {}),
    hotReload,
  };
}

/** Dispatch local profile service/container configuration MCP tools. */
/** @param {string} toolName
 * @param {Record<string, any>} args
 * @param {import('../mcp-types.mjs').McpToolContext} ctx */
export async function handleServiceTool(toolName, args, ctx) {
  if (toolName === 'miyoo_configure_service') {
    return ctx.runSerializedWrite(() => configureService({
      project: ctx.project,
      origin: ctx.origin,
      profile: ctx.profile,
      miyooHomeDir: ctx.miyooHomeDir,
      args,
    }));
  }
  throw new Error('未知工具：' + toolName);
}
