// @ts-check
/**
 * 浏览器端离线高清语音模型（FunASR SenseVoiceSmall int8 ONNX）与
 * onnxruntime-web WASM 浏览器运行时固定清单（所有字节数与 SHA-256 均为实测钉死）。
 */

export const BROWSER_STT_MANIFEST_VERSION = 'v4-sensevoice-small-int8-ort';
export const BROWSER_STT_MODEL_ID = 'sensevoice-small';
export const BROWSER_STT_ORT_VERSION = '1.20.1';

const SENSEVOICE_REPO = 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17';
const CMVN_REPO = 'lovemefan/SenseVoice-onnx';
const ORT_DIST_PATH = `onnxruntime-web@${BROWSER_STT_ORT_VERSION}/dist`;

/** @param {string} filename */
function npmUrls(filename) {
  return Object.freeze([
    `https://cdn.jsdelivr.net/npm/${ORT_DIST_PATH}/${filename}`,
    `https://unpkg.com/${ORT_DIST_PATH}/${filename}`,
  ]);
}

/** @param {string} repo @param {string} relPath */
function hfUrls(repo, relPath) {
  return Object.freeze([
    `https://hf-mirror.com/${repo}/resolve/main/${relPath}`,
    `https://huggingface.co/${repo}/resolve/main/${relPath}`,
  ]);
}

export const BROWSER_STT_MANIFEST = Object.freeze([
  Object.freeze({
    key: 'runtime/ort.wasm.min.mjs',
    size: 48904,
    sha256: 'f53ed4792e758e7232f779d479eb8931b97ff3ab2e3b9a33ee00d1251ffdaad6',
    contentType: 'application/javascript; charset=utf-8',
    urls: npmUrls('ort.wasm.min.mjs'),
  }),
  Object.freeze({
    key: 'runtime/ort-wasm-simd-threaded.mjs',
    size: 24618,
    sha256: '745eb7c0ce6f18a6aa521971b2877babc7ffb27eecb58ab3bc6e5ef4692672e8',
    contentType: 'application/javascript; charset=utf-8',
    urls: npmUrls('ort-wasm-simd-threaded.mjs'),
  }),
  Object.freeze({
    key: 'runtime/ort-wasm-simd-threaded.wasm',
    size: 11246032,
    sha256: '207d02be4591c156b0a98f024f3d58005b5b04c92274d759fb390338c63559ea',
    contentType: 'application/wasm',
    urls: npmUrls('ort-wasm-simd-threaded.wasm'),
  }),
  Object.freeze({
    key: 'sensevoice-small/model.int8.onnx',
    size: 239233841,
    sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51',
    contentType: 'application/octet-stream',
    urls: hfUrls(SENSEVOICE_REPO, 'model.int8.onnx'),
  }),
  Object.freeze({
    key: 'sensevoice-small/tokens.txt',
    size: 315894,
    sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
    contentType: 'text/plain; charset=utf-8',
    urls: hfUrls(SENSEVOICE_REPO, 'tokens.txt'),
  }),
  Object.freeze({
    key: 'sensevoice-small/am.mvn',
    size: 11203,
    sha256: '29b3c740a2c0cfc6b308126d31d7f265fa2be74f3bb095cd2f143ea970896ae5',
    contentType: 'text/plain; charset=utf-8',
    urls: hfUrls(CMVN_REPO, 'am.mvn'),
  }),
]);

export const BROWSER_STT_TOTAL_BYTES = BROWSER_STT_MANIFEST.reduce((sum, item) => sum + item.size, 0);

const ALLOWED_EXACT_HOSTS = new Set([
  'hf-mirror.com',
  'huggingface.co',
  'cdn.jsdelivr.net',
  'unpkg.com',
  'registry.npmmirror.com',
]);

const ALLOWED_HOST_SUFFIXES = [
  '.hf.co',
  '.huggingface.co',
  '.hf-mirror.com',
  '.jsdelivr.net',
];

/**
 * 校验下载/重定向目标主机是否在官方镜像与 CDN 严格白名单内。
 * @param {unknown} rawHostname
 * @returns {boolean}
 */
export function isAllowedBrowserSttHost(rawHostname) {
  if (typeof rawHostname !== 'string') return false;
  const host = rawHostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!host || host.includes('..') || !/^[a-z0-9.-]+$/.test(host)) return false;
  if (ALLOWED_EXACT_HOSTS.has(host)) return true;
  return ALLOWED_HOST_SUFFIXES.some(suffix => host.length > suffix.length && host.endsWith(suffix));
}
