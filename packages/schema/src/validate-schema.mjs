import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import { parseJson, pointerPart } from './json.mjs';
import { isValidLoggedInCookieName, isValidServiceEntryPath, isValidServiceLoginPath } from './service-login.mjs';
import { isValidNativeRoute, isValidNativeScheme } from './container.mjs';

/**
 * @typedef {import('./schema-types.d.mts').DocumentName} DocumentName
 * @typedef {import('./schema-types.d.mts').DocumentSchemaMap} DocumentSchemaMap
 * @typedef {'error' | 'warning' | 'info'} IssueLevel
 * @typedef {{ level: IssueLevel, path: string, code: string, message: string }} ValidationIssue
 * @typedef {(level: IssueLevel, path: string, code: string, message: string) => void} IssueReporter
 */

export const SCHEMA_VERSION = 'miyoo/0';
/** @type {readonly DocumentName[]} */
export const DOCUMENT_NAMES = Object.freeze(['profile', 'canvas', 'layout', 'annotations', 'overrides', 'changes']);

const unsafeUrlCharacters = /[\s\p{Cc}\\]/u;

/** @type {Record<string, [readonly string[], string | undefined]>} */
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
  'context.safeAreaMode': [['auto', 'inset', 'cover'], 'auto'],
  'service.safeAreaMode': [['auto', 'inset', 'cover'], 'auto'],
  themeVia: [['query', 'bridge', 'color-scheme'], undefined],
};

/**
 * @param {string} field
 * @param {any} value
 * @returns {string | undefined}
 */
export function effectiveEnum(field, value) {
  if (!Object.hasOwn(enums, field)) throw new TypeError('未知的枚举字段');
  const [known, fallback] = enums[field];
  return known.includes(value) ? value : fallback;
}

/**
 * @param {string} value
 * @returns {URL | null}
 */
export function httpUrl(value) {
  if (!/^https?:\/\//i.test(value) || unsafeUrlCharacters.test(value)) return null;
  const url = URL.parse(value);
  return url && !url.username && !url.password ? url : null;
}

/** @param {string} value */
function dateTime(value) {
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  return new Date(match[1]).toISOString().startsWith(match[1]);
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidServicePath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || unsafeUrlCharacters.test(value)) {
    return false;
  }
  const parsed = URL.parse('http://placeholder.invalid' + value);
  return parsed !== null && parsed.origin === 'http://placeholder.invalid' && !parsed.username && !parsed.password;
}

/**
 * @param {any} value
 * @returns {boolean}
 */
export function isValidBridgeUrl(value) {
  return isValidServicePath(value) || httpUrl(value) !== null;
}

// @ts-expect-error ajv CJS default export interop under NodeNext
const ajv = new Ajv2020({ allErrors: true, ownProperties: true });
ajv.addFormat('miyoo-http-url', /** @param {string} value */ value => httpUrl(value) !== null);
ajv.addFormat('miyoo-date-time', dateTime);
ajv.addFormat('miyoo-service-path', isValidServicePath);
ajv.addFormat('miyoo-service-entry-path', isValidServiceEntryPath);
ajv.addFormat('miyoo-bridge-url', isValidBridgeUrl);
ajv.addFormat('miyoo-service-login-path', isValidServiceLoginPath);
ajv.addFormat('miyoo-logged-in-cookie', isValidLoggedInCookieName);
ajv.addFormat('miyoo-native-route', isValidNativeRoute);
ajv.addFormat('miyoo-native-scheme', isValidNativeScheme);

/** @param {DocumentName} name */
function readSchema(name) {
  for (const dir of ['../schema/', './schema/']) {
    try {
      return JSON.parse(readFileSync(new URL(dir + name + '.schema.json', import.meta.url), 'utf8'));
    } catch (/** @type {any} */ error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  throw new Error('找不到 schema 文件：' + name);
}

/** @type {Record<DocumentName, any>} */
export const schemas = /** @type {any} */ (Object.fromEntries(DOCUMENT_NAMES.map(name => {
  const schema = readSchema(name);
  ajv.addSchema(schema);
  return [name, schema];
})));
/** @type {Record<DocumentName, any>} */
const validators = /** @type {any} */ (Object.fromEntries(DOCUMENT_NAMES.map(name => [name, ajv.getSchema(schemas[name].$id)])));

/**
 * @param {any} data
 * @returns {boolean}
 */
export function hasUnsupportedMajor(data) {
  return typeof data?.schema === 'string' && /^miyoo\/\d+$/.test(data.schema) && data.schema !== SCHEMA_VERSION;
}

/**
 * @param {IssueLevel} level
 * @param {string} path
 * @param {string} code
 * @param {string} message
 * @returns {ValidationIssue}
 */
export function issue(level, path, code, message) {
  return { level, path, code, message };
}

/**
 * @template {DocumentName} K
 * @param {K} name
 * @param {unknown} input
 * @param {string} at
 * @returns {{ issues: ValidationIssue[], data?: DocumentSchemaMap[K] }}
 */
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
  if (check(data)) return { issues: [], data: /** @type {DocumentSchemaMap[K]} */ (data) };
  return {
    issues: check.errors.map(/** @param {any} error */ error => issue('error', at + error.instancePath +
      (error.keyword === 'required' ? '/' + pointerPart(error.params.missingProperty) : ''),
    'STRUCTURE_INVALID', '字段不符合 schema 约束（' + error.keyword + '）')),
  };
}

/**
 * @template {DocumentName} K
 * @param {K} name
 * @param {DocumentSchemaMap[K] | string | unknown} input
 * @returns {ValidationIssue[]}
 */
export function validateDocument(name, input) {
  if (!Object.hasOwn(validators, name)) throw new TypeError('未知的描述文件类型');
  return checkStructure(name, input, '/' + name + '.json').issues;
}

/**
 * @param {any} value
 * @param {any} schema
 * @param {any} root
 * @param {string} at
 * @param {IssueReporter} report
 */
export function checkFields(value, schema, root, at, report) {
  if (schema.$ref) {
    const [id, fragment] = schema.$ref.split('#');
    const target = id ? schemas[/** @type {DocumentName} */ (id.split(':').at(-1))] : root;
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
      ? schema.oneOf.find(/** @param {any} branch */ branch => branch.properties?.kind?.const === value.kind)
      : schema.oneOf.find(/** @param {any} branch */ branch => branch.type === 'object');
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
