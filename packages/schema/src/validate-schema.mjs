// @ts-check
import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import { isValidNativeRoute, isValidNativeScheme } from './container.mjs';
import { parseJson, pointerPart } from './json.mjs';
import { compareSchemaVersions, parseSchemaVersion, SCHEMA_VERSION } from './schema-version.mjs';
import { isValidLoggedInCookieName, isValidServiceEntryPath, isValidServiceLoginPath } from './service-login.mjs';

export { SCHEMA_VERSION };

/**
 * @typedef {import('./schema-types.d.mts').DocumentName} DocumentName
 * @typedef {import('./schema-types.d.mts').DocumentSchemaMap} DocumentSchemaMap
 * @typedef {'error' | 'warning' | 'info'} IssueLevel
 * @typedef {{ level: IssueLevel, path: string, code: string, message: string }} ValidationIssue
 * @typedef {(level: IssueLevel, path: string, code: string, message: string) => void} IssueReporter
 * @typedef {{ targetVersion?: string | number, allowLowerMajor?: boolean }} SchemaVersionCheckOptions
 * @typedef {{ isEntityScoped: boolean, ownerId: string | null, danglingTargetId: string | null }} IssueScopeMeta
 */

/** @type {readonly DocumentName[]} */
export const DOCUMENT_NAMES = Object.freeze(['profile', 'canvas', 'layout', 'annotations', 'overrides', 'changes']);

const unsafeUrlCharacters = /[\s\p{Cc}\\]/u;
const CANVAS_COLLECTIONS = new Set(['groups', 'pages', 'scenes', 'links', 'elements', 'identities', 'services']);

/** @type {WeakMap<ValidationIssue, IssueScopeMeta>} */
const ISSUE_SCOPE_META = new WeakMap();

/** @type {Readonly<Record<DocumentName, { requiredStrings?: readonly string[], arrays?: readonly string[], objects?: readonly string[] }>>} */
const ENVELOPE_RULES = Object.freeze({
  profile: {
    requiredStrings: ['id'],
    arrays: ['services'],
    objects: ['policy', 'devices', 'agentBindings', 'identities', 'nativeApps'],
  },
  canvas: {
    arrays: ['services', 'identities', 'groups', 'pages', 'scenes', 'links', 'elements'],
    objects: ['defaults', 'nativeApps'],
  },
  layout: {
    objects: ['nodes', 'view'],
  },
  annotations: {
    arrays: ['items'],
  },
  overrides: {
    objects: ['scenes'],
  },
  changes: {
    requiredStrings: ['projectId'],
    arrays: ['items', 'batches'],
  },
});

export const FRAME_ID_PATTERN = /^frame-[a-z0-9][a-z0-9_-]{1,56}$/;
export const FRAME_PATH_PATTERN = /^frames\/frame-[a-z0-9][a-z0-9_-]{1,56}\.html$/;

/** @type {Record<string, [readonly string[], string | undefined]>} */
const enums = {
  'group.kind': [['flow', 'state', 'free', 'section'], 'free'],
  'source.kind': [['url', 'frame', 'miniapp', 'native-app', 'image', 'placeholder'], 'placeholder'],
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

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {string} segment */
function unescapePointer(segment) {
  return segment.replaceAll('~1', '/').replaceAll('~0', '~');
}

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
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || unsafeUrlCharacters.test(value)) return null;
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
const sourceValidator = ajv.getSchema(schemas.canvas.$id + '#/$defs/source')
  ?? ajv.compile({ $ref: schemas.canvas.$id + '#/$defs/source' });

/**
 * 使用 `canvas.schema.json#/$defs/source` 校验单个画板来源对象的 JSON Schema 结构。
 * @param {unknown} source
 * @param {string} [at]
 * @returns {ValidationIssue[]}
 */
export function validateSourceStructure(source, at = '/source') {
  if (sourceValidator(source)) return [];
  return (sourceValidator.errors ?? []).map(/** @param {{ instancePath: string, keyword: string, params: Record<string, string> }} error */ error => issue(
    'error',
    at + error.instancePath + (error.keyword === 'required' ? '/' + pointerPart(error.params.missingProperty) : ''),
    'STRUCTURE_INVALID',
    '字段不符合 schema 约束（' + error.keyword + '）',
  ));
}

/**
 * @param {SchemaVersionCheckOptions | string | number | undefined} options
 * @returns {{ targetVersion: string | number, allowLowerMajor: boolean }}
 */
function normalizeVersionCheckOptions(options) {
  if (typeof options === 'string' || typeof options === 'number') {
    return { targetVersion: options, allowLowerMajor: true };
  }
  return {
    targetVersion: options?.targetVersion ?? SCHEMA_VERSION,
    allowLowerMajor: options?.allowLowerMajor ?? true,
  };
}

/**
 * 判定文档是否包含不受支持的 schema 主版本：
 * - schema 字段格式非法或高于 targetVersion（cmp === 1）时返回 true
 * - 存量文档版本低于 targetVersion（cmp === -1）时默认放行（除非显式设 allowLowerMajor: false）
 * @param {any} data
 * @param {SchemaVersionCheckOptions | string | number} [options]
 * @returns {boolean}
 */
export function hasUnsupportedMajor(data, options = {}) {
  if (!isPlainObject(data) || data.schema === undefined) return false;
  const { targetVersion, allowLowerMajor } = normalizeVersionCheckOptions(options);
  const cmp = compareSchemaVersions(data.schema, targetVersion);
  if (cmp === null || cmp === 1) return true;
  if (cmp === -1 && !allowLowerMajor) return true;
  return false;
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
 * 根据文档快照与诊断路径推导该诊断归属的实体作用域
 * @param {ValidationIssue | Record<string, any>} item
 * @param {Partial<Record<DocumentName, any>>} [docs]
 * @returns {IssueScopeMeta}
 */
export function resolveIssueScope(item, docs = {}) {
  const cached = ISSUE_SCOPE_META.get(/** @type {ValidationIssue} */ (item));
  if (cached && (cached.ownerId !== null || !cached.isEntityScoped)) return cached;

  const extra = /** @type {Record<string, any>} */ (item);
  const explicitOwner = [extra?.entityId, extra?.boardId, extra?.nodeId, extra?.sceneId]
    .find(val => typeof val === 'string' && val.length > 0) ?? null;
  if (explicitOwner) {
    return { isEntityScoped: true, ownerId: explicitOwner, danglingTargetId: null };
  }

  const rawPath = typeof item?.path === 'string' ? item.path : '';
  const parts = rawPath.split('/');
  const docFile = parts[1] ?? '';
  const col = parts[2] ?? '';
  const seg = parts[3];
  const field = parts[4] ?? '';

  if (docFile === 'canvas.json') {
    if (!col || !CANVAS_COLLECTIONS.has(col) || seg === undefined || seg === '') {
      return { isEntityScoped: false, ownerId: null, danglingTargetId: null };
    }
    if (!/^\d+$/.test(seg)) {
      return { isEntityScoped: true, ownerId: unescapePointer(seg), danglingTargetId: null };
    }
    const list = docs.canvas?.[col];
    if (Array.isArray(list)) {
      const entry = list[Number(seg)];
      const ownerId = isPlainObject(entry) && typeof entry.id === 'string' && entry.id
        ? entry.id
        : '__anonymous_entity__';
      let danglingTargetId = null;
      if (isPlainObject(entry)) {
        if (col === 'links' && (field === 'from' || field === 'to') && typeof entry[field] === 'string') {
          danglingTargetId = entry[field];
        } else if ((col === 'scenes' || col === 'pages' || col === 'groups') && field === 'parent' && typeof entry.parent === 'string') {
          danglingTargetId = entry.parent;
        } else if (col === 'scenes' && field === 'variantOf' && typeof entry.variantOf === 'string') {
          danglingTargetId = entry.variantOf;
        }
      }
      return { isEntityScoped: true, ownerId, danglingTargetId };
    }
    const quoted = typeof item?.message === 'string' ? /「([a-z][a-z0-9_-]{1,63})」/.exec(item.message) : null;
    return { isEntityScoped: true, ownerId: quoted ? quoted[1] : null, danglingTargetId: null };
  }

  if (docFile === 'layout.json') {
    if (col === 'nodes' && seg !== undefined && seg !== '') {
      return { isEntityScoped: true, ownerId: unescapePointer(seg), danglingTargetId: null };
    }
    return { isEntityScoped: false, ownerId: null, danglingTargetId: null };
  }

  if (docFile === 'overrides.json') {
    if (col === 'scenes' && seg !== undefined && seg !== '') {
      return { isEntityScoped: true, ownerId: unescapePointer(seg), danglingTargetId: null };
    }
    return { isEntityScoped: false, ownerId: null, danglingTargetId: null };
  }

  if (docFile === 'annotations.json') {
    if (col === 'items' && seg !== undefined && seg !== '') {
      if (!/^\d+$/.test(seg)) return { isEntityScoped: true, ownerId: unescapePointer(seg), danglingTargetId: null };
      const entry = Array.isArray(docs.annotations?.items) ? docs.annotations.items[Number(seg)] : null;
      const ownerId = isPlainObject(entry) && typeof entry.id === 'string' && entry.id
        ? entry.id
        : (Array.isArray(docs.annotations?.items) ? '__anonymous_entity__' : null);
      const danglingTargetId = isPlainObject(entry) && field === 'scene' && typeof entry.scene === 'string' ? entry.scene : null;
      return { isEntityScoped: true, ownerId, danglingTargetId };
    }
    return { isEntityScoped: false, ownerId: null, danglingTargetId: null };
  }

  if (docFile === 'changes.json') {
    if ((col === 'items' || col === 'batches') && seg !== undefined && seg !== '') {
      if (!/^\d+$/.test(seg)) return { isEntityScoped: true, ownerId: unescapePointer(seg), danglingTargetId: null };
      const list = docs.changes?.[col];
      const entry = Array.isArray(list) ? list[Number(seg)] : null;
      const rawId = isPlainObject(entry) ? (entry.id ?? entry.batchId) : null;
      const ownerId = typeof rawId === 'string' && rawId ? rawId : (Array.isArray(list) ? '__anonymous_entity__' : null);
      return { isEntityScoped: true, ownerId, danglingTargetId: null };
    }
    return { isEntityScoped: false, ownerId: null, danglingTargetId: null };
  }

  if (docFile === 'profile.json') {
    if (col === 'identities' && seg !== undefined && seg !== '') {
      return { isEntityScoped: true, ownerId: unescapePointer(seg), danglingTargetId: null };
    }
    if (col === 'services' && seg !== undefined && seg !== '') {
      if (!/^\d+$/.test(seg)) return { isEntityScoped: true, ownerId: unescapePointer(seg), danglingTargetId: null };
      const entry = Array.isArray(docs.profile?.services) ? docs.profile.services[Number(seg)] : null;
      const ownerId = isPlainObject(entry) && typeof entry.id === 'string' && entry.id
        ? entry.id
        : (Array.isArray(docs.profile?.services) ? '__anonymous_entity__' : null);
      return { isEntityScoped: true, ownerId, danglingTargetId: null };
    }
    return { isEntityScoped: false, ownerId: null, danglingTargetId: null };
  }

  return { isEntityScoped: false, ownerId: null, danglingTargetId: null };
}

/**
 * @param {ValidationIssue[]} issues
 * @param {Partial<Record<DocumentName, any>>} docs
 * @returns {ValidationIssue[]}
 */
export function attachProjectIssueScopes(issues, docs) {
  for (const item of issues) {
    ISSUE_SCOPE_META.set(item, resolveIssueScope(item, docs));
  }
  return issues;
}

/**
 * @param {unknown} input
 * @param {string} at
 * @returns {{ issues: ValidationIssue[], data?: unknown }}
 */
function parseRawDocumentInput(input, at) {
  if (typeof input !== 'string') return { issues: [], data: input };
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
  return { issues: [], data: parsed.data };
}

/**
 * 轻量顶层信封与容器结构校验：
 * 仅校验 JSON 语法、重复键、顶层对象、schema 版本兼容以及顶层数组/对象容器结构，
 * 不因单块历史废弃画板或节点的内部字段瑕疵阻塞读取与自愈删除
 * @template {DocumentName} K
 * @param {K} name
 * @param {DocumentSchemaMap[K] | string | unknown} input
 * @param {SchemaVersionCheckOptions} [options]
 * @returns {ValidationIssue[]}
 */
export function validateDocumentEnvelope(name, input, options = {}) {
  if (!Object.hasOwn(validators, name)) throw new TypeError('未知的描述文件类型');
  const at = '/' + name + '.json';
  const parsed = parseRawDocumentInput(input, at);
  if (parsed.issues.length) return parsed.issues;
  const data = parsed.data;
  if (!isPlainObject(data)) {
    return [issue('error', at, 'STRUCTURE_INVALID', '字段不符合 schema 约束（type）')];
  }
  if (data.schema === undefined) {
    return [issue('error', at + '/schema', 'STRUCTURE_INVALID', '字段不符合 schema 约束（required）')];
  }
  if (hasUnsupportedMajor(data, options)) {
    return [issue('error', at + '/schema', 'SCHEMA_MAJOR_UNSUPPORTED', '此 schema 主版本需要升级工具')];
  }

  const rule = ENVELOPE_RULES[name];
  /** @type {ValidationIssue[]} */
  const issues = [];
  for (const reqField of rule.requiredStrings ?? []) {
    if (data[reqField] === undefined) {
      issues.push(issue('error', `${at}/${pointerPart(reqField)}`, 'STRUCTURE_INVALID', '字段不符合 schema 约束（required）'));
    } else if (typeof data[reqField] !== 'string' || !data[reqField].trim()) {
      issues.push(issue('error', `${at}/${pointerPart(reqField)}`, 'STRUCTURE_INVALID', '字段不符合 schema 约束（type）'));
    }
  }
  for (const arrField of rule.arrays ?? []) {
    const val = data[arrField];
    if (val === undefined) continue;
    if (!Array.isArray(val)) {
      issues.push(issue('error', `${at}/${pointerPart(arrField)}`, 'STRUCTURE_INVALID', '字段不符合 schema 约束（type）'));
      continue;
    }
    for (const [idx, entry] of val.entries()) {
      if (!isPlainObject(entry)) {
        issues.push(issue('error', `${at}/${pointerPart(arrField)}/${idx}`, 'STRUCTURE_INVALID', '字段不符合 schema 约束（type）'));
      }
    }
  }
  for (const objField of rule.objects ?? []) {
    const val = data[objField];
    if (val !== undefined && !isPlainObject(val)) {
      issues.push(issue('error', `${at}/${pointerPart(objField)}`, 'STRUCTURE_INVALID', '字段不符合 schema 约束（type）'));
    }
  }
  return attachProjectIssueScopes(issues, { [name]: data });
}

/**
 * 无损升级文档 schema 版本号并做向后兼容归一化（纯函数，不修改入参对象）
 * @param {DocumentName | string | null | undefined} name
 * @param {any} data
 * @param {string | number} [targetVersion]
 * @returns {any}
 */
export function migrateDocumentToVersion(name, data, targetVersion = SCHEMA_VERSION) {
  if (!isPlainObject(data)) {
    throw new TypeError('待迁移的描述文件顶层必须是 JSON 对象');
  }
  if (!parseSchemaVersion(targetVersion)) {
    throw new TypeError(`无效的目标 schema 版本：${String(targetVersion)}`);
  }
  const versionKey = (!Object.hasOwn(data, 'schema') && Object.hasOwn(data, 'schemaVersion'))
    ? 'schemaVersion'
    : 'schema';
  const currentVersion = data[versionKey];
  if (currentVersion !== undefined) {
    const cmp = compareSchemaVersions(currentVersion, targetVersion);
    if (cmp === null) {
      throw Object.assign(new Error(`不兼容的 schema 版本：${String(currentVersion)}`), { code: 'SCHEMA_MAJOR_UNSUPPORTED' });
    }
    if (cmp === 1) {
      throw Object.assign(new Error(`不支持从高版本 ${String(currentVersion)} 降级至 ${String(targetVersion)}`), { code: 'SCHEMA_MAJOR_UNSUPPORTED' });
    }
  }

  const next = structuredClone(data);
  next[versionKey] = targetVersion;

  if (name === 'canvas') {
    for (const arrField of ENVELOPE_RULES.canvas.arrays ?? []) {
      if (next[arrField] === null) delete next[arrField];
    }
    if (Array.isArray(next.scenes)) {
      next.scenes = next.scenes.map((/** @type {any} */ scene) => {
        if (!isPlainObject(scene)) return scene;
        if (scene.source === undefined || scene.source === null) {
          return { ...scene, source: { kind: 'placeholder' } };
        }
        if (isPlainObject(scene.source) && scene.source.kind === undefined) {
          const inferredKind = typeof scene.source.frameId === 'string'
            ? 'frame'
            : typeof scene.source.src === 'string'
              ? 'image'
              : ((typeof scene.source.service === 'string' || typeof scene.source.url === 'string') ? 'url' : 'placeholder');
          return { ...scene, source: { kind: inferredKind, ...scene.source } };
        }
        return scene;
      });
    }
  } else if (name === 'layout') {
    if (next.nodes === null) delete next.nodes;
    if (next.view === null) delete next.view;
  } else if (name === 'annotations' || name === 'changes') {
    if (next.items === null) next.items = [];
    if (name === 'changes' && next.batches === null) next.batches = [];
  } else if (name === 'overrides') {
    if (next.scenes === null) next.scenes = {};
  }

  return next;
}

/**
 * @template {DocumentName} K
 * @param {K} name
 * @param {unknown} input
 * @param {string} at
 * @param {SchemaVersionCheckOptions} [options]
 * @returns {{ issues: ValidationIssue[], data?: DocumentSchemaMap[K], parsedData?: unknown }}
 */
export function checkStructure(name, input, at, options = {}) {
  const parsed = parseRawDocumentInput(input, at);
  if (parsed.issues.length) return { issues: parsed.issues };
  const data = parsed.data;
  if (hasUnsupportedMajor(data, options)) {
    return {
      issues: [issue('error', at + '/schema', 'SCHEMA_MAJOR_UNSUPPORTED', '此 schema 主版本需要升级工具')],
    };
  }
  const check = validators[name];
  const candidate = isPlainObject(data) && typeof data.schema === 'string' && data.schema !== SCHEMA_VERSION
    ? { ...data, schema: SCHEMA_VERSION }
    : data;
  if (check(candidate)) {
    return { issues: [], data: /** @type {DocumentSchemaMap[K]} */ (data), parsedData: data };
  }
  const issues = check.errors.map(/** @param {any} error */ error => issue(
    'error',
    at + error.instancePath + (error.keyword === 'required' ? '/' + pointerPart(error.params.missingProperty) : ''),
    'STRUCTURE_INVALID',
    '字段不符合 schema 约束（' + error.keyword + '）',
  ));
  if (isPlainObject(data)) attachProjectIssueScopes(issues, { [name]: data });
  return { issues, parsedData: data };
}

/**
 * @template {DocumentName} K
 * @param {K} name
 * @param {DocumentSchemaMap[K] | string | unknown} input
 * @param {SchemaVersionCheckOptions} [options]
 * @returns {ValidationIssue[]}
 */
export function validateDocument(name, input, options = {}) {
  if (!Object.hasOwn(validators, name)) throw new TypeError('未知的描述文件类型');
  return checkStructure(name, input, '/' + name + '.json', options).issues;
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
