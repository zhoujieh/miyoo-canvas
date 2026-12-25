import path from 'node:path';
import { boardDeclaresAppContext, diagnoseMissingContainerTemplateVars, findContainerPrototypePollution } from './container.mjs';
import { isLiveWebLikeSource, isProxiedServiceSource } from './surface-model.mjs';
import { pointerPart } from './json.mjs';
import { deviceGeometry, devicePresets, resolveBoardDefaults } from './layout/devices.mjs';
import { iconNameSet } from './layout/icon-names.mjs';
import { isValidSceneNavIcon } from './layout/scene-icons.mjs';
import {
  ALLOWED_CANVAS_IDENTITY_KEYS,
  checkBindingSecurity,
  checkProfileIdentities,
  checkRepoCredentials,
  findRepoCredentials,
  hasRepoCredentialValue,
  isBasicAuthBase64,
  isRepoCredentialKey,
} from './validate-credentials.mjs';
import {
  DOCUMENT_NAMES,
  SCHEMA_VERSION,
  checkFields,
  checkStructure,
  effectiveEnum,
  hasUnsupportedMajor,
  httpUrl,
  isValidBridgeUrl,
  isValidServicePath,
  issue,
  schemas,
  validateDocument,
} from './validate-schema.mjs';

export {
  ALLOWED_CANVAS_IDENTITY_KEYS,
  SCHEMA_VERSION,
  effectiveEnum,
  findRepoCredentials,
  hasRepoCredentialValue,
  hasUnsupportedMajor,
  isBasicAuthBase64,
  isRepoCredentialKey,
  isValidBridgeUrl,
  isValidServicePath,
  validateDocument,
};

const devices = new Set(Object.keys(devicePresets));
const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
const overrideKeys = ['source', 'status', 'theme', 'device', 'context'];

function absoluteOnAnyPlatform(value) {
  return path.posix.isAbsolute(value) || path.win32.isAbsolute(value) || /^[a-z]:/i.test(value);
}

function within(base, target) {
  const relative = path.relative(base, target);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function pathSegments(value) {
  return value.replaceAll('\\', '/');
}

function sourceIsRelativeUrl(source) {
  return isProxiedServiceSource(source);
}

export function applyOverrides(canvas, overrides) {
  if (!canvas.scenes || !overrides?.scenes) return canvas;
  return {
    ...canvas,
    scenes: canvas.scenes.map(scene => {
      if (!Object.hasOwn(overrides.scenes, scene.id)) return scene;
      const change = overrides.scenes[scene.id];
      const selected = Object.fromEntries(overrideKeys.filter(key => Object.hasOwn(change, key)).map(key => [key, change[key]]));
      if (Object.hasOwn(selected, 'context')) selected.context = { ...scene.context, ...selected.context };
      return { ...scene, ...selected };
    }),
  };
}

export async function validate(project, {
  origin = 'repo', allowNonLoopback = false, profileDir = '.', descDir = '.', realpath,
} = {}) {
  if (origin !== 'local' && origin !== 'repo') throw new TypeError('origin 必须是 local 或 repo');
  const issues = [];
  const report = (level, at, code, message) => issues.push(issue(level, at, code, message));
  const error = (...details) => report('error', ...details);
  const warning = (...details) => report('warning', ...details);
  const tasks = [];
  const valid = {};

  for (const name of DOCUMENT_NAMES) {
    if (project[name] === undefined && name !== 'canvas') continue;
    const at = '/' + name + '.json';
    if (origin === 'repo' && (name === 'profile' || name === 'overrides')) {
      error(at, 'PROFILE_IN_REPO', '本机配置不得从描述目录加载');
      continue;
    }
    const result = checkStructure(name, project[name], at);
    issues.push(...result.issues);
    if (!result.issues.length) {
      valid[name] = result.data;
      const document = name === 'overrides' ? { ...result.data, scenes: undefined } : result.data;
      checkFields(document, schemas[name], schemas[name], at, report);
    }
  }

  const { profile, canvas, layout, annotations, overrides, changes } = valid;
  const trustedProfileSupplied = origin === 'local' && project.profile !== undefined;
  const services = new Map();
  const origins = new Set();

  function enumValue(field, value, at) {
    if (value === undefined) return;
    const effective = effectiveEnum(field, value);
    if (effective !== value) {
      warning(at, 'ENUM_UNKNOWN', '未知枚举值，回退为' + (effective ?? '不启用'));
    }
  }

  function registerOrigin(value, at) {
    const url = httpUrl(value);
    if (!url || url.origin !== value) {
      error(at, 'ORIGIN_NOT_PURE', '服务地址必须是规范的 HTTP(S) 来源');
    } else {
      if (allowNonLoopback !== true && !loopback.has(url.hostname)) {
        error(at, 'ORIGIN_NOT_LOOPBACK', '非回环服务来源需要本机显式允许');
      }
      origins.add(url.origin);
    }
  }

  if (profile) {
    if (profile.codeRoot && !absoluteOnAnyPlatform(profile.codeRoot) && pathSegments(profile.codeRoot).split('/').includes('..')) {
      warning('/profile.json/codeRoot', 'CODEROOT_RELATIVE_ESCAPE', '相对代码根目录含上级路径，请确认来源可信');
    }
    for (const [index, service] of (profile.services ?? []).entries()) {
      const at = '/profile.json/services/' + index;
      if (services.has(service.id)) error(at + '/id', 'ID_DUPLICATE', '服务 ID 重复');
      services.set(service.id, service);
      registerOrigin(service.origin, at + '/origin');
      (service.aliases ?? []).forEach((alias, number) => registerOrigin(alias, at + '/aliases/' + number));
      if (service.proxy === false) {
        warning(at + '/proxy', 'DIRECT_LOSES_LAX_COOKIES', '跨站直连可能无法携带 SameSite=Lax Cookie');
      }
      enumValue('themeVia', service.themeVia, at + '/themeVia');
      enumValue('writes.mode', service.writes?.mode, at + '/writes/mode');
      (service.writes?.allow ?? []).forEach((rule, number) => enumValue('writes.match', rule.match, at + '/writes/allow/' + number + '/match'));
    }
    if (Object.hasOwn(profile, 'agentBindings') && Object.hasOwn(profile, 'x-agent-bindings')) {
      error('/profile.json/agentBindings', 'AGENT_BINDINGS_CONFLICT', '本机 profile.json 禁止同时配置 agentBindings 与 x-agent-bindings');
    }
    if (profile.agentBindings?.projectId && profile.id && profile.agentBindings.projectId !== profile.id) {
      error('/profile.json/agentBindings/projectId', 'PROJECT_ID_MISMATCH', 'Agent 绑定所属项目与 profile.id 不一致');
    }
    if (profile.agentBindings) {
      for (const serviceId of Object.keys(profile.agentBindings.services ?? {})) {
        if (!services.has(serviceId)) {
          warning('/profile.json/agentBindings/services/' + pointerPart(serviceId), 'AGENT_BINDING_SERVICE_MISSING', 'Agent 绑定引用的服务未在 profile.services 中登记');
        }
      }
      checkBindingSecurity(profile.agentBindings, '/profile.json/agentBindings', error);
    }
    if (profile['x-agent-bindings']) {
      checkBindingSecurity(profile['x-agent-bindings'], '/profile.json/x-agent-bindings', error);
    }
    checkProfileIdentities(profile.identities, error);
  }
  if (canvas && !trustedProfileSupplied && project.profile === undefined) {
    report('info', '/profile.json', 'LOCAL_PROFILE_MISSING', '未指定可信本机配置，跳过服务登记检查');
  }

  const ids = new Map();
  function checkContext(context, at) {
    if (!context || typeof context !== 'object') return;
    enumValue('context.orientation', context.orientation, at + '/orientation');
    enumValue('context.navigation', context.navigation, at + '/navigation');
    const tabBar = context.tabBar;
    if (!tabBar || typeof tabBar !== 'object' || !Array.isArray(tabBar.items)) return;
    const seenIds = new Set();
    for (const [index, item] of tabBar.items.entries()) {
      if (!item || typeof item !== 'object') continue;
      const itemAt = at + '/tabBar/items/' + index;
      if (typeof item.id === 'string') {
        if (seenIds.has(item.id)) warning(itemAt + '/id', 'TAB_ID_DUPLICATE', 'Tab ID 重复，切换与激活将取首项');
        else seenIds.add(item.id);
      }
      if (typeof item.icon === 'string' && !iconNameSet.has(item.icon)) {
        warning(itemAt + '/icon', 'TAB_ICON_UNKNOWN', '未知图标名，回退为 LayoutGrid');
      }
      if (item.path !== undefined && !isValidServicePath(item.path)) {
        warning(itemAt + '/path', 'TAB_ITEM_PATH_INVALID', 'Tab 目标路径必须是同服务相对路径，当前按未配置页面处理');
      }
    }
    if (tabBar.active !== undefined && !seenIds.has(tabBar.active)) {
      warning(at + '/tabBar/active', 'TAB_ACTIVE_UNKNOWN', 'tabBar.active 未匹配任何项，回退为第一项');
    }
  }

  if (canvas) {
    for (const type of ['groups', 'pages', 'scenes', 'links', 'elements']) {
      (canvas[type] ?? []).forEach(({ id }, index) => {
        if (ids.has(id)) error('/canvas.json/' + type + '/' + index + '/id', 'ID_DUPLICATE', '内容 ID 重复');
        else ids.set(id, type);
      });
    }
    for (const sceneId of Object.keys(profile?.agentBindings?.scenes ?? {})) {
      if (ids.get(sceneId) !== 'scenes') {
        warning('/profile.json/agentBindings/scenes/' + pointerPart(sceneId), 'AGENT_BINDING_SCENE_MISSING', 'Agent 绑定引用的画板不存在');
      }
    }
  }

  function contentRef(id, at, types, wrongTypeCode = 'REF_DANGLING') {
    if (id === undefined) return;
    if (!ids.has(id)) error(at, 'REF_DANGLING', '引用的 ID 不存在');
    else if (!types.includes(ids.get(id))) error(at, wrongTypeCode, '引用目标的类型不符');
  }

  function devicePreset(value, at) {
    if (typeof value === 'string' && !devices.has(value) && !Object.hasOwn(profile?.devices ?? {}, value) && profile) {
      warning(at, 'DEVICE_PRESET_UNKNOWN', '设备预设未登记，回退为默认设备');
    }
  }

  function asset(value, at, base, permitsUrl, resolveFile = true) {
    if (value === undefined) return;
    if (permitsUrl && /^https?:/i.test(value)) {
      if (!httpUrl(value)) error(at, 'STRUCTURE_INVALID', '图片 URL 格式无效');
      return;
    }
    const normalized = pathSegments(value);
    const target = path.resolve(base, normalized);
    if (absoluteOnAnyPlatform(value) || /\p{Cc}/u.test(value) || !within(base, target)) {
      error(at, 'PATH_ESCAPES_BASE', '路径必须指向基目录内的文件');
      return;
    }
    if (permitsUrl && /^[a-z][a-z0-9+.-]*:/i.test(value)) {
      error(at, 'STRUCTURE_INVALID', '图片 URL 只支持 HTTP(S)');
      return;
    }
    if (realpath && resolveFile) tasks.push({ base, target, at });
  }

  const imageBase = path.resolve(descDir);
  const codeBase = path.resolve(profileDir, profile?.codeRoot ?? '.');

  function checkSource(source, at) {
    if (!source) return;
    enumValue('source.kind', source.kind, at + '/kind');
    if (source.kind === 'image') {
      asset(source.src, at + '/src', imageBase, true);
      return;
    }
    if (source.kind === 'miniapp') {
      if (source.snapshotSrc !== undefined) asset(source.snapshotSrc, at + '/snapshotSrc', imageBase, true);
      if (source.beforeSnapshotSrc !== undefined) asset(source.beforeSnapshotSrc, at + '/beforeSnapshotSrc', imageBase, true);
      if (source.uiTreeRef !== undefined) asset(source.uiTreeRef, at + '/uiTreeRef', imageBase, false);
      if (source.packageDir !== undefined) asset(source.packageDir, at + '/packageDir', codeBase, false, Boolean(profile));
      if (source.url !== undefined) {
        const parsedUrl = httpUrl(source.url);
        if (source.service !== undefined || source.path !== undefined) {
          error(at, 'SOURCE_BOTH_FORMS', '服务路径与绝对 URL 只能填一种');
        } else if (parsedUrl && origins.has(parsedUrl.origin)) {
          warning(at + '/url', 'SOURCE_URL_MATCHES_SERVICE', '来源已登记，请改用 service 和 path');
        } else {
          warning(at + '/url', 'SOURCE_DIRECT_URL', '绝对 URL 使用无桥直连');
          if (parsedUrl && (!loopback.has(parsedUrl.hostname) || parsedUrl.protocol !== 'http:')) {
            warning(at + '/url', 'DIRECT_LOSES_LAX_COOKIES', '跨站直连受第三方 Cookie 隔离限制，可能无法携带 SameSite=Lax Cookie');
          }
        }
      } else if (source.service !== undefined || source.path !== undefined) {
        if (!source.service || !source.path) {
          error(at, 'STRUCTURE_INVALID', '小程序接入开发服务时必须同时填写 service 与 path');
        } else if (profile && !services.has(source.service)) {
          warning(at + '/service', 'SERVICE_UNREGISTERED', '服务未登记，场景按占位处理');
        }
      }
      return;
    }
    if (source.kind === 'native-app') {
      if (source.snapshotSrc !== undefined) asset(source.snapshotSrc, at + '/snapshotSrc', imageBase, true);
      if (source.beforeSnapshotSrc !== undefined) asset(source.beforeSnapshotSrc, at + '/beforeSnapshotSrc', imageBase, true);
      if (source.uiTreeRef !== undefined) asset(source.uiTreeRef, at + '/uiTreeRef', imageBase, false);
      if (source.liveAttach?.service !== undefined && profile && !services.has(source.liveAttach.service)) {
        warning(at + '/liveAttach/service', 'SERVICE_UNREGISTERED', '服务未登记，场景按占位处理');
      }
      return;
    }
    if (source.kind !== 'url') return;
    if (source.url !== undefined) {
      const parsedUrl = httpUrl(source.url);
      if (source.service !== undefined || source.path !== undefined) {
        error(at, 'SOURCE_BOTH_FORMS', '服务路径与绝对 URL 只能填一种');
      } else if (parsedUrl && origins.has(parsedUrl.origin)) {
        warning(at + '/url', 'SOURCE_URL_MATCHES_SERVICE', '来源已登记，请改用 service 和 path');
      } else {
        warning(at + '/url', 'SOURCE_DIRECT_URL', '绝对 URL 使用无桥直连');
        if (parsedUrl && (!loopback.has(parsedUrl.hostname) || parsedUrl.protocol !== 'http:')) {
          warning(at + '/url', 'DIRECT_LOSES_LAX_COOKIES', '跨站直连受第三方 Cookie 隔离限制，可能无法携带 SameSite=Lax Cookie');
        }
      }
    } else if (profile && !services.has(source.service)) {
      warning(at + '/service', 'SERVICE_UNREGISTERED', '服务未登记，场景按占位处理');
    }
  }

  function isUnproxiedUrl(scene) {
    const source = scene.source;
    const service = sourceIsRelativeUrl(source) ? services.get(source.service) : undefined;
    return !sourceIsRelativeUrl(source) || (profile && (!service || service.proxy === false));
  }

  function isDirectOrUnbridgedUrl(scene) {
    return scene.embed?.bridge === false || isUnproxiedUrl(scene);
  }

  const identityIds = new Set();
  function checkSceneScenarioData(scene, at) {
    if (!scene.data || typeof scene.data !== 'object') return;
    const identityId = typeof scene.data.identity === 'string' && scene.data.identity ? scene.data.identity : null;
    const mockId = typeof scene.data.mock === 'string' && scene.data.mock ? scene.data.mock : null;
    if (identityId) {
      const hasLocalCred = Boolean(profile?.identities && Object.hasOwn(profile.identities, identityId));
      if (!identityIds.has(identityId) && !hasLocalCred) {
        warning(at + '/data/identity', 'IDENTITY_UNREGISTERED', '场景身份未在项目 identities 中登记');
      }
      if (isLiveWebLikeSource(scene.source) && isUnproxiedUrl(scene)) {
        warning(at + '/data/identity', 'IDENTITY_REQUIRES_PROXY', '场景身份隔离在代理层生效，直连画板无法切换账号凭据');
      }
    }
    if (mockId && isLiveWebLikeSource(scene.source) && isUnproxiedUrl(scene)) {
      warning(at + '/data/mock', 'MOCK_REQUIRES_PROXY', '接口模拟在代理层生效，直连画板无法触发接口模拟');
    }
  }

  const canvasServiceContainers = new Map();
  const effectiveServiceContainer = serviceId => {
    const localService = services.get(serviceId);
    return (localService && Object.hasOwn(localService, 'container') && localService.container !== undefined)
      ? localService.container : (canvasServiceContainers.get(serviceId) ?? null);
  };
  function checkAppHostBridge(scene, at) {
    const host = scene.context?.host;
    if (typeof host === 'string' && host.startsWith('app-') && scene.source?.kind === 'url' && isDirectOrUnbridgedUrl(scene)) {
      warning(at + '/context/host', 'APP_HOST_WITHOUT_BRIDGE', 'App 宿主上下文（app-*）需要画布代理注入桥，直连或无桥模式无法向页面注入原生容器与安全区能力');
    }
  }
  function checkAppContainerConfigured(scene, at) {
    if (scene.source?.kind !== 'url' || !scene.source.service || !boardDeclaresAppContext(scene.context)) return;
    if (!profile || !services.has(scene.source.service) || effectiveServiceContainer(scene.source.service)) return;
    warning(at + '/context', 'SERVICE_CONTAINER_MISSING',
      `画板「${scene.id}」声明了 App 上下文，但服务「${scene.source.service}」缺少容器适配器（container）配置，请在 canvas.json 的 services 或本机 profile.json 中配置 container`);
  }

  if (canvas) {
    checkRepoCredentials(canvas, '/canvas.json', error);
    for (const [index, service] of (canvas.services ?? []).entries()) {
      const at = '/canvas.json/services/' + index;
      if (canvasServiceContainers.has(service.id)) error(at + '/id', 'ID_DUPLICATE', '项目服务容器声明的 ID 重复');
      else canvasServiceContainers.set(service.id, service.container);
      for (const hit of findContainerPrototypePollution(service.container, at + '/container')) error(hit.path, hit.code, hit.message);
    }
    devicePreset(canvas.defaults?.device, '/canvas.json/defaults/device');
    enumValue('context.orientation', canvas.defaults?.orientation, '/canvas.json/defaults/orientation');
    enumValue('theme', canvas.defaults?.theme, '/canvas.json/defaults/theme');
    let defaultIdentityCount = 0;
    for (const [index, identity] of (canvas.identities ?? []).entries()) {
      const at = '/canvas.json/identities/' + index;
      if (identityIds.has(identity.id)) error(at + '/id', 'ID_DUPLICATE', '场景身份 ID 重复');
      else identityIds.add(identity.id);
      for (const key of Object.keys(identity)) {
        if (ALLOWED_CANVAS_IDENTITY_KEYS.has(key)) continue;
        const fieldAt = at + '/' + pointerPart(key);
        if (!issues.some(item => item.level === 'error' && item.path === fieldAt)) {
          error(fieldAt, 'IDENTITY_FIELD_NOT_ALLOWED', 'canvas.json 的 identities 仅允许 id、name、description、isDefault 字段');
        }
      }
      if (identity.isDefault === true) {
        defaultIdentityCount += 1;
        if (defaultIdentityCount > 1) {
          warning(at + '/isDefault', 'IDENTITY_MULTIPLE_DEFAULT', '多个场景身份标记为默认，将取首个默认身份');
        }
      }
    }
    const groupsById = new Map((canvas.groups ?? []).map(group => [group.id, group]));
    for (const [index, group] of (canvas.groups ?? []).entries()) {
      const at = '/canvas.json/groups/' + index;
      enumValue('group.kind', group.kind, at + '/kind');
      if (group.navIcon !== undefined && !isValidSceneNavIcon(group.navIcon)) {
        warning(at + '/navIcon', 'ENUM_UNKNOWN', '未知的场景导航图标，回退为默认图标');
      }
      if (group.category !== undefined) {
        if (typeof group.category !== 'string' || !group.category.trim() || group.category !== group.category.trim() || group.category.length > 64) {
          error(at + '/category', 'STRUCTURE_INVALID', '场景分组 category 必须是 1–64 字且无首尾空白的非空字符串');
        } else if (group.kind === 'section' || group.parent) {
          error(at + '/category', 'STRUCTURE_INVALID', '画布 Section 不支持设置导航分组 category');
        }
      }
      if (group.defaults) {
        devicePreset(group.defaults.device, at + '/defaults/device');
        enumValue('context.orientation', group.defaults.orientation, at + '/defaults/orientation');
        enumValue('theme', group.defaults.theme, at + '/defaults/theme');
      }
      if (group.parent) {
        if (group.kind !== 'section') {
          error(at + '/parent', 'PARENT_INVALID', 'v0 分组不能有父节点');
        } else {
          const parentGroup = groupsById.get(group.parent);
          if (!parentGroup || group.parent === group.id || parentGroup.kind === 'section' || parentGroup.parent) {
            error(at + '/parent', 'PARENT_INVALID', 'Section 的父节点必须是顶层场景分组');
          }
        }
      }
    }
    for (const [index, page] of (canvas.pages ?? []).entries()) {
      contentRef(page.parent, '/canvas.json/pages/' + index + '/parent', ['groups'], 'PARENT_INVALID');
    }
    for (const [index, scene] of (canvas.scenes ?? []).entries()) {
      const at = '/canvas.json/scenes/' + index;
      contentRef(scene.parent, at + '/parent', ['pages', 'groups'], 'PARENT_INVALID');
      contentRef(scene.variantOf, at + '/variantOf', ['scenes']);
      if (scene.variantOf === scene.id) error(at + '/variantOf', 'VARIANT_SELF_REFERENCE', '变体必须引用另一场景');
      devicePreset(scene.device, at + '/device');
      enumValue('scene.status', scene.status, at + '/status');
      enumValue('theme', scene.theme, at + '/theme');
      enumValue('data.mode', scene.data?.mode, at + '/data/mode');
      checkContext(scene.context, at + '/context');
      checkSource(scene.source, at + '/source');
      checkSceneScenarioData(scene, at);
      checkAppHostBridge(scene, at);
      checkAppContainerConfigured(scene, at);
      asset(scene.poster, at + '/poster', imageBase, true);
      (scene.code ?? []).forEach((location, number) => {
        asset(location.path, at + '/code/' + number + '/path', codeBase, false, Boolean(profile));
      });
    }
    for (const [index, link] of (canvas.links ?? []).entries()) {
      const at = '/canvas.json/links/' + index;
      enumValue('link.kind', link.kind, at + '/kind');
      enumValue('link.anchor.side', link.anchor?.side, at + '/anchor/side');
      for (const end of ['from', 'to']) contentRef(link[end], at + '/' + end, ['scenes'], 'LINK_ENDPOINT_NOT_SCENE');
    }
    for (const [index, element] of (canvas.elements ?? []).entries()) {
      const at = '/canvas.json/elements/' + index;
      if (element.kind === 'image') {
        if (typeof element.src !== 'string' || !element.src) {
          error(at + '/src', 'STRUCTURE_INVALID', '图片元素缺少 src 字段');
        } else {
          asset(element.src, at + '/src', imageBase, true);
        }
      }
    }

    function layoutRef(id, at) {
      if (id !== undefined && (!ids.has(id) || ids.get(id) === 'links')) {
        warning(at, 'LAYOUT_KEY_DANGLING', '布局引用的节点不存在');
      }
    }
    for (const id of Object.keys(layout?.nodes ?? {})) layoutRef(id, '/layout.json/nodes/' + pointerPart(id));
    layoutRef(layout?.view?.focus, '/layout.json/view/focus');
  }

  for (const hit of diagnoseMissingContainerTemplateVars(canvas, profile, overrides, { deviceGeometry, resolveBoardDefaults, applyOverrides })) {
    warning(hit.path, hit.code, hit.message);
  }

  const annotationIds = new Set();
  for (const [index, annotation] of (annotations?.items ?? []).entries()) {
    const at = '/annotations.json/items/' + index;
    if (annotationIds.has(annotation.id)) error(at + '/id', 'ID_DUPLICATE', '标注 ID 重复');
    annotationIds.add(annotation.id);
    if (!annotation.text.trim()) warning(at + '/text', 'ANNOTATION_TEXT_EMPTY', '标注内容为空');
    enumValue('annotation.status', annotation.status, at + '/status');
    if (canvas && ids.get(annotation.scene) !== 'scenes') {
      warning(at + '/scene', 'ANNOTATION_SCENE_MISSING', '标注的场景不存在，渲染为孤立标注');
    }
  }

  if (changes) {
    const changeItemIds = new Set();
    for (const [index, entry] of (changes.items ?? []).entries()) {
      const at = '/changes.json/items/' + index;
      if (changeItemIds.has(entry.id)) error(at + '/id', 'ID_DUPLICATE', '变更条目 ID 重复');
      changeItemIds.add(entry.id);
      if (entry.projectId !== changes.projectId) {
        error(at + '/projectId', 'PROJECT_ID_MISMATCH', '条目所属项目与修改单不一致');
      }
      if (canvas && entry.sceneId !== ':overview' && ids.get(entry.sceneId) !== 'scenes' && ids.get(entry.sceneId) !== 'groups') {
        warning(at + '/sceneId', 'CHANGE_SCENE_MISSING', '变更引用的画板不存在');
      }
      if (annotations && entry.kind === 'comment' && entry.annotationId && !annotationIds.has(entry.annotationId)) {
        warning(at + '/annotationId', 'ANNOTATION_MISSING', '评论变更引用的标注不存在');
      }
    }
    const batchIds = new Set();
    for (const [index, batch] of (changes.batches ?? []).entries()) {
      const at = '/changes.json/batches/' + index;
      if (batchIds.has(batch.batchId)) error(at + '/batchId', 'ID_DUPLICATE', '交付批次 ID 重复');
      batchIds.add(batch.batchId);
      if (batch.projectId !== changes.projectId) {
        error(at + '/projectId', 'PROJECT_ID_MISMATCH', '批次所属项目与修改单不一致');
      }
    }
  }

  for (const [id, overlay] of Object.entries(overrides?.scenes ?? {})) {
    const at = '/overrides.json/scenes/' + pointerPart(id);
    for (const key of Object.keys(overlay)) {
      if (!overrideKeys.includes(key)) {
        error(at + '/' + pointerPart(key), 'OVERRIDE_KEY_NOT_ALLOWED', '只能覆盖 ' + overrideKeys.join('、'));
      }
    }
    if (canvas && ids.get(id) !== 'scenes') warning(at, 'OVERRIDE_SCENE_MISSING', '覆盖项的场景不存在');
    enumValue('scene.status', overlay.status, at + '/status');
    enumValue('theme', overlay.theme, at + '/theme');
    devicePreset(overlay.device, at + '/device');
    checkSource(overlay.source, at + '/source');
    if (overlay.context) {
      checkFields(overlay.context, schemas.canvas.$defs.context, schemas.canvas, at + '/context', report);
      checkContext(overlay.context, at + '/context');
    }
    if (overlay.source) {
      checkFields(overlay.source, schemas.canvas.$defs.source, schemas.canvas, at + '/source', report);
    }
    if ((overlay.source || overlay.context) && ids.get(id) === 'scenes') {
      const scene = canvas.scenes.find(item => item.id === id);
      const mergedContext = overlay.context ? { ...scene.context, ...overlay.context } : scene.context;
      const merged = { ...scene, ...(overlay.source && { source: overlay.source }), context: mergedContext };
      if (overlay.source) checkSceneScenarioData(merged, at);
      checkAppHostBridge(merged, at);
      checkAppContainerConfigured(merged, at);
    }
  }

  const filesystemIssues = await Promise.all(tasks.map(async ({ base, target, at }) => {
    try {
      const basePath = await realpath(base);
      let candidate = target;
      while (candidate !== base) {
        try {
          const resolved = await realpath(candidate);
          if (!within(basePath, resolved) && (candidate === target || resolved !== basePath)) {
            return issue('error', at, 'PATH_ESCAPES_BASE', '实际文件路径越出基目录');
          }
          if (candidate === target) return undefined;
          break;
        } catch (failure) {
          if (failure.code !== 'ENOENT' && failure.code !== 'ENOTDIR') throw failure;
          candidate = path.dirname(candidate);
        }
      }
      return issue('warning', at, 'PATH_MISSING', '路径尚无可解析的文件');
    } catch (failure) {
      if (failure.code === 'ENOENT' || failure.code === 'ENOTDIR') {
        return issue('warning', at, 'PATH_MISSING', '路径尚无可解析的文件');
      }
      return issue('error', at, 'PATH_CHECK_FAILED', '无法验证实际文件路径');
    }
  }));
  return issues.concat(filesystemIssues.filter(Boolean));
}
