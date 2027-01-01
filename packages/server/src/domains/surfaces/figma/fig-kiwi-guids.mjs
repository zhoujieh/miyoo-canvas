// @ts-check
/**
 * 轻量 `fig-kiwi` 二进制与 Kiwi Schema 动态解码器（零第三方依赖）：
 * 仅提取 `NodeChange` 的 `guid(sessionID, localID)`、`parentIndex`、`type`、`name`，
 * 用于还原 Figma 剪贴板粘贴根下的顶层 `FRAME / SECTION / COMPONENT / INSTANCE` 节点 ID。
 */

import { DEFAULT_MAX_DECOMPRESSED_BYTES, decompressFigKiwiChunk } from './zstd-mini-decompress.mjs';

const FIG_KIWI_MAGIC = 'fig-kiwi';
const MAX_RECURSION_DEPTH = 64;
const MAX_ARRAY_LENGTH = 500_000;
const TOP_LEVEL_TYPES = new Set(['FRAME', 'SECTION', 'COMPONENT', 'COMPONENT_SET', 'INSTANCE']);

/**
 * @typedef {{ name: string, typeId: number, isArray: boolean, value: number }} KiwiField
 * @typedef {{ name: string, kind: number, fields: KiwiField[], fieldById: Map<number, KiwiField>, enumByValue: Map<number, string> }} KiwiDefinition
 * @typedef {{ definitions: KiwiDefinition[], byName: Map<string, KiwiDefinition> }} KiwiSchema
 */

class KiwiByteReader {
  /** @param {Uint8Array} bytes */
  constructor(bytes) {
    this.bytes = bytes;
    this.offset = 0;
  }

  /** @returns {number} */
  readByte() {
    if (this.offset >= this.bytes.length) throw new Error('KIWI_UNEXPECTED_EOF');
    return this.bytes[this.offset++];
  }

  /** @returns {number} */
  readVarUint() {
    let value = 0;
    let shift = 0;
    while (true) {
      const byte = this.readByte();
      value |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return value >>> 0;
      shift += 7;
      if (shift > 35) throw new Error('KIWI_VARUINT_OVERFLOW');
    }
  }

  /** @returns {number} */
  readVarInt() {
    const raw = this.readVarUint();
    return (raw >>> 1) ^ -(raw & 1);
  }

  /** @returns {number} */
  readVarFloat() {
    const first = this.readByte();
    if (first === 0) return 0;
    if (this.offset + 3 > this.bytes.length) throw new Error('KIWI_UNEXPECTED_EOF');
    const bits = (
      first
      | (this.bytes[this.offset] << 8)
      | (this.bytes[this.offset + 1] << 16)
      | (this.bytes[this.offset + 2] << 24)
    ) >>> 0;
    this.offset += 3;
    const restored = ((bits << 23) | (bits >>> 9)) >>> 0;
    const dv = new DataView(new ArrayBuffer(4));
    dv.setUint32(0, restored, true);
    return dv.getFloat32(0, true);
  }

  /** @returns {string} */
  readString() {
    const start = this.offset;
    while (this.offset < this.bytes.length && this.bytes[this.offset] !== 0) {
      this.offset += 1;
    }
    if (this.offset >= this.bytes.length) throw new Error('KIWI_UNTERMINATED_STRING');
    const str = Buffer.from(this.bytes.subarray(start, this.offset)).toString('utf8');
    this.offset += 1;
    return str;
  }
}

/**
 * 解码二进制 Kiwi Schema 定义表。
 * @param {Uint8Array} buf
 * @returns {KiwiSchema}
 */
export function decodeKiwiSchema(buf) {
  const reader = new KiwiByteReader(buf);
  const defCount = reader.readVarUint();
  if (defCount > 5000) throw new Error('KIWI_SCHEMA_TOO_LARGE');

  /** @type {KiwiDefinition[]} */
  const definitions = [];
  /** @type {Map<string, KiwiDefinition>} */
  const byName = new Map();

  for (let i = 0; i < defCount; i += 1) {
    const name = reader.readString();
    const kind = reader.readByte(); // 0=ENUM, 1=STRUCT, 2=MESSAGE
    const fieldCount = reader.readVarUint();
    /** @type {KiwiField[]} */
    const fields = [];
    /** @type {Map<number, KiwiField>} */
    const fieldById = new Map();
    /** @type {Map<number, string>} */
    const enumByValue = new Map();

    for (let j = 0; j < fieldCount; j += 1) {
      const fieldName = reader.readString();
      const typeId = reader.readVarInt();
      const isArray = reader.readByte() !== 0;
      const value = reader.readVarUint();
      const field = { name: fieldName, typeId, isArray, value };
      fields.push(field);
      fieldById.set(value, field);
      enumByValue.set(value, fieldName);
    }

    const def = { name, kind, fields, fieldById, enumByValue };
    definitions.push(def);
    byName.set(name, def);
  }

  return { definitions, byName };
}

/**
 * 按类型 ID 解码单个 Kiwi 值（内置标量 / ENUM / STRUCT / MESSAGE）。
 * @param {KiwiByteReader} reader
 * @param {KiwiSchema} schema
 * @param {number} typeId
 * @param {number} depth
 * @returns {any}
 */
function readKiwiSingle(reader, schema, typeId, depth) {
  if (depth > MAX_RECURSION_DEPTH) throw new Error('KIWI_MAX_DEPTH_EXCEEDED');
  switch (typeId) {
    case -1: return reader.readByte() !== 0;
    case -2: return reader.readByte();
    case -3: return reader.readVarInt();
    case -4: return reader.readVarUint();
    case -5: return reader.readVarFloat();
    case -6: return reader.readString();
    default: break;
  }
  const def = schema.definitions[typeId];
  if (!def) throw new Error(`KIWI_UNKNOWN_TYPE:${typeId}`);

  if (def.kind === 0) {
    const val = reader.readVarUint();
    return def.enumByValue.get(val) ?? val;
  }
  if (def.kind === 1) {
    /** @type {Record<string, any>} */
    const obj = {};
    for (const field of def.fields) {
      obj[field.name] = readKiwiFieldValue(reader, schema, field, depth + 1);
    }
    return obj;
  }
  if (def.kind === 2) {
    /** @type {Record<string, any>} */
    const obj = {};
    while (true) {
      const fieldId = reader.readVarUint();
      if (fieldId === 0) break;
      const field = def.fieldById.get(fieldId);
      if (!field) throw new Error(`KIWI_UNKNOWN_FIELD:${def.name}#${fieldId}`);
      obj[field.name] = readKiwiFieldValue(reader, schema, field, depth + 1);
    }
    return obj;
  }
  throw new Error(`KIWI_INVALID_DEF_KIND:${def.kind}`);
}

/**
 * 读取字段值（支持标量与数组）。
 * @param {KiwiByteReader} reader
 * @param {KiwiSchema} schema
 * @param {KiwiField} field
 * @param {number} depth
 * @returns {any}
 */
function readKiwiFieldValue(reader, schema, field, depth) {
  if (!field.isArray) {
    return readKiwiSingle(reader, schema, field.typeId, depth);
  }
  const len = reader.readVarUint();
  if (len > MAX_ARRAY_LENGTH) throw new Error('KIWI_ARRAY_TOO_LARGE');
  if (field.typeId === -2) {
    if (reader.offset + len > reader.bytes.length) throw new Error('KIWI_UNEXPECTED_EOF');
    const slice = reader.bytes.subarray(reader.offset, reader.offset + len);
    reader.offset += len;
    return slice;
  }
  const arr = new Array(len);
  for (let i = 0; i < len; i += 1) {
    arr[i] = readKiwiSingle(reader, schema, field.typeId, depth);
  }
  return arr;
}

/**
 * 将 `guid` 对象格式化为 `sessionID:localID`。
 * @param {any} guid
 * @returns {string | null}
 */
function formatGuid(guid) {
  if (!guid || typeof guid !== 'object') return null;
  const s = guid.sessionID;
  const l = guid.localID;
  if (typeof s !== 'number' || typeof l !== 'number') return null;
  if (!Number.isFinite(s) || !Number.isFinite(l)) return null;
  return `${s}:${l}`;
}

/**
 * 解析 `fig-kiwi` 二进制容器（8B 魔数 + 4B 版本 + 两段长度前缀压缩块）。
 * @param {Uint8Array | Buffer} rawBuffer
 * @param {{ maxBytes?: number, forceFallback?: boolean }} [options]
 */
export function parseFigKiwiBinary(rawBuffer, options = {}) {
  const buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer);
  if (buf.length < 20) throw new Error('FIG_KIWI_TOO_SHORT');
  const magic = buf.subarray(0, 8).toString('ascii');
  if (magic !== FIG_KIWI_MAGIC) throw new Error('FIG_KIWI_INVALID_MAGIC');

  const version = buf.readUInt32LE(8);
  let pos = 12;

  const schemaLen = buf.readUInt32LE(pos);
  pos += 4;
  if (pos + schemaLen + 4 > buf.length) throw new Error('FIG_KIWI_TRUNCATED_SCHEMA');
  const schemaChunk = buf.subarray(pos, pos + schemaLen);
  pos += schemaLen;

  const dataLen = buf.readUInt32LE(pos);
  pos += 4;
  if (pos + dataLen > buf.length) throw new Error('FIG_KIWI_TRUNCATED_DATA');
  const dataChunk = buf.subarray(pos, pos + dataLen);

  const maxBytes = options.maxBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES;
  const schemaBytes = decompressFigKiwiChunk(schemaChunk, { maxBytes, forceFallback: options.forceFallback });
  const dataBytes = decompressFigKiwiChunk(dataChunk, { maxBytes, forceFallback: options.forceFallback });

  const schema = decodeKiwiSchema(schemaBytes);
  const messageDef = schema.byName.get('Message');
  if (!messageDef) throw new Error('FIG_KIWI_MISSING_MESSAGE_DEF');
  const messageTypeId = schema.definitions.indexOf(messageDef);
  const message = readKiwiSingle(new KiwiByteReader(dataBytes), schema, messageTypeId, 0);

  return { version, schema, message };
}

/**
 * 从 `fig-kiwi` 二进制数据中提取粘贴根下的顶层 `FRAME / SECTION / COMPONENT / INSTANCE` 节点 ID 列表。
 * @param {Uint8Array | Buffer} rawBuffer
 * @param {{ maxBytes?: number, forceFallback?: boolean }} [options]
 * @returns {{ version: number, nodeIds: string[], nodes: Array<{ id: string, type: string, name: string }> }}
 */
export function extractTopLevelGuidsFromKiwi(rawBuffer, options = {}) {
  const { version, message } = parseFigKiwiBinary(rawBuffer, options);
  const changes = Array.isArray(message?.nodeChanges) ? message.nodeChanges : [];

  /** @type {Map<string, { id: string, parentId: string | null, type: string, name: string }>} */
  const byId = new Map();
  /** @type {Array<{ id: string, parentId: string | null, type: string, name: string }>} */
  const ordered = [];

  for (const nc of changes) {
    if (!nc || typeof nc !== 'object') continue;
    const id = formatGuid(nc.guid);
    if (!id) continue;
    const parentId = formatGuid(nc.parentIndex?.guid);
    const type = typeof nc.type === 'string' ? nc.type : String(nc.type ?? '');
    const name = typeof nc.name === 'string' ? nc.name : '';
    const entry = { id, parentId, type, name };
    if (!byId.has(id)) {
      byId.set(id, entry);
      ordered.push(entry);
    }
  }

  // 识别粘贴根（DOCUMENT / CANVAS 或不在集合内的父节点）
  const containerIds = new Set();
  for (const item of ordered) {
    if (item.type === 'DOCUMENT' || item.type === 'CANVAS') {
      containerIds.add(item.id);
    }
  }

  /** @type {Array<{ id: string, type: string, name: string }>} */
  const topNodes = [];
  const seen = new Set();

  for (const item of ordered) {
    if (!TOP_LEVEL_TYPES.has(item.type)) continue;
    const parentInSet = item.parentId ? byId.has(item.parentId) : false;
    const isDirectUnderRoot = !item.parentId || !parentInSet || containerIds.has(item.parentId);
    if (!isDirectUnderRoot) continue;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    topNodes.push({ id: item.id, type: item.type, name: item.name });
  }

  return {
    version,
    nodeIds: topNodes.map(n => n.id),
    nodes: topNodes,
  };
}
