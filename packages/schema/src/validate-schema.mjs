import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import { parseJson, pointerPart } from './json.mjs';
import { isValidLoggedInCookieName, isValidServiceLoginPath } from './service-login.mjs';

export const SCHEMA_VERSION = 'miyoo/0';
export const DOCUMENT_NAMES = Object.freeze(['profile', 'canvas', 'layout', 'annotations', 'overrides', 'changes']);

const unsafeUrlCharacters = /[\s\p{Cc}\\]/u;

const enums = {
  'group.kind': [['flow', 'state', 'free', 'section'], 'free'],
  'source.kind': [['url', 'miniapp', 'native-app', 'image', 'placeholder'], 'placeholder'],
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

export function httpUrl(value) {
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

export const schemas = Object.fromEntries(DOCUMENT_NAMES.map(name => {
  const schema = readSchema(name);
  ajv.addSchema(schema);
  return [name, schema];
}));
const validators = Object.fromEntries(DOCUMENT_NAMES.map(name => [name, ajv.getSchema(schemas[name].$id)]));

export function hasUnsupportedMajor(data) {
  return typeof data?.schema === 'string' && /^miyoo\/\d+$/.test(data.schema) && data.schema !== SCHEMA_VERSION;
}

export function issue(level, path, code, message) {
  return { level, path, code, message };
}

export function checkStructure(name, input, at) {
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

export function checkFields(value, schema, root, at, report) {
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
  let additionalProps = schema.additionalProperties;
  if (schema.oneOf) {
    const selected = Object.hasOwn(properties, 'kind')
      ? schema.oneOf.find(branch => branch.properties?.kind?.const === value.kind)
      : schema.oneOf.find(branch => branch.type === 'object');
    properties = { ...properties, ...selected?.properties };
    if (additionalProps === undefined && selected?.additionalProperties !== undefined) {
      additionalProps = selected.additionalProperties;
    }
  }
  for (const [key, child] of Object.entries(value)) {
    const childPath = at + '/' + pointerPart(key);
    if (Object.hasOwn(properties, key)) {
      checkFields(child, properties[key], root, childPath, report);
    } else if (typeof additionalProps === 'object') {
      checkFields(child, additionalProps, root, childPath, report);
    } else if (!key.startsWith('x-')) {
      report('info', childPath, 'UNKNOWN_FIELD', '未知字段将保留，扩展字段请使用 x- 前缀');
    }
  }
}
