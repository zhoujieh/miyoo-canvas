import { readFileSync } from 'node:fs';
import path from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';

export const SCHEMA_VERSION = 'miyoo/0';
const files = ['profile', 'canvas', 'layout', 'annotations'];
const devices = new Set(['phone', 'phone-small', 'tablet', 'desktop', 'desktop-wide']);
const unsafeUrlCharacters = /[\s\p{Cc}]/u;

function httpUrl(value) {
  if (!/^https?:\/\//i.test(value) || unsafeUrlCharacters.test(value) || value.includes('\\')) return null;
  return URL.parse(value);
}

function serviceOrigin(value) {
  const url = httpUrl(value);
  return url && /^https?:\/\/[^/?#@]+\/?$/i.test(value) ? url.origin : null;
}

function dateTime(value) {
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  return new Date(match[1]).toISOString().startsWith(match[1]);
}

const ajv = new Ajv2020({ allErrors: true, ownProperties: true });
ajv.addFormat('miyoo-http-url', value => httpUrl(value) !== null);
ajv.addFormat('miyoo-origin', value => serviceOrigin(value) !== null);
ajv.addFormat('miyoo-date-time', dateTime);
const validators = Object.fromEntries(files.map(file => [
  file,
  ajv.compile(JSON.parse(readFileSync(new URL(`../schema/${file}.schema.json`, import.meta.url), 'utf8'))),
]));

export function hasUnsupportedMajor(data) {
  return typeof data?.schema === 'string' &&
    /^miyoo\/\d+$/.test(data.schema) &&
    data.schema !== SCHEMA_VERSION;
}

function pointerPart(key) {
  return key.replaceAll('~', '~0').replaceAll('/', '~1');
}

export function validateDocument(file, data) {
  if (!Object.hasOwn(validators, file)) throw new TypeError('未知的描述文件类型');
  const root = `/${file}.json`;
  if (hasUnsupportedMajor(data)) {
    return [{ level: 'error', path: `${root}/schema`, code: 'SCHEMA_MAJOR_UNSUPPORTED', message: '此 schema 主版本需要升级工具' }];
  }
  const check = validators[file];
  if (check(data)) return [];
  return check.errors.map(error => ({
    level: 'error',
    path: root + error.instancePath +
      (error.keyword === 'required' ? `/${pointerPart(error.params.missingProperty)}` : ''),
    code: 'STRUCTURE_INVALID',
    message: `字段不符合 schema 约束（${error.keyword}）`,
  }));
}

function hasParentSegment(value) {
  return value.split(/[\\/]/).includes('..');
}

function absoluteOnAnyPlatform(value) {
  return path.posix.isAbsolute(value) || path.win32.isAbsolute(value);
}

function staysBelow(base, value) {
  if (absoluteOnAnyPlatform(value) || /^[a-z]:/i.test(value) || /\p{Cc}/u.test(value)) return false;
  const relative = path.relative(base, path.resolve(base, value.replaceAll('\\', '/')));
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function validateProject(project, { projectDir = '.', policy = {} } = {}) {
  const issues = [];
  const valid = {};
  for (const file of files) {
    const data = project[file];
    if (data === undefined && (file === 'layout' || file === 'annotations')) continue;
    const errors = validateDocument(file, data);
    issues.push(...errors);
    if (errors.length === 0) valid[file] = data;
  }

  const { profile, canvas, layout, annotations } = valid;
  const report = (level, path, code, message) => issues.push({ level, path, code, message });
  const error = (...details) => report('error', ...details);
  const warning = (...details) => report('warning', ...details);
  const services = new Map();

  if (profile) {
    if (profile.codeRoot && !absoluteOnAnyPlatform(profile.codeRoot) && hasParentSegment(profile.codeRoot)) {
      warning('/profile.json/codeRoot', 'CODEROOT_RELATIVE_ESCAPE', '相对代码根目录含上级路径，请确认来源可信');
    }
    for (const [index, service] of (profile.services ?? []).entries()) {
      if (services.has(service.id)) {
        error(`/profile.json/services/${index}/id`, 'ID_DUPLICATE', '服务 ID 重复');
      }
      services.set(service.id, serviceOrigin(service.origin));
    }
  }

  // 布局和标注引用依赖一份结构有效的内容文件。
  if (!canvas) return issues;
  const ids = new Map();
  for (const type of ['groups', 'pages', 'scenes', 'links']) {
    for (const [index, { id }] of (canvas[type] ?? []).entries()) {
      if (ids.has(id)) {
        error(`/canvas.json/${type}/${index}/id`, 'ID_DUPLICATE', '内容 ID 重复');
      } else {
        ids.set(id, type);
      }
    }
  }

  function checkRef(id, at, type, level = 'error') {
    if (id === undefined || (ids.has(id) && (type === undefined || ids.get(id) === type))) return;
    report(level, at, 'REF_DANGLING', '引用找不到对应类型的节点');
  }

  for (const [index, page] of (canvas.pages ?? []).entries()) {
    checkRef(page.group, `/canvas.json/pages/${index}/group`, 'groups');
  }

  const canvasDir = path.resolve(projectDir, profile?.canvasDir ?? '.');
  const codeRoot = path.resolve(projectDir, profile?.codeRoot ?? '.');
  const origins = new Set(services.values());
  for (const [index, scene] of (canvas.scenes ?? []).entries()) {
    const at = `/canvas.json/scenes/${index}`;
    checkRef(scene.page, `${at}/page`, 'pages');
    checkRef(scene.group, `${at}/group`, 'groups');
    const { source, device } = scene;
    if (profile && typeof device === 'string' && !devices.has(device) && !Object.hasOwn(profile.devices ?? {}, device)) {
      error(`${at}/device`, 'DEVICE_UNREGISTERED', '设备预设未登记');
    }
    if (profile && source.kind === 'url') {
      if (source.service !== undefined && !services.has(source.service)) {
        error(`${at}/source/service`, 'REF_DANGLING', '引用的服务未登记');
      }
      if (!origins.has(httpUrl(source.url).origin)) {
        report(policy.unregisteredService === 'error' ? 'error' : 'warning',
          `${at}/source/url`, 'SERVICE_UNREGISTERED', '场景 URL 的来源未登记');
      }
    }
    if (source.kind === 'image') {
      if (/^https?:/i.test(source.src)) {
        if (!httpUrl(source.src)) error(`${at}/source/src`, 'STRUCTURE_INVALID', '图片 URL 格式无效');
      } else if (!staysBelow(canvasDir, source.src)) {
        error(`${at}/source/src`, 'PATH_OUTSIDE_BASE', '图片路径必须位于描述文件目录下');
      }
    }
    for (const [codeIndex, location] of (scene.code ?? []).entries()) {
      if (location.path !== undefined && !staysBelow(codeRoot, location.path)) {
        error(`${at}/code/${codeIndex}/path`, 'PATH_OUTSIDE_BASE', '代码路径必须位于代码根目录下');
      }
    }
  }

  for (const [index, link] of (canvas.links ?? []).entries()) {
    for (const end of ['from', 'to']) {
      const at = `/canvas.json/links/${index}/${end}`;
      if (ids.has(link[end]) && ids.get(link[end]) !== 'scenes') {
        error(at, 'LINK_ENDPOINT_NOT_SCENE', '连线端点必须是场景');
      } else {
        checkRef(link[end], at, 'scenes');
      }
    }
  }

  if (layout) {
    for (const collection of ['nodes', 'groups']) {
      for (const id of Object.keys(layout[collection] ?? {})) {
        checkRef(id, `/layout.json/${collection}/${pointerPart(id)}`, undefined, 'warning');
      }
    }
    checkRef(layout.view?.focus, '/layout.json/view/focus', undefined, 'warning');
  }
  for (const [index, annotation] of (annotations?.items ?? []).entries()) {
    checkRef(annotation.scene, `/annotations.json/items/${index}/scene`, 'scenes', 'warning');
  }
  return issues;
}
