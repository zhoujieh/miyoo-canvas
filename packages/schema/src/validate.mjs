import { readFileSync } from 'node:fs';
import path from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import { parseJson, pointerPart } from './json.mjs';
import { devicePresets } from '../../canvas/src/board/devices.mjs';
import { iconNameSet } from '../../canvas/src/ui/icon-names.mjs';
import { boardDeclaresAppContext, findContainerPrototypePollution } from './container.mjs';
import { isValidSceneNavIcon } from './layout/scene-icons.mjs';
import { isValidLoggedInCookieName, isValidServiceLoginPath } from './service-login.mjs';

export const SCHEMA_VERSION = 'miyoo/0';
export const ALLOWED_CANVAS_IDENTITY_KEYS = Object.freeze(new Set(['id', 'name', 'description', 'isDefault']));
const names = ['profile', 'canvas', 'layout', 'annotations', 'overrides', 'changes'];
const devices = new Set(Object.keys(devicePresets));
const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
const overrideKeys = ['source', 'status', 'theme', 'device', 'context'];
const unsafeUrlCharacters = /[\s\p{Cc}\\]/u;
const forbiddenBindingKeys = new Set([
  'command', 'cmd', 'shell', 'exec', 'url', 'webhook', 'webhookUrl',
  'endpoint', 'origin', 'token', 'secret', 'password', 'credentials',
]);
const repoCredentialKeyExact = new Set([
  'cookie', 'cookies', 'setcookie', 'authorization', 'auth', 'bearer', 'token',
  'accesstoken', 'refreshtoken', 'idtoken', 'authtoken', 'csrftoken', 'xsrftoken',
  'sessiontoken', 'bearertoken', 'oauthtoken', 'jwt',
  'session', 'sessionid', 'sessionkey', 'sessid', 'sesskey',
  'jsessionid', 'phpsessid', 'connectsid', 'sid',
  'password', 'passwd', 'pwd', 'passphrase',
  'secret', 'clientsecret', 'appsecret', 'apisecret',
  'apikey', 'accesskey', 'secretkey', 'privatekey', 'signingkey', 'encryptionkey',
  'credential', 'credentials', 'headers', 'authheader', 'authheaders', 'signature',
]);
const repoCredentialKeySuffix = /(?:password|passwd|passphrase|pwd|token|secret|apikey|accesskey|secretkey|privatekey|signingkey|encryptionkey|authorization|cookie|credential|sessionid|sessionkey|sessid|sesskey|jsessionid|phpsessid|connectsid)$/;
const repoCredentialValuePatterns = [
  /(?:^|[\s;,"'])bearer\s+[A-Za-z0-9._~+/=-]{6,}/i,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /(?:^|[\s;,"'])(?:cookie|set-cookie|authorization|x-api-key|x-auth-token|x-access-token|x-session-id|x-session-key|api-key)\s*[:=]\s*(?!\[REDACTED\](?:$|[\s;,"']))\S+/i,
  /(?:^|[\s;,"'?&])(?:jsessionid|phpsessid|connect\.sid|session[_-]?id|session[_-]?key|login[_-]?pwd)\s*=\s*(?!\[REDACTED\](?:$|[\s;&,"']))[^\s;&,"']+/i,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bsk-[A-Za-z0-9_-]{20,}\b|\bAKIA[0-9A-Z]{16}\b/,
  /https?:\/\/[^/\s@]+:[^/\s@]+@/i,
];
const basicAuthTokenPattern = /(?:^|[\s;,"'])basic\s+([A-Za-z0-9+/]{4,}={0,2})(?=$|[\s;,"'])/gi;
const sensitiveQueryParamPattern = /[?&#]([A-Za-z0-9_.-]{1,64})=(?!\[REDACTED\](?:$|[&#\s,"']))/g;
const identityIdPattern = /^[a-z][a-z0-9_-]{1,63}$/;
const httpHeaderNamePattern = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const forbiddenIdentityHeaders = new Set([
  'host', 'cookie', 'set-cookie', 'content-length', 'transfer-encoding',
  'connection', 'upgrade', 'keep-alive', 'proxy-connection', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailer',
]);
const unsafeHeaderChars = /[\r\n\0]/;

export function isBasicAuthBase64(token) {
  if (typeof token !== 'string' || token.length < 4 || token.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(token)) return false;
  const decoded = Buffer.from(token, 'base64').toString('utf8');
  if (Buffer.from(decoded, 'utf8').toString('base64') !== token) return false;
  return /^[^\x00-\x1f\x7f:]+:[^\x00-\x1f\x7f]*$/.test(decoded);
}

export function isRepoCredentialKey(key, { allowHeadersKey = false } = {}) {
  if (typeof key !== 'string' || !key) return false;
  const lower = key.toLowerCase();
  if (allowHeadersKey && lower === 'headers') return false;
  const normalized = lower.replace(/[-_.\s]+/g, '');
  const withoutX = /^x[-_.]/.test(lower)
    ? lower.slice(2).replace(/[-_.\s]+/g, '')
    : (/^x[A-Z]/.test(key) ? key.slice(1).toLowerCase().replace(/[-_.\s]+/g, '') : normalized);
  for (const candidate of [normalized, withoutX]) {
    if (!candidate) continue;
    if (allowHeadersKey && candidate === 'headers') continue;
    if (repoCredentialKeyExact.has(candidate) || repoCredentialKeySuffix.test(candidate)) {
      return true;
    }
  }
  return false;
}

export function hasRepoCredentialValue(value) {
  if (typeof value !== 'string' || !value) return false;
  if (repoCredentialValuePatterns.some(pattern => pattern.test(value))) return true;
  basicAuthTokenPattern.lastIndex = 0;
  let match;
  while ((match = basicAuthTokenPattern.exec(value)) !== null) {
    if (isBasicAuthBase64(match[1])) return true;
  }
  sensitiveQueryParamPattern.lastIndex = 0;
  while ((match = sensitiveQueryParamPattern.exec(value)) !== null) {
    if (isRepoCredentialKey(match[1])) return true;
  }
  return false;
}

function isRedactedOrEmptyValue(value) {
  if (value === null || value === undefined || value === '') return true;
  if (typeof value === 'string') return value.trim() === '[REDACTED]';
  return false;
}

export function findRepoCredentials(value, at = '', { allowRedactedValue = false, allowHeadersKey = false } = {}) {
  const hits = [];
  const walk = (node, pointer) => {
    if (typeof node === 'string') {
      if (hasRepoCredentialValue(node)) {
        hits.push({
          path: pointer,
          code: 'CREDENTIAL_IN_REPO',
          message: '项目仓库文件严禁包含 Cookie、Token、Authorization 等登录凭据',
        });
      }
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, pointer + '/' + index));
      return;
    }
    if (!node || typeof node !== 'object') return;
    for (const [key, child] of Object.entries(node)) {
      const childAt = pointer + '/' + pointerPart(key);
      if (isRepoCredentialKey(key, { allowHeadersKey })) {
        if (!allowRedactedValue || !isRedactedOrEmptyValue(child)) {
          hits.push({
            path: childAt,
            code: 'CREDENTIAL_IN_REPO',
            message: '项目仓库文件严禁写入登录凭据字段，请改为保存在本机 profile.json',
          });
          continue;
        }
      }
      walk(child, childAt);
    }
  };
  walk(value, at);
  return hits;
}

function checkRepoCredentials(value, at, error) {
  for (const hit of findRepoCredentials(value, at)) {
    error(hit.path, hit.code, hit.message);
  }
}

function checkBindingSecurity(value, at, error) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => checkBindingSecurity(item, at + '/' + index, error));
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    const childAt = at + '/' + pointerPart(key);
    if (forbiddenBindingKeys.has(key)) {
      error(childAt, 'FORBIDDEN_BINDING_FIELD', 'Agent 绑定禁止包含命令、外部地址或凭证字段');
    }
    checkBindingSecurity(child, childAt, error);
  }
}

const enums = {
  'group.kind': [['flow', 'state', 'free', 'section'], 'free'],
  'source.kind': [['url', 'image', 'placeholder'], 'placeholder'],
  'scene.status': [['draft', 'ready', 'todo', 'deprecated'], 'draft'],
  theme: [['light', 'dark'], 'light'],
  'data.mode': [['real', 'mock'], 'real'],
  'link.kind': [['navigate', 'state', 'data', 'event'], 'navigate'],
  'link.anchor.side': [['top', 'right', 'bottom', 'left'], undefined],
  'annotation.status': [['open', 'resolved', 'orphaned'], 'open'],
  'writes.mode': [['block', 'allow'], 'block'],
  'writes.match': [['exact', 'prefix'], 'exact'],
  'context.orientation': [['portrait', 'landscape'], 'portrait'],
  'context.navigation': [['stack', 'single'], 'stack'],
  themeVia: [['query', 'bridge', 'color-scheme'], undefined],
};

export function effectiveEnum(field, value) {
  if (!Object.hasOwn(enums, field)) throw new TypeError('未知的枚举字段');
  const [known, fallback] = enums[field];
  return known.includes(value) ? value : fallback;
}

function httpUrl(value) {
  if (!/^https?:\/\//i.test(value) || unsafeUrlCharacters.test(value)) return null;
  const url = URL.parse(value);
  return url && !url.username && !url.password ? url : null;
}

function dateTime(value) {
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  return new Date(match[1]).toISOString().startsWith(match[1]);
}

export function isValidServicePath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || unsafeUrlCharacters.test(value)) {
    return false;
  }
  const parsed = URL.parse('http://placeholder.invalid' + value);
  return parsed !== null && parsed.origin === 'http://placeholder.invalid' && !parsed.username && !parsed.password;
}

export function isValidBridgeUrl(value) {
  return isValidServicePath(value) || httpUrl(value) !== null;
}

const ajv = new Ajv2020({ allErrors: true, ownProperties: true });
ajv.addFormat('miyoo-http-url', value => httpUrl(value) !== null);
ajv.addFormat('miyoo-date-time', dateTime);
ajv.addFormat('miyoo-service-path', isValidServicePath);
ajv.addFormat('miyoo-bridge-url', isValidBridgeUrl);
ajv.addFormat('miyoo-service-login-path', isValidServiceLoginPath);
ajv.addFormat('miyoo-logged-in-cookie', isValidLoggedInCookieName);

function readSchema(name) {
  for (const dir of ['../schema/', './schema/']) {
    try {
      return JSON.parse(readFileSync(new URL(dir + name + '.schema.json', import.meta.url), 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  throw new Error('找不到 schema 文件：' + name);
}

const schemas = Object.fromEntries(names.map(name => {
  const schema = readSchema(name);
  ajv.addSchema(schema);
  return [name, schema];
}));
const validators = Object.fromEntries(names.map(name => [name, ajv.getSchema(schemas[name].$id)]));

export function hasUnsupportedMajor(data) {
  return typeof data?.schema === 'string' && /^miyoo\/\d+$/.test(data.schema) && data.schema !== SCHEMA_VERSION;
}

function issue(level, path, code, message) {
  return { level, path, code, message };
}

function checkStructure(name, input, at) {
  let data = input;
  if (typeof input === 'string') {
    let parsed;
    try {
      parsed = parseJson(input);
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof RangeError)) throw error;
      return { issues: [issue('error', at, 'STRUCTURE_INVALID', '文件不是有效的 JSON')] };
    }
    if (parsed.duplicates.length) {
      return { issues: parsed.duplicates.map(key => issue('error', at + key, 'DUPLICATE_KEY', 'JSON 属性重复')) };
    }
    data = parsed.data;
  }
  if (hasUnsupportedMajor(data)) {
    return { issues: [issue('error', at + '/schema', 'SCHEMA_MAJOR_UNSUPPORTED', '此 schema 主版本需要升级工具')] };
  }
  const check = validators[name];
  if (check(data)) return { issues: [], data };
  return {
    issues: check.errors.map(error => issue('error', at + error.instancePath +
      (error.keyword === 'required' ? '/' + pointerPart(error.params.missingProperty) : ''),
    'STRUCTURE_INVALID', '字段不符合 schema 约束（' + error.keyword + '）')),
  };
}

export function validateDocument(name, input) {
  if (!Object.hasOwn(validators, name)) throw new TypeError('未知的描述文件类型');
  return checkStructure(name, input, '/' + name + '.json').issues;
}

function checkFields(value, schema, root, at, report) {
  if (schema.$ref) {
    const [id, fragment] = schema.$ref.split('#');
    const target = id ? schemas[id.split(':').at(-1)] : root;
    checkFields(value, target.$defs[fragment.split('/').at(-1)], target, at, report);
    return;
  }
  if (Array.isArray(value)) {
    if (schema.items) value.forEach((item, index) => checkFields(item, schema.items, root, at + '/' + index, report));
    return;
  }
  if (value === null || typeof value !== 'object') return;

  let properties = schema.properties ?? {};
  if (schema.oneOf) {
    const selected = Object.hasOwn(properties, 'kind')
      ? schema.oneOf.find(branch => branch.properties?.kind?.const === value.kind)
      : schema.oneOf.find(branch => branch.type === 'object');
    properties = { ...properties, ...selected?.properties };
  }
  for (const [key, child] of Object.entries(value)) {
    const childPath = at + '/' + pointerPart(key);
    if (Object.hasOwn(properties, key)) {
      checkFields(child, properties[key], root, childPath, report);
    } else if (typeof schema.additionalProperties === 'object') {
      checkFields(child, schema.additionalProperties, root, childPath, report);
    } else if (!key.startsWith('x-')) {
      report('info', childPath, 'UNKNOWN_FIELD', '未知字段将保留，扩展字段请使用 x- 前缀');
    }
  }
}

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
  return source?.kind === 'url' && source.url === undefined;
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

  for (const name of names) {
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
      // 覆盖项有单独的键白名单，避免同一误写同时产生 info 与 error。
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
    if (profile.identities && typeof profile.identities === 'object') {
      for (const [identityId, cred] of Object.entries(profile.identities)) {
        const at = '/profile.json/identities/' + pointerPart(identityId);
        if (!identityIdPattern.test(identityId)) {
          error(at, 'STRUCTURE_INVALID', '身份 ID 格式无效');
          continue;
        }
        if (typeof cred?.cookies === 'string' && unsafeHeaderChars.test(cred.cookies)) {
          error(at + '/cookies', 'HEADER_INVALID', 'Cookie 凭据禁止包含换行或空字节');
        } else if (cred?.cookies && typeof cred.cookies === 'object') {
          for (const [cName, cVal] of Object.entries(cred.cookies)) {
            if (!cName || unsafeHeaderChars.test(cName) || /[=;\s]/.test(cName) || unsafeHeaderChars.test(String(cVal))) {
              error(at + '/cookies/' + pointerPart(cName), 'HEADER_INVALID', 'Cookie 键值格式无效');
            }
          }
        }
        if (cred?.headers && typeof cred.headers === 'object') {
          for (const [hName, hVal] of Object.entries(cred.headers)) {
            const lower = hName.toLowerCase();
            if (!httpHeaderNamePattern.test(hName) || forbiddenIdentityHeaders.has(lower) || lower.startsWith('proxy-') || unsafeHeaderChars.test(String(hVal))) {
              error(at + '/headers/' + pointerPart(hName), 'HEADER_INVALID', '身份请求头名称或取值不允许');
            }
          }
        }
      }
    }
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
    if (source.kind === 'image') asset(source.src, at + '/src', imageBase, true);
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
      if (scene.source?.kind === 'url' && isUnproxiedUrl(scene)) {
        warning(at + '/data/identity', 'IDENTITY_REQUIRES_PROXY', '场景身份隔离在代理层生效，直连画板无法切换账号凭据');
      }
    }
    if (mockId && scene.source?.kind === 'url' && isUnproxiedUrl(scene)) {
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
      if (canvas && ids.get(entry.sceneId) !== 'scenes') {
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
      // 目标尚未建立时，仍检查已存在的父目录是否经符号链接指到基目录之外。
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
