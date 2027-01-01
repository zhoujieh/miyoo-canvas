// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';
import { extractTopLevelGuidsFromKiwi } from '../src/domains/surfaces/figma/fig-kiwi-guids.mjs';
import {
  extractFigmetaFromHtml,
  normalizeFigmaNodeId,
  parseFigmaClipboardHtml,
  parseFigmaUrl,
} from '../src/domains/surfaces/figma/figma-url-clipboard.mjs';
import { decompressFigKiwiChunk, decompressZstdFallback } from '../src/domains/surfaces/figma/zstd-mini-decompress.mjs';

/**
 * 编码无符号变长整数（Kiwi LEB128）。
 * @param {number} value
 * @returns {number[]}
 */
function encodeVarUint(value) {
  const out = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

/**
 * 编码有符号变长整数（Kiwi ZigZag）。
 * @param {number} value
 * @returns {number[]}
 */
function encodeVarInt(value) {
  const zigzag = ((value << 1) ^ (value >> 31)) >>> 0;
  return encodeVarUint(zigzag);
}

/** @param {string} str */
function encodeCString(str) {
  return [...Buffer.from(str, 'utf8'), 0];
}

/**
 * 构造极简真实 Kiwi Schema（包含 GUID、ParentIndex、NodeType ENUM、NodeChange、Message）及消息二进制。
 */
function buildSyntheticKiwiPayloads() {
  // Definitions:
  // 0: GUID (STRUCT: sessionID uint, localID uint)
  // 1: ParentIndex (STRUCT: guid GUID, position string)
  // 2: NodeType (ENUM: DOCUMENT=1, CANVAS=2, FRAME=3, SECTION=4, COMPONENT=5, TEXT=6)
  // 3: NodeChange (MESSAGE: 1=guid, 2=parentIndex, 3=type, 4=name)
  // 4: Message (MESSAGE: 1=nodeChanges[])
  /** @type {number[]} */
  const schema = [];
  schema.push(...encodeVarUint(5));

  // 0: GUID
  schema.push(...encodeCString('GUID'), 1, ...encodeVarUint(2));
  schema.push(...encodeCString('sessionID'), ...encodeVarInt(-4), 0, ...encodeVarUint(1));
  schema.push(...encodeCString('localID'), ...encodeVarInt(-4), 0, ...encodeVarUint(2));

  // 1: ParentIndex
  schema.push(...encodeCString('ParentIndex'), 1, ...encodeVarUint(2));
  schema.push(...encodeCString('guid'), ...encodeVarInt(0), 0, ...encodeVarUint(1));
  schema.push(...encodeCString('position'), ...encodeVarInt(-6), 0, ...encodeVarUint(2));

  // 2: NodeType
  schema.push(...encodeCString('NodeType'), 0, ...encodeVarUint(6));
  schema.push(...encodeCString('DOCUMENT'), ...encodeVarInt(0), 0, ...encodeVarUint(1));
  schema.push(...encodeCString('CANVAS'), ...encodeVarInt(0), 0, ...encodeVarUint(2));
  schema.push(...encodeCString('FRAME'), ...encodeVarInt(0), 0, ...encodeVarUint(3));
  schema.push(...encodeCString('SECTION'), ...encodeVarInt(0), 0, ...encodeVarUint(4));
  schema.push(...encodeCString('COMPONENT'), ...encodeVarInt(0), 0, ...encodeVarUint(5));
  schema.push(...encodeCString('TEXT'), ...encodeVarInt(0), 0, ...encodeVarUint(6));

  // 3: NodeChange
  schema.push(...encodeCString('NodeChange'), 2, ...encodeVarUint(4));
  schema.push(...encodeCString('guid'), ...encodeVarInt(0), 0, ...encodeVarUint(1));
  schema.push(...encodeCString('parentIndex'), ...encodeVarInt(1), 0, ...encodeVarUint(2));
  schema.push(...encodeCString('type'), ...encodeVarInt(2), 0, ...encodeVarUint(3));
  schema.push(...encodeCString('name'), ...encodeVarInt(-6), 0, ...encodeVarUint(4));

  // 4: Message
  schema.push(...encodeCString('Message'), 2, ...encodeVarUint(1));
  schema.push(...encodeCString('nodeChanges'), ...encodeVarInt(3), 1, ...encodeVarUint(1));

  // Data: Message with 5 NodeChanges (DOCUMENT -> CANVAS -> [FRAME 12:34, SECTION 12:50], and nested TEXT 12:99 under FRAME)
  /** @type {number[]} */
  const data = [];
  data.push(...encodeVarUint(1)); // field 1: nodeChanges
  data.push(...encodeVarUint(5)); // 5 items

  /**
   * @param {[number, number]} guid
   * @param {[number, number] | null} parent
   * @param {number} typeVal
   * @param {string} name
   */
  const pushNodeChange = (guid, parent, typeVal, name) => {
    data.push(...encodeVarUint(1), ...encodeVarUint(guid[0]), ...encodeVarUint(guid[1]));
    if (parent) {
      data.push(...encodeVarUint(2), ...encodeVarUint(parent[0]), ...encodeVarUint(parent[1]), ...encodeCString('!'));
    }
    data.push(...encodeVarUint(3), ...encodeVarUint(typeVal));
    data.push(...encodeVarUint(4), ...encodeCString(name));
    data.push(0); // end of NodeChange message
  };

  pushNodeChange([0, 0], null, 1, 'Document');
  pushNodeChange([0, 1], [0, 0], 2, 'Internal Canvas');
  pushNodeChange([12, 34], [0, 1], 3, 'Hero Frame');
  pushNodeChange([12, 99], [12, 34], 6, 'Title Text');
  pushNodeChange([12, 50], [0, 1], 4, 'Checkout Section');
  data.push(0); // end of Message

  return { schemaBuf: Buffer.from(schema), dataBuf: Buffer.from(data) };
}

/**
 * 打包 fig-kiwi 二进制容器（支持 deflateRaw 或 zstd）。
 * @param {Buffer} schemaChunk
 * @param {Buffer} dataChunk
 * @param {number} [version]
 */
function packFigKiwi(schemaChunk, dataChunk, version = 20) {
  const header = Buffer.alloc(12);
  header.write('fig-kiwi', 0, 'ascii');
  header.writeUInt32LE(version, 8);
  const len1 = Buffer.alloc(4);
  len1.writeUInt32LE(schemaChunk.length, 0);
  const len2 = Buffer.alloc(4);
  len2.writeUInt32LE(dataChunk.length, 0);
  return Buffer.concat([header, len1, schemaChunk, len2, dataChunk]);
}

/**
 * 构造纯 Raw Block 的标准 Zstandard 帧（用于验证纯 ESM Zstd 兜底解码器）。
 * @param {Buffer} payload
 */
function makeRawZstdFrame(payload) {
  // Magic 0xFD2FB528 + FHD (singleSegment=1, fcsFlag=1 -> 2B FCS = payload.length - 256; for small payload fcsFlag=0, singleSegment=1 -> 1B FCS)
  assert.ok(payload.length <= 255);
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
  const fhd = Buffer.from([0x20, payload.length]); // singleSegment=1, fcsFlag=0 (1-byte FCS)
  const blockHeaderInt = 1 | (0 << 1) | (payload.length << 3); // lastBlock=1, type=0 (Raw)
  const bh = Buffer.from([blockHeaderInt & 0xff, (blockHeaderInt >>> 8) & 0xff, (blockHeaderInt >>> 16) & 0xff]);
  return Buffer.concat([magic, fhd, bh, payload]);
}

describe('figma-url-clipboard & fig-kiwi', () => {
  it('normalizes node-id formats and parses Figma design/file/proto URLs', () => {
    assert.equal(normalizeFigmaNodeId('1-2'), '1:2');
    assert.equal(normalizeFigmaNodeId('1%3A2'), '1:2');
    assert.equal(normalizeFigmaNodeId('I12-34;56-78'), 'I12:34;56:78');
    assert.equal(normalizeFigmaNodeId('not-a-node'), null);

    const design = parseFigmaUrl('https://www.figma.com/design/AbCdEf1234567890/Checkout-Flow?node-id=12-34&t=abc');
    assert.deepEqual(design, {
      fileKey: 'AbCdEf1234567890',
      kind: 'design',
      fileNameHint: 'Checkout Flow',
      nodeIds: ['12:34'],
      mode: 'nodes',
    });

    const fileOnly = parseFigmaUrl('https://figma.com/file/XyZ9876543210/App-UI');
    assert.equal(fileOnly?.mode, 'file');
    assert.deepEqual(fileOnly?.nodeIds, []);

    const protoEncoded = parseFigmaUrl('https://www.figma.com/proto/AbCdEf1234567890/Demo?node-id=1%3A2,3-4');
    assert.deepEqual(protoEncoded?.nodeIds, ['1:2', '3:4']);

    assert.equal(parseFigmaUrl('https://evil.example.com/design/AbCdEf1234567890/Demo'), null);
    assert.equal(parseFigmaUrl('http://www.figma.com/design/AbCdEf1234567890/Demo'), null);
  });

  it('extracts top-level FRAME/SECTION GUIDs from fig-kiwi (Deflate and native Zstd)', () => {
    const { schemaBuf, dataBuf } = buildSyntheticKiwiPayloads();

    // 1. Raw Deflate 样本
    const deflateKiwi = packFigKiwi(zlib.deflateRawSync(schemaBuf), zlib.deflateRawSync(dataBuf));
    const deflateResult = extractTopLevelGuidsFromKiwi(deflateKiwi);
    assert.deepEqual(deflateResult.nodeIds, ['12:34', '12:50']);
    assert.equal(deflateResult.nodes[0].name, 'Hero Frame');
    assert.equal(deflateResult.nodes[1].type, 'SECTION');

    // 2. Node 24 原生 Zstd 样本 + 完整剪贴板 HTML 信封
    const zstdCompress = /** @type {any} */ (zlib).zstdCompressSync;
    assert.equal(typeof zstdCompress, 'function');
    const zstdKiwi = packFigKiwi(zstdCompress(schemaBuf), zstdCompress(dataBuf));
    const figmetaB64 = Buffer.from(JSON.stringify({ fileKey: 'FileKey12345678', pasteID: 7, dataType: 'scene' })).toString('base64');
    const html = `<meta charset='utf-8'><span><!--(figmeta)${figmetaB64}--><!--(figma)${zstdKiwi.toString('base64')}--></span>`;

    const meta = extractFigmetaFromHtml(html);
    assert.equal(meta?.fileKey, 'FileKey12345678');

    const parsed = parseFigmaClipboardHtml(html);
    assert.equal(parsed?.mode, 'nodes');
    assert.equal(parsed?.fileKey, 'FileKey12345678');
    assert.deepEqual(parsed?.targetNodeIds, ['12:34', '12:50']);
  });

  it('supports pure-ESM Zstd fallback for Raw/RLE blocks and blocks decompression bombs', () => {
    const payload = Buffer.from('hello-figma-zstd-raw-block', 'utf8');
    const rawFrame = makeRawZstdFrame(payload);
    const decoded = decompressFigKiwiChunk(rawFrame, { forceFallback: true });
    assert.equal(decoded.toString('utf8'), payload.toString('utf8'));

    // RLE 解压炸弹：声称输出 2000 字节但 maxBytes 限制 512 字节
    const rleMagic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
    const fhd = Buffer.from([0x00, 0x00]); // non-single-segment, no fcs
    const rleBlockSize = 2000;
    const bhInt = 1 | (1 << 1) | (rleBlockSize << 3); // last=1, type=1 (RLE)
    const rleFrame = Buffer.concat([
      rleMagic,
      fhd,
      Buffer.from([bhInt & 0xff, (bhInt >>> 8) & 0xff, (bhInt >>> 16) & 0xff, 0x41]),
    ]);
    assert.throws(() => decompressZstdFallback(rleFrame, 512), /ZSTD_DECOMPRESS_LIMIT_EXCEEDED/);
  });

  it('falls back safely to fallback-file when fig-kiwi payload is corrupted', () => {
    const figmetaB64 = Buffer.from(JSON.stringify({ fileKey: 'FallbackKey99999', pasteID: 1 })).toString('base64');
    const brokenHtml = `<!--(figmeta)${figmetaB64}--><!--(figma)${Buffer.from('not-a-kiwi-payload').toString('base64')}-->`;

    const parsed = parseFigmaClipboardHtml(brokenHtml);
    assert.equal(parsed?.fileKey, 'FallbackKey99999');
    assert.equal(parsed?.mode, 'fallback-file');
    assert.deepEqual(parsed?.targetNodeIds, []);
    assert.ok(parsed?.warning);
  });
});
