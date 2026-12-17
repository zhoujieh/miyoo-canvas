import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';

const MiB = 1024 ** 2;
const maxAssetBytes = 10 * MiB;

const imageTypes = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/gif', '.gif'],
  ['image/webp', '.webp'],
]);

function matchesImageSignature(bytes, mime) {
  if (mime === 'image/png') {
    return bytes.length >= 8 &&
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  }
  if (mime === 'image/jpeg') {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mime === 'image/gif') {
    if (bytes.length < 6) return false;
    const header = bytes.subarray(0, 6).toString('ascii');
    return header === 'GIF87a' || header === 'GIF89a';
  }
  if (mime === 'image/webp') {
    return bytes.length >= 12 &&
      bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
      bytes.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  return false;
}

class AssetUploadError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readAssetBytes(request) {
  const tooLarge = () => new AssetUploadError(413, '图片不能超过 10 MiB');
  if (Number(request.headers['content-length']) > maxAssetBytes) throw tooLarge();
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > maxAssetBytes) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

/**
 * 接收画布粘贴的图片二进制并安全写入项目 canvas/assets/ 目录。
 */
export async function uploadCanvasAsset(request, { projectDir, descDir, origin }) {
  if (request.method !== 'POST') {
    return { status: 405, headers: { Allow: 'POST' }, body: { message: '请求方法不受支持' } };
  }
  if (request.headers.origin !== origin) {
    return { status: 403, body: { message: 'Origin 不匹配' } };
  }
  const fetchSite = request.headers['sec-fetch-site'];
  if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return { status: 403, body: { message: '跨站请求被拒绝' } };
  }
  const contentType = String(request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  const ext = imageTypes.get(contentType);
  if (!ext) {
    return { status: 415, body: { message: '仅支持 PNG、JPEG、GIF、WebP 图片' } };
  }

  let bytes;
  try {
    bytes = await readAssetBytes(request);
  } catch (error) {
    if (error instanceof AssetUploadError) {
      return {
        status: error.status,
        headers: error.status === 413 ? { Connection: 'close' } : undefined,
        body: { message: error.message },
      };
    }
    throw error;
  }
  if (!bytes.length || !matchesImageSignature(bytes, contentType)) {
    return { status: 422, body: { message: '图片文件内容无效或与类型不匹配' } };
  }

  const project = await realpath(projectDir);
  const expectedDesc = path.join(project, 'canvas');
  if (await realpath(descDir) !== expectedDesc) {
    return { status: 403, body: { message: '项目描述目录无效' } };
  }
  const assetsDir = path.join(expectedDesc, 'assets');
  await mkdir(assetsDir, { recursive: true });
  if ((await lstat(assetsDir)).isSymbolicLink() || await realpath(assetsDir) !== assetsDir) {
    return { status: 403, body: { message: '素材目录路径无效' } };
  }

  const fileName = 'pasted-' + randomUUID() + ext;
  const target = path.join(assetsDir, fileName);
  await writeFile(target, bytes, { flag: 'wx', mode: 0o644 });
  return {
    status: 201,
    body: { src: 'assets/' + fileName, mime: contentType, size: bytes.length },
  };
}
