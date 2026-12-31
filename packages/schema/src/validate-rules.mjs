import path from 'node:path';
import { isSystemReservedServiceId } from './board-subdomain.mjs';
import { boardDeclaresAppContext, findContainerPrototypePollution, validateSafeAreaAdapt } from './container.mjs';
import { pointerPart } from './json.mjs';
import { devicePresets } from './layout/devices.mjs';
import { iconNameSet } from './layout/icon-names.mjs';
import { isValidSceneNavIcon } from './layout/scene-icons.mjs';
import { SOURCE_KINDS, isLiveWebLikeSource, isProxiedServiceSource } from './surface-model.mjs';
import {
  ALLOWED_CANVAS_IDENTITY_KEYS,
  checkBindingSecurity,
  checkProfileIdentities,
  checkRepoCredentials,
} from './validate-credentials.mjs';
import {
  FRAME_ID_PATTERN,
  FRAME_PATH_PATTERN,
  checkFields,
  effectiveEnum,
  httpUrl,
  isValidServicePath,
  issue,
  schemas,
  validateSourceStructure,
} from './validate-schema.mjs';

/**
 * @typedef {import('./validate.mjs').ValidationContext} ValidationContext
 * @typedef {import('./schema-types.d.mts').DocumentSchemaMap} DocumentSchemaMap
 */

const devices = new Set(Object.keys(devicePresets));
const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
export const overrideKeys = ['source', 'status', 'theme', 'device', 'context'];

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {string} value */
function absoluteOnAnyPlatform(value) {
  return path.posix.isAbsolute(value) || path.win32.isAbsolute(value) || /^[a-z]:/i.test(value);
}

/** @param {string} base @param {string} target */
export function within(base, target) {
  const relative = path.relative(base, target);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

/** @param {string} value */
function pathSegments(value) {
  return value.replaceAll('\\', '/');
}

/**
 * @param {ValidationContext} ctx
 * @param {string} field
 * @param {unknown} value
 * @param {string} at
 */
function checkEnumValue(ctx, field, value, at) {
  if (value === undefined) return;
  const effective = effectiveEnum(field, value);
  if (effective !== value) {
    ctx.warning(at, 'ENUM_UNKNOWN', '未知枚举值，回退为' + (effective ?? '不启用'));
  }
}

/** @param {ValidationContext} ctx @param {string} value @param {string} at */
function registerOrigin(ctx, value, at) {
  if (typeof value !== 'string') return;
  const url = httpUrl(value);
  if (!url || url.origin !== value) {
    ctx.error(at, 'ORIGIN_NOT_PURE', '服务地址必须是规范的 HTTP(S) 来源');
  } else {
    if (ctx.allowNonLoopback !== true && !loopback.has(url.hostname)) {
      ctx.error(at, 'ORIGIN_NOT_LOOPBACK', '非回环服务来源需要本机显式允许');
    }
    ctx.origins.add(url.origin);
  }
}

/** @param {ValidationContext} ctx @param {string | undefined} id @param {string} at @param {string[]} types @param {string} [wrongTypeCode] */
function checkContentRef(ctx, id, at, types, wrongTypeCode = 'REF_DANGLING') {
  if (id === undefined || typeof id !== 'string') return;
  if (!ctx.ids.has(id)) ctx.error(at, 'REF_DANGLING', '引用的 ID 不存在');
  else if (!types.includes(/** @type {string} */ (ctx.ids.get(id)))) ctx.error(at, wrongTypeCode, '引用目标的类型不符');
}

/** @param {ValidationContext} ctx @param {unknown} value @param {string} at */
function checkDevicePreset(ctx, value, at) {
  const profile = ctx.valid.profile;
  if (typeof value === 'string' && !devices.has(value) && !Object.hasOwn(profile?.devices ?? {}, value) && profile) {
    ctx.warning(at, 'DEVICE_PRESET_UNKNOWN', '设备预设未登记，回退为默认设备');
  }
}

/** @param {ValidationContext} ctx @param {string | undefined} value @param {string} at @param {string} base @param {boolean} permitsUrl @param {boolean} [resolveFile] */
function checkAsset(ctx, value, at, base, permitsUrl, resolveFile = true) {
  if (value === undefined || typeof value !== 'string') return;
  if (permitsUrl && /^https?:/i.test(value)) {
    if (!httpUrl(value)) ctx.error(at, 'STRUCTURE_INVALID', '图片 URL 格式无效');
    return;
  }
  const normalized = pathSegments(value);
  const target = path.resolve(base, normalized);
  if (absoluteOnAnyPlatform(value) || /\p{Cc}/u.test(value) || !within(base, target)) {
    ctx.error(at, 'PATH_ESCAPES_BASE', '路径必须指向基目录内的文件');
    return;
  }
  if (permitsUrl && /^[a-z][a-z0-9+.-]*:/i.test(value)) {
    ctx.error(at, 'STRUCTURE_INVALID', '图片 URL 只支持 HTTP(S)');
    return;
  }
  if (ctx.realpath && resolveFile) ctx.tasks.push({ base, target, at });
}

/** @param {ValidationContext} ctx @param {boolean} trustedProfileSupplied @param {Partial<Record<keyof DocumentSchemaMap, unknown>>} project */
export function validateProfileSection(ctx, trustedProfileSupplied, project) {
  const { profile, canvas } = ctx.valid;
  if (profile) {
    if (typeof profile.codeRoot === 'string' && profile.codeRoot && !absoluteOnAnyPlatform(profile.codeRoot) && pathSegments(profile.codeRoot).split('/').includes('..')) {
      ctx.warning('/profile.json/codeRoot', 'CODEROOT_RELATIVE_ESCAPE', '相对代码根目录含上级路径，请确认来源可信');
    }
    for (const [index, service] of (profile.services ?? []).entries()) {
      if (!isPlainObject(service)) continue;
      const at = '/profile.json/services/' + index;
      if (typeof service.id === 'string' && service.id) {
        if (isSystemReservedServiceId(service.id)) {
          ctx.error(at + '/id', 'SERVICE_ID_RESERVED', '系统保留服务 ID 禁止在 profile.json 中覆盖');
        } else if (ctx.services.has(service.id)) {
          ctx.error(at + '/id', 'ID_DUPLICATE', '服务 ID 重复');
        }
        ctx.services.set(service.id, service);
      }
      registerOrigin(ctx, service.origin, at + '/origin');
      if (Array.isArray(service.aliases)) {
        service.aliases.forEach(/** @param {any} alias @param {number} number */ (alias, number) => registerOrigin(ctx, alias, at + '/aliases/' + number));
      }
      if (service.proxy === false) ctx.warning(at + '/proxy', 'DIRECT_LOSES_LAX_COOKIES', '跨站直连可能无法携带 SameSite=Lax Cookie');
      checkEnumValue(ctx, 'themeVia', service.themeVia, at + '/themeVia');
      checkEnumValue(ctx, 'service.safeAreaMode', service.safeAreaMode, at + '/safeAreaMode');
      checkEnumValue(ctx, 'writes.mode', service.writes?.mode, at + '/writes/mode');
      if (Array.isArray(service.writes?.allow)) {
        service.writes.allow.forEach(/** @param {any} rule @param {number} number */ (rule, number) => checkEnumValue(ctx, 'writes.match', rule?.match, at + '/writes/allow/' + number + '/match'));
      }
    }
    if (Object.hasOwn(profile, 'agentBindings') && Object.hasOwn(profile, 'x-agent-bindings')) {
      ctx.error('/profile.json/agentBindings', 'AGENT_BINDINGS_CONFLICT', '本机 profile.json 禁止同时配置 agentBindings 与 x-agent-bindings');
    }
    if (profile.agentBindings?.projectId && profile.id && profile.agentBindings.projectId !== profile.id) {
      ctx.error('/profile.json/agentBindings/projectId', 'PROJECT_ID_MISMATCH', 'Agent 绑定所属项目与 profile.id 不一致');
    }
    if (profile.agentBindings) {
      for (const serviceId of Object.keys(profile.agentBindings.services ?? {})) {
        if (!ctx.services.has(serviceId)) {
          ctx.warning('/profile.json/agentBindings/services/' + pointerPart(serviceId), 'AGENT_BINDING_SERVICE_MISSING', 'Agent 绑定引用的服务未在 profile.services 中登记');
        }
      }
      checkBindingSecurity(profile.agentBindings, '/profile.json/agentBindings', ctx.error);
    }
    if (profile['x-agent-bindings']) checkBindingSecurity(profile['x-agent-bindings'], '/profile.json/x-agent-bindings', ctx.error);
    checkProfileIdentities(profile.identities, ctx.error);
  }
  if (canvas && !trustedProfileSupplied && project.profile === undefined) {
    ctx.report('info', '/profile.json', 'LOCAL_PROFILE_MISSING', '未指定可信本机配置，跳过服务登记检查');
  }
}

/** @param {ValidationContext} ctx @param {any} context @param {string} at */
function checkContext(ctx, context, at) {
  if (!context || typeof context !== 'object') return;
  checkEnumValue(ctx, 'context.orientation', context.orientation, at + '/orientation');
  checkEnumValue(ctx, 'context.navigation', context.navigation, at + '/navigation');
  checkEnumValue(ctx, 'context.safeAreaMode', context.safeAreaMode, at + '/safeAreaMode');
  if (context.safeAreaAdapt !== undefined) {
    const checked = validateSafeAreaAdapt(context.safeAreaAdapt, at + '/safeAreaAdapt');
    if (!checked.ok) {
      for (const issue of checked.issues) ctx.error(issue.path, issue.code, issue.message);
    }
  }
  const tabBar = context.tabBar;
  if (!tabBar || typeof tabBar !== 'object' || !Array.isArray(tabBar.items)) return;
  const seenIds = new Set();
  for (const [index, item] of tabBar.items.entries()) {
    if (!item || typeof item !== 'object') continue;
    const itemAt = at + '/tabBar/items/' + index;
    if (typeof item.id === 'string') {
      if (seenIds.has(item.id)) ctx.warning(itemAt + '/id', 'TAB_ID_DUPLICATE', 'Tab ID 重复，切换与激活将取首项');
      else seenIds.add(item.id);
    }
    if (typeof item.icon === 'string' && !iconNameSet.has(item.icon)) ctx.warning(itemAt + '/icon', 'TAB_ICON_UNKNOWN', '未知图标名，回退为 LayoutGrid');
    if (item.path !== undefined && !isValidServicePath(item.path)) {
      ctx.warning(itemAt + '/path', 'TAB_ITEM_PATH_INVALID', 'Tab 目标路径必须是同服务相对路径，当前按未配置页面处理');
    }
  }
  if (tabBar.active !== undefined && !seenIds.has(tabBar.active)) {
    ctx.warning(at + '/tabBar/active', 'TAB_ACTIVE_UNKNOWN', 'tabBar.active 未匹配任何项，回退为第一项');
  }
}

/** @param {ValidationContext} ctx @param {any} source @param {string} at */
function checkDirectUrlField(ctx, source, at) {
  if (typeof source.url !== 'string') return;
  const parsedUrl = httpUrl(source.url);
  if (source.service !== undefined || source.path !== undefined) {
    ctx.error(at, 'SOURCE_BOTH_FORMS', '服务路径与绝对 URL 只能填一种');
  } else if (parsedUrl && ctx.origins.has(parsedUrl.origin)) {
    ctx.warning(at + '/url', 'SOURCE_URL_MATCHES_SERVICE', '来源已登记，请改用 service 和 path');
  } else {
    ctx.warning(at + '/url', 'SOURCE_DIRECT_URL', '绝对 URL 使用无桥直连');
    if (parsedUrl && (!loopback.has(parsedUrl.hostname) || parsedUrl.protocol !== 'http:')) {
      ctx.warning(at + '/url', 'DIRECT_LOSES_LAX_COOKIES', '跨站直连受第三方 Cookie 隔离限制，可能无法携带 SameSite=Lax Cookie');
    }
  }
}

/** @param {ValidationContext} ctx @param {any} source @param {string} at */
function checkSourceInContext(ctx, source, at) {
  if (!source) return;
  const profile = ctx.valid.profile;
  checkEnumValue(ctx, 'source.kind', source.kind, at + '/kind');
  if (source.kind === 'image') {
    checkAsset(ctx, source.src, at + '/src', ctx.imageBase, true);
    return;
  }
  if (source.kind === 'frame') {
    const validId = typeof source.frameId === 'string' && FRAME_ID_PATTERN.test(source.frameId);
    const validPath = typeof source.path === 'string' && FRAME_PATH_PATTERN.test(source.path);
    if (!validId) ctx.error(at + '/frameId', 'STRUCTURE_INVALID', 'frameId 格式无效');
    if (!validPath) ctx.error(at + '/path', 'PATH_ESCAPES_BASE', 'frame 路径必须为 frames/<frameId>.html');
    if (validId && validPath && source.path !== `frames/${source.frameId}.html`) {
      ctx.error(at + '/path', 'FRAME_PATH_MISMATCH', 'frame 路径必须与 frameId 一致（frames/<frameId>.html）');
    }
    return;
  }
  if (source.kind === 'miniapp') {
    if (source.snapshotSrc !== undefined) checkAsset(ctx, source.snapshotSrc, at + '/snapshotSrc', ctx.imageBase, true);
    if (source.uiTreeRef !== undefined) checkAsset(ctx, source.uiTreeRef, at + '/uiTreeRef', ctx.imageBase, false);
    if (source.packageDir !== undefined) checkAsset(ctx, source.packageDir, at + '/packageDir', ctx.codeBase, false, Boolean(profile));
    if (source.url !== undefined) checkDirectUrlField(ctx, source, at);
    else if (source.service !== undefined || source.path !== undefined) {
      if (!source.service || !source.path) ctx.error(at, 'STRUCTURE_INVALID', '小程序接入开发服务时必须同时填写 service 与 path');
      else if (profile && !ctx.services.has(source.service)) ctx.warning(at + '/service', 'SERVICE_UNREGISTERED', '服务未登记，场景按占位处理');
    }
    return;
  }
  if (source.kind === 'native-app') {
    if (source.snapshotSrc !== undefined) checkAsset(ctx, source.snapshotSrc, at + '/snapshotSrc', ctx.imageBase, true);
    if (source.uiTreeRef !== undefined) checkAsset(ctx, source.uiTreeRef, at + '/uiTreeRef', ctx.imageBase, false);
    if (source.liveAttach?.service !== undefined && profile && !ctx.services.has(source.liveAttach.service)) {
      ctx.warning(at + '/liveAttach/service', 'SERVICE_UNREGISTERED', '服务未登记，场景按占位处理');
    }
    return;
  }
  if (source.kind !== 'url') return;
  if (source.url !== undefined) checkDirectUrlField(ctx, source, at);
  else if (profile && !ctx.services.has(source.service)) ctx.warning(at + '/service', 'SERVICE_UNREGISTERED', '服务未登记，场景按占位处理');
}

const KNOWN_SOURCE_KIND_SET = new Set(SOURCE_KINDS);

/**
 * 校验单个画板 `source` 对象（单一真源：`canvas.schema.json#/$defs/source` 结构校验 + 语义规则校验）。
 * @param {unknown} source
 * @param {{
 *   at?: string,
 *   allowedKinds?: Iterable<string> | null,
 *   rejectUnknownFields?: boolean,
 *   allowUnknownKind?: boolean,
 *   imageBase?: string,
 *   codeBase?: string,
 *   services?: Map<string, Record<string, unknown>> | null,
 *   origins?: Set<string> | null,
 *   profile?: Record<string, unknown> | null,
 * }} [options]
 * @returns {{ ok: boolean, issues: import('./validate-schema.mjs').ValidationIssue[], errors: import('./validate-schema.mjs').ValidationIssue[] }}
 */
export function checkSource(source, options = {}) {
  const at = typeof options.at === 'string' && options.at ? options.at : '/source';
  /** @type {import('./validate-schema.mjs').ValidationIssue[]} */
  const issues = [];
  const finish = () => {
    const errors = issues.filter(item => item.level === 'error');
    return { ok: errors.length === 0, issues, errors };
  };
  if (!isPlainObject(source)) {
    issues.push(issue('error', at, 'STRUCTURE_INVALID', '场景来源必须是对象'));
    return finish();
  }
  const kind = source.kind;
  if (options.allowedKinds != null) {
    const allowed = new Set(options.allowedKinds);
    if (typeof kind !== 'string' || !allowed.has(kind)) {
      issues.push(issue('error', at + '/kind', 'STRUCTURE_INVALID', `场景来源 kind 必须是 ${[...allowed].join('、')}`));
      return finish();
    }
  } else if (typeof kind !== 'string' || (!options.allowUnknownKind && !KNOWN_SOURCE_KIND_SET.has(kind))) {
    issues.push(issue('error', at + '/kind', 'STRUCTURE_INVALID', `未知的场景来源类型：${String(kind ?? '')}`));
    return finish();
  }

  for (const structural of validateSourceStructure(source, at)) {
    issues.push(structural);
  }
  /** @type {ValidationContext} */
  const standaloneCtx = {
    issues,
    report: (level, p, code, message) => issues.push(issue(level, p, code, message)),
    error: (p, code, message) => issues.push(issue('error', p, code, message)),
    warning: (p, code, message) => issues.push(issue('warning', p, code, message)),
    tasks: [],
    valid: { profile: options.profile ?? null },
    parsedDocs: {},
    services: options.services ?? new Map(),
    origins: options.origins ?? new Set(),
    ids: new Map(),
    identityIds: new Set(),
    canvasServiceContainers: new Map(),
    annotationIds: new Set(),
    allowNonLoopback: true,
    imageBase: options.imageBase || '/virtual-canvas',
    codeBase: options.codeBase || '/virtual-project',
    realpath: undefined,
  };
  checkSourceInContext(standaloneCtx, source, at);
  if (options.rejectUnknownFields) {
    checkFields(source, schemas.canvas.$defs.source, schemas.canvas, at, (_level, p, code) => {
      if (code === 'UNKNOWN_FIELD') issues.push(issue('error', p, 'PATCH_INVALID', '补丁字段无效'));
    });
  }
  return finish();
}

/** @param {ValidationContext} ctx @param {any} scene */
function isUnproxiedUrl(ctx, scene) {
  const source = scene.source;
  const service = isProxiedServiceSource(source) ? ctx.services.get(source.service) : undefined;
  return !isProxiedServiceSource(source) || (ctx.valid.profile && (!service || service.proxy === false));
}

/** @param {ValidationContext} ctx @param {any} scene @param {string} at */
function checkSceneScenarioData(ctx, scene, at) {
  if (!scene.data || typeof scene.data !== 'object') return;
  const profile = ctx.valid.profile;
  const identityId = typeof scene.data.identity === 'string' && scene.data.identity ? scene.data.identity : null;
  const mockId = typeof scene.data.mock === 'string' && scene.data.mock ? scene.data.mock : null;
  if (identityId) {
    const hasLocalCred = Boolean(profile?.identities && Object.hasOwn(profile.identities, identityId));
    if (!ctx.identityIds.has(identityId) && !hasLocalCred) ctx.warning(at + '/data/identity', 'IDENTITY_UNREGISTERED', '场景身份未在项目 identities 中登记');
    if (isLiveWebLikeSource(scene.source) && isUnproxiedUrl(ctx, scene)) {
      ctx.warning(at + '/data/identity', 'IDENTITY_REQUIRES_PROXY', '场景身份隔离在代理层生效，直连画板无法切换账号凭据');
    }
  }
  if (mockId && isLiveWebLikeSource(scene.source) && isUnproxiedUrl(ctx, scene)) {
    ctx.warning(at + '/data/mock', 'MOCK_REQUIRES_PROXY', '接口模拟在代理层生效，直连画板无法触发接口模拟');
  }
}

/** @param {ValidationContext} ctx @param {any} scene @param {string} at */
function checkSceneHostAndContainer(ctx, scene, at) {
  const host = scene.context?.host;
  const isDirectOrUnbridged = scene.embed?.bridge === false || isUnproxiedUrl(ctx, scene);
  if (typeof host === 'string' && host.startsWith('app-') && scene.source?.kind === 'url' && isDirectOrUnbridged) {
    ctx.warning(at + '/context/host', 'APP_HOST_WITHOUT_BRIDGE', 'App 宿主上下文（app-*）需要画布代理注入桥，直连或无桥模式无法向页面注入原生容器与安全区能力');
  }
  if (scene.source?.kind !== 'url' || !scene.source.service || !boardDeclaresAppContext(scene.context)) return;
  if (!ctx.valid.profile || !ctx.services.has(scene.source.service)) return;
  const localService = ctx.services.get(scene.source.service);
  const effectiveContainer = (localService && Object.hasOwn(localService, 'container') && localService.container !== undefined)
    ? localService.container
    : (ctx.canvasServiceContainers.get(scene.source.service) ?? null);
  if (effectiveContainer) return;
  ctx.warning(at + '/context', 'SERVICE_CONTAINER_MISSING',
    `画板「${scene.id}」声明了 App 上下文，但服务「${scene.source.service}」缺少容器适配器（container）配置，请在 canvas.json 的 services 或本机 profile.json 中配置 container`);
}

/** @param {ValidationContext} ctx */
export function registerCanvasIds(ctx) {
  const { canvas, profile } = ctx.valid;
  if (!canvas) return;
  for (const type of ['groups', 'pages', 'scenes', 'links', 'elements']) {
    (canvas[type] ?? []).forEach(/** @param {any} entry @param {number} index */ (entry, index) => {
      const id = isPlainObject(entry) ? entry.id : undefined;
      if (typeof id !== 'string' || !id) return;
      if (ctx.ids.has(id)) ctx.error('/canvas.json/' + type + '/' + index + '/id', 'ID_DUPLICATE', '内容 ID 重复');
      else ctx.ids.set(id, type);
    });
  }
  for (const sceneId of Object.keys(isPlainObject(profile?.agentBindings?.scenes) ? profile.agentBindings.scenes : {})) {
    if (ctx.ids.get(sceneId) !== 'scenes') {
      ctx.warning('/profile.json/agentBindings/scenes/' + pointerPart(sceneId), 'AGENT_BINDING_SCENE_MISSING', 'Agent 绑定引用的画板不存在');
    }
  }
}

/** @param {ValidationContext} ctx */
export function validateCanvasServicesAndIdentities(ctx) {
  const { canvas } = ctx.valid;
  checkRepoCredentials(canvas, '/canvas.json', ctx.error);
  const seenCanvasServices = new Set();
  for (const [index, service] of (canvas.services ?? []).entries()) {
    if (!isPlainObject(service)) continue;
    const at = '/canvas.json/services/' + index;
    if (typeof service.id === 'string' && service.id) {
      if (isSystemReservedServiceId(service.id)) {
        ctx.error(at + '/id', 'SERVICE_ID_RESERVED', '系统保留服务 ID 禁止在 canvas.json 中声明');
      } else if (seenCanvasServices.has(service.id)) {
        ctx.error(at + '/id', 'ID_DUPLICATE', '项目服务容器声明的 ID 重复');
      } else {
        seenCanvasServices.add(service.id);
        if (isPlainObject(service.container)) ctx.canvasServiceContainers.set(service.id, service.container);
      }
    }
    if (isPlainObject(service.container)) {
      for (const hit of findContainerPrototypePollution(service.container, at + '/container')) ctx.error(hit.path, hit.code, hit.message);
    }
    checkEnumValue(ctx, 'service.safeAreaMode', service.safeAreaMode, at + '/safeAreaMode');
  }
  checkDevicePreset(ctx, canvas.defaults?.device, '/canvas.json/defaults/device');
  checkEnumValue(ctx, 'context.orientation', canvas.defaults?.orientation, '/canvas.json/defaults/orientation');
  checkEnumValue(ctx, 'theme', canvas.defaults?.theme, '/canvas.json/defaults/theme');
  let defaultIdentityCount = 0;
  for (const [index, identity] of (canvas.identities ?? []).entries()) {
    if (!isPlainObject(identity)) continue;
    const at = '/canvas.json/identities/' + index;
    if (typeof identity.id === 'string' && identity.id) {
      if (ctx.identityIds.has(identity.id)) ctx.error(at + '/id', 'ID_DUPLICATE', '场景身份 ID 重复');
      else ctx.identityIds.add(identity.id);
    }
    for (const key of Object.keys(identity)) {
      if (ALLOWED_CANVAS_IDENTITY_KEYS.has(key)) continue;
      const fieldAt = at + '/' + pointerPart(key);
      if (!ctx.issues.some(item => item.level === 'error' && item.path === fieldAt)) {
        ctx.error(fieldAt, 'IDENTITY_FIELD_NOT_ALLOWED', 'canvas.json 的 identities 仅允许 id、name、description、isDefault 字段');
      }
    }
    if (identity.isDefault === true) {
      defaultIdentityCount += 1;
      if (defaultIdentityCount > 1) ctx.warning(at + '/isDefault', 'IDENTITY_MULTIPLE_DEFAULT', '多个场景身份标记为默认，将取首个默认身份');
    }
  }
}

/** @param {ValidationContext} ctx */
export function validateCanvasGroupsAndPages(ctx) {
  const { canvas } = ctx.valid;
  const groupsById = new Map((canvas.groups ?? []).map(/** @param {any} group */ group => [group.id, group]));
  for (const [index, group] of (canvas.groups ?? []).entries()) {
    const at = '/canvas.json/groups/' + index;
    checkEnumValue(ctx, 'group.kind', group.kind, at + '/kind');
    if (group.navIcon !== undefined && !isValidSceneNavIcon(group.navIcon)) ctx.warning(at + '/navIcon', 'ENUM_UNKNOWN', '未知的场景导航图标，回退为默认图标');
    if (group.category !== undefined) {
      if (typeof group.category !== 'string' || !group.category.trim() || group.category !== group.category.trim() || group.category.length > 64) {
        ctx.error(at + '/category', 'STRUCTURE_INVALID', '场景分组 category 必须是 1–64 字且无首尾空白的非空字符串');
      } else if (group.kind === 'section' || group.parent) {
        ctx.error(at + '/category', 'STRUCTURE_INVALID', '画布 Section 不支持设置导航分组 category');
      }
    }
    if (group.defaults) {
      checkDevicePreset(ctx, group.defaults.device, at + '/defaults/device');
      checkEnumValue(ctx, 'context.orientation', group.defaults.orientation, at + '/defaults/orientation');
      checkEnumValue(ctx, 'theme', group.defaults.theme, at + '/defaults/theme');
    }
    if (group.parent) {
      if (group.kind !== 'section') ctx.error(at + '/parent', 'PARENT_INVALID', 'v0 分组不能有父节点');
      else {
        const parentGroup = groupsById.get(group.parent);
        if (!parentGroup || group.parent === group.id || parentGroup.kind === 'section' || parentGroup.parent) {
          ctx.error(at + '/parent', 'PARENT_INVALID', 'Section 的父节点必须是顶层场景分组');
        }
      }
    }
  }
  for (const [index, page] of (canvas.pages ?? []).entries()) {
    checkContentRef(ctx, page.parent, '/canvas.json/pages/' + index + '/parent', ['groups'], 'PARENT_INVALID');
  }
}

/** @param {ValidationContext} ctx */
export function validateCanvasEntitiesAndLayout(ctx) {
  const { canvas, layout, profile } = ctx.valid;
  for (const [index, scene] of (canvas.scenes ?? []).entries()) {
    if (!isPlainObject(scene)) continue;
    const at = '/canvas.json/scenes/' + index;
    checkContentRef(ctx, scene.parent, at + '/parent', ['pages', 'groups'], 'PARENT_INVALID');
    checkContentRef(ctx, scene.variantOf, at + '/variantOf', ['scenes']);
    if (typeof scene.id === 'string' && scene.variantOf === scene.id) ctx.error(at + '/variantOf', 'VARIANT_SELF_REFERENCE', '变体必须引用另一场景');
    checkDevicePreset(ctx, scene.device, at + '/device');
    checkEnumValue(ctx, 'scene.status', scene.status, at + '/status');
    checkEnumValue(ctx, 'theme', scene.theme, at + '/theme');
    checkEnumValue(ctx, 'data.mode', scene.data?.mode, at + '/data/mode');
    checkContext(ctx, scene.context, at + '/context');
    if (isPlainObject(scene.source)) checkSourceInContext(ctx, scene.source, at + '/source');
    checkSceneScenarioData(ctx, scene, at);
    checkSceneHostAndContainer(ctx, scene, at);
    checkAsset(ctx, scene.poster, at + '/poster', ctx.imageBase, true);
    if (Array.isArray(scene.code)) {
      scene.code.forEach(/** @param {any} location @param {number} number */ (location, number) => {
        checkAsset(ctx, location?.path, at + '/code/' + number + '/path', ctx.codeBase, false, Boolean(profile));
      });
    }
  }
  for (const [index, link] of (canvas.links ?? []).entries()) {
    if (!isPlainObject(link)) continue;
    const at = '/canvas.json/links/' + index;
    checkEnumValue(ctx, 'link.kind', link.kind, at + '/kind');
    checkEnumValue(ctx, 'link.anchor.side', link.anchor?.side, at + '/anchor/side');
    for (const end of ['from', 'to']) checkContentRef(ctx, link[end], at + '/' + end, ['scenes'], 'LINK_ENDPOINT_NOT_SCENE');
  }
  for (const [index, element] of (canvas.elements ?? []).entries()) {
    if (!isPlainObject(element)) continue;
    const at = '/canvas.json/elements/' + index;
    if (element.kind === 'image') {
      if (typeof element.src !== 'string' || !element.src) ctx.error(at + '/src', 'STRUCTURE_INVALID', '图片元素缺少 src 字段');
      else checkAsset(ctx, element.src, at + '/src', ctx.imageBase, true);
    }
  }
  /** @param {string | undefined} id @param {string} at */
  const layoutRef = (id, at) => {
    if (typeof id === 'string' && id && (!ctx.ids.has(id) || ctx.ids.get(id) === 'links')) ctx.warning(at, 'LAYOUT_KEY_DANGLING', '布局引用的节点不存在');
  };
  for (const id of Object.keys(isPlainObject(layout?.nodes) ? layout.nodes : {})) layoutRef(id, '/layout.json/nodes/' + pointerPart(id));
  layoutRef(layout?.view?.focus, '/layout.json/view/focus');
}

/** @param {ValidationContext} ctx */
export function validateAnnotationsAndChanges(ctx) {
  const { canvas, annotations, changes } = ctx.valid;
  for (const [index, annotation] of (annotations?.items ?? []).entries()) {
    if (!isPlainObject(annotation)) continue;
    const at = '/annotations.json/items/' + index;
    if (typeof annotation.id === 'string' && annotation.id) {
      if (ctx.annotationIds.has(annotation.id)) ctx.error(at + '/id', 'ID_DUPLICATE', '标注 ID 重复');
      ctx.annotationIds.add(annotation.id);
    }
    if (typeof annotation.text === 'string' && !annotation.text.trim()) ctx.warning(at + '/text', 'ANNOTATION_TEXT_EMPTY', '标注内容为空');
    checkEnumValue(ctx, 'annotation.status', annotation.status, at + '/status');
    if (canvas && typeof annotation.scene === 'string' && ctx.ids.get(annotation.scene) !== 'scenes') ctx.warning(at + '/scene', 'ANNOTATION_SCENE_MISSING', '标注的场景不存在，渲染为孤立标注');
  }
  if (!changes) return;
  const changeItemIds = new Set();
  for (const [index, entry] of (changes.items ?? []).entries()) {
    if (!isPlainObject(entry)) continue;
    const at = '/changes.json/items/' + index;
    if (typeof entry.id === 'string' && entry.id) {
      if (changeItemIds.has(entry.id)) ctx.error(at + '/id', 'ID_DUPLICATE', '变更条目 ID 重复');
      changeItemIds.add(entry.id);
    }
    if (entry.projectId !== changes.projectId) ctx.error(at + '/projectId', 'PROJECT_ID_MISMATCH', '条目所属项目与修改单不一致');
    if (canvas && typeof entry.sceneId === 'string' && entry.sceneId !== ':overview' && ctx.ids.get(entry.sceneId) !== 'scenes' && ctx.ids.get(entry.sceneId) !== 'groups') {
      ctx.warning(at + '/sceneId', 'CHANGE_SCENE_MISSING', '变更引用的画板不存在');
    }
    if (annotations && entry.kind === 'comment' && typeof entry.annotationId === 'string' && entry.annotationId && !ctx.annotationIds.has(entry.annotationId)) {
      ctx.warning(at + '/annotationId', 'ANNOTATION_MISSING', '评论变更引用的标注不存在');
    }
  }
  const batchIds = new Set();
  for (const [index, batch] of (changes.batches ?? []).entries()) {
    if (!isPlainObject(batch)) continue;
    const at = '/changes.json/batches/' + index;
    if (typeof batch.batchId === 'string' && batch.batchId) {
      if (batchIds.has(batch.batchId)) ctx.error(at + '/batchId', 'ID_DUPLICATE', '交付批次 ID 重复');
      batchIds.add(batch.batchId);
    }
    if (batch.projectId !== changes.projectId) ctx.error(at + '/projectId', 'PROJECT_ID_MISMATCH', '批次所属项目与修改单不一致');
  }
}

/** @param {ValidationContext} ctx */
export function validateOverridesSection(ctx) {
  const { canvas, overrides } = ctx.valid;
  for (const [id, overlay] of Object.entries(isPlainObject(overrides?.scenes) ? overrides.scenes : {})) {
    if (!isPlainObject(overlay)) continue;
    const at = '/overrides.json/scenes/' + pointerPart(id);
    for (const key of Object.keys(overlay)) {
      if (!overrideKeys.includes(key)) ctx.error(at + '/' + pointerPart(key), 'OVERRIDE_KEY_NOT_ALLOWED', '只能覆盖 ' + overrideKeys.join('、'));
    }
    if (canvas && ctx.ids.get(id) !== 'scenes') ctx.warning(at, 'OVERRIDE_SCENE_MISSING', '覆盖项的场景不存在');
    checkEnumValue(ctx, 'scene.status', overlay.status, at + '/status');
    checkEnumValue(ctx, 'theme', overlay.theme, at + '/theme');
    checkDevicePreset(ctx, overlay.device, at + '/device');
    checkSourceInContext(ctx, overlay.source, at + '/source');
    if (overlay.context) {
      checkFields(overlay.context, schemas.canvas.$defs.context, schemas.canvas, at + '/context', ctx.report);
      checkContext(ctx, overlay.context, at + '/context');
    }
    if (overlay.source) checkFields(overlay.source, schemas.canvas.$defs.source, schemas.canvas, at + '/source', ctx.report);
    if ((overlay.source || overlay.context) && ctx.ids.get(id) === 'scenes') {
      const scene = canvas.scenes.find(/** @param {any} item */ item => item.id === id);
      const mergedContext = overlay.context ? { ...scene.context, ...overlay.context } : scene.context;
      const merged = { ...scene, ...(overlay.source && { source: overlay.source }), context: mergedContext };
      if (overlay.source) checkSceneScenarioData(ctx, merged, at);
      checkSceneHostAndContainer(ctx, merged, at);
    }
  }
}
