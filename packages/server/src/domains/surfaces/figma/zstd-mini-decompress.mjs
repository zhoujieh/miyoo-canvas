// @ts-check
/**
 * 轻量 `fig-kiwi` 压缩块解压器（优先 Node 原生 Zstd/Deflate，内置纯 ESM Zstd 帧兜底与解压炸弹边界校验）。
 * 严禁引入第三方运行时依赖；默认最大解压输出限制 16 MiB。
 */

import zlib from 'node:zlib';

export const DEFAULT_MAX_DECOMPRESSED_BYTES = 16 * 1024 * 1024;
const ZSTD_MAGIC_0 = 0x28;
const ZSTD_MAGIC_1 = 0xb5;
const ZSTD_MAGIC_2 = 0x2f;
const ZSTD_MAGIC_3 = 0xfd;
const SKIPPABLE_BASE = 0x184d2a50;
const SKIPPABLE_MAX = 0x184d2a5f;

/**
 * 判断二进制块是否以 Zstandard 帧魔数（或 Skippable 帧魔数）开头。
 * @param {Uint8Array} buf
 * @returns {boolean}
 */
export function isZstdBuffer(buf) {
  if (!buf || buf.length < 4) return false;
  if (
    buf[0] === ZSTD_MAGIC_0
    && buf[1] === ZSTD_MAGIC_1
    && buf[2] === ZSTD_MAGIC_2
    && buf[3] === ZSTD_MAGIC_3
  ) {
    return true;
  }
  const magic = (buf[0] | (buf[1] << 8) | (buf[2] << 16) | (buf[3] << 24)) >>> 0;
  return magic >= SKIPPABLE_BASE && magic <= SKIPPABLE_MAX;
}

/**
 * 读取小端无符号 32 位整数。
 * @param {Uint8Array} buf
 * @param {number} offset
 * @returns {number}
 */
function readU32LE(buf, offset) {
  return (
    buf[offset]
    | (buf[offset + 1] << 8)
    | (buf[offset + 2] << 16)
    | (buf[offset + 3] << 24)
  ) >>> 0;
}

/**
 * 读取小端无符号 16 位整数。
 * @param {Uint8Array} buf
 * @param {number} offset
 * @returns {number}
 */
function readU16LE(buf, offset) {
  return buf[offset] | (buf[offset + 1] << 8);
}

/**
 * 解析 Zstandard Frame Header，返回负载起始偏移与帧属性。
 * @param {Uint8Array} buf
 * @param {number} startOffset
 * @param {number} maxBytes
 */
function parseZstdFrameHeader(buf, startOffset, maxBytes) {
  let pos = startOffset + 4;
  if (pos >= buf.length) throw new Error('ZSTD_TRUNCATED_HEADER');

  const fhd = buf[pos++];
  const fcsFlag = (fhd >>> 6) & 3;
  const singleSegment = ((fhd >>> 5) & 1) === 1;
  const hasChecksum = ((fhd >>> 2) & 1) === 1;
  const dictIdFlag = fhd & 3;
  if (((fhd >>> 3) & 1) !== 0) {
    throw new Error('ZSTD_RESERVED_BIT_SET');
  }

  let windowSize = 0;
  if (!singleSegment) {
    if (pos >= buf.length) throw new Error('ZSTD_TRUNCATED_WINDOW');
    const wd = buf[pos++];
    const exponent = wd >>> 3;
    const mantissa = wd & 7;
    const windowBase = 1 << (10 + exponent);
    windowSize = windowBase + (windowBase >>> 3) * mantissa;
  }

  const dictIdBytes = dictIdFlag === 0 ? 0 : (1 << (dictIdFlag - 1));
  if (pos + dictIdBytes > buf.length) throw new Error('ZSTD_TRUNCATED_DICT_ID');
  if (dictIdBytes > 0) {
    throw new Error('ZSTD_EXTERNAL_DICTIONARY_UNSUPPORTED');
  }
  pos += dictIdBytes;

  let contentSize = null;
  const fcsFieldSize = fcsFlag === 0 ? (singleSegment ? 1 : 0) : (1 << fcsFlag);
  if (pos + fcsFieldSize > buf.length) throw new Error('ZSTD_TRUNCATED_FCS');
  if (fcsFieldSize === 1) {
    contentSize = buf[pos];
  } else if (fcsFieldSize === 2) {
    contentSize = readU16LE(buf, pos) + 256;
  } else if (fcsFieldSize === 4) {
    contentSize = readU32LE(buf, pos);
  } else if (fcsFieldSize === 8) {
    const lo = readU32LE(buf, pos);
    const hi = readU32LE(buf, pos + 4);
    if (hi > 0 || lo > maxBytes) {
      throw new Error('ZSTD_DECOMPRESS_LIMIT_EXCEEDED');
    }
    contentSize = lo;
  }
  pos += fcsFieldSize;

  if (contentSize !== null && contentSize > maxBytes) {
    throw new Error('ZSTD_DECOMPRESS_LIMIT_EXCEEDED');
  }

  return { offset: pos, contentSize, hasChecksum, windowSize };
}

/**
 * 纯 ESM 只读 Zstd 帧解压兜底（适用于无原生 `zlib.zstdDecompressSync` 的 Node 22.13~22.14 环境）：
 * 完整支持 Skippable 帧、Frame Header 体积炸弹校验、Raw 块与 RLE 块；
 * 遇到需完整 FSE 熵解码的 Compressed 块时明确抛 `ZSTD_COMPRESSED_BLOCK_REQUIRES_NATIVE` 以便上层平滑降级。
 * @param {Uint8Array} input
 * @param {number} [maxBytes]
 * @returns {Buffer}
 */
export function decompressZstdFallback(input, maxBytes = DEFAULT_MAX_DECOMPRESSED_BYTES) {
  if (!(input instanceof Uint8Array) || input.length < 4) {
    throw new Error('ZSTD_INVALID_INPUT');
  }
  const chunks = [];
  let totalOutput = 0;
  let pos = 0;

  while (pos < input.length) {
    if (pos + 4 > input.length) throw new Error('ZSTD_TRUNCATED_MAGIC');
    const magic = readU32LE(input, pos);

    if (magic >= SKIPPABLE_BASE && magic <= SKIPPABLE_MAX) {
      if (pos + 8 > input.length) throw new Error('ZSTD_TRUNCATED_SKIPPABLE');
      const skipSize = readU32LE(input, pos + 4);
      pos += 8 + skipSize;
      if (pos > input.length) throw new Error('ZSTD_TRUNCATED_SKIPPABLE_PAYLOAD');
      continue;
    }

    if (magic !== ((ZSTD_MAGIC_0 | (ZSTD_MAGIC_1 << 8) | (ZSTD_MAGIC_2 << 16) | (ZSTD_MAGIC_3 << 24)) >>> 0)) {
      throw new Error('ZSTD_INVALID_MAGIC');
    }

    const header = parseZstdFrameHeader(input, pos, maxBytes);
    pos = header.offset;
    let frameOutput = 0;
    let lastBlock = false;

    while (!lastBlock) {
      if (pos + 3 > input.length) throw new Error('ZSTD_TRUNCATED_BLOCK_HEADER');
      const bh = input[pos] | (input[pos + 1] << 8) | (input[pos + 2] << 16);
      pos += 3;
      lastBlock = (bh & 1) === 1;
      const blockType = (bh >>> 1) & 3;
      const blockSize = bh >>> 3;

      if (blockType === 0) {
        // Raw Block
        if (pos + blockSize > input.length) throw new Error('ZSTD_TRUNCATED_RAW_BLOCK');
        if (totalOutput + blockSize > maxBytes) throw new Error('ZSTD_DECOMPRESS_LIMIT_EXCEEDED');
        chunks.push(Buffer.from(input.subarray(pos, pos + blockSize)));
        pos += blockSize;
        totalOutput += blockSize;
        frameOutput += blockSize;
      } else if (blockType === 1) {
        // RLE Block
        if (pos + 1 > input.length) throw new Error('ZSTD_TRUNCATED_RLE_BLOCK');
        if (totalOutput + blockSize > maxBytes) throw new Error('ZSTD_DECOMPRESS_LIMIT_EXCEEDED');
        const byteVal = input[pos++];
        chunks.push(Buffer.alloc(blockSize, byteVal));
        totalOutput += blockSize;
        frameOutput += blockSize;
      } else if (blockType === 2) {
        throw new Error('ZSTD_COMPRESSED_BLOCK_REQUIRES_NATIVE');
      } else {
        throw new Error('ZSTD_RESERVED_BLOCK_TYPE');
      }
    }

    if (header.contentSize !== null && frameOutput !== header.contentSize) {
      throw new Error('ZSTD_CONTENT_SIZE_MISMATCH');
    }
    if (header.hasChecksum) {
      if (pos + 4 > input.length) throw new Error('ZSTD_TRUNCATED_CHECKSUM');
      pos += 4;
    }
  }

  return Buffer.concat(chunks, totalOutput);
}

/**
 * 解压单个 `fig-kiwi` 压缩块（自动识别 Zstd / Raw Deflate / Zlib，强制最大输出体积限制防炸弹）。
 * @param {Uint8Array | Buffer} chunk
 * @param {{ maxBytes?: number, forceFallback?: boolean }} [options]
 * @returns {Buffer}
 */
export function decompressFigKiwiChunk(chunk, options = {}) {
  const maxBytes = Number.isFinite(options.maxBytes) && (options.maxBytes ?? 0) > 0
    ? /** @type {number} */ (options.maxBytes)
    : DEFAULT_MAX_DECOMPRESSED_BYTES;
  const forceFallback = options.forceFallback === true;

  if (!(chunk instanceof Uint8Array) || chunk.length === 0) {
    throw new Error('FIG_KIWI_EMPTY_CHUNK');
  }

  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  if (isZstdBuffer(buf)) {
    const nativeZstd = /** @type {any} */ (zlib).zstdDecompressSync;
    if (!forceFallback && typeof nativeZstd === 'function') {
      /** @type {Buffer} */
      const out = nativeZstd(buf, { maxOutputLength: maxBytes });
      if (out.length > maxBytes) throw new Error('ZSTD_DECOMPRESS_LIMIT_EXCEEDED');
      return out;
    }
    return decompressZstdFallback(buf, maxBytes);
  }

  try {
    const out = zlib.inflateRawSync(buf, { maxOutputLength: maxBytes });
    if (out.length > maxBytes) throw new Error('DEFLATE_DECOMPRESS_LIMIT_EXCEEDED');
    return out;
  } catch (rawErr) {
    // 某些旧版或测试样本可能携带标准 zlib 头，做一次兜底尝试。
    if (rawErr && typeof rawErr === 'object' && 'code' in rawErr && rawErr.code === 'ERR_BUFFER_TOO_LARGE') {
      throw new Error('DEFLATE_DECOMPRESS_LIMIT_EXCEEDED');
    }
    const out = zlib.inflateSync(buf, { maxOutputLength: maxBytes });
    if (out.length > maxBytes) throw new Error('DEFLATE_DECOMPRESS_LIMIT_EXCEEDED');
    return out;
  }
}
