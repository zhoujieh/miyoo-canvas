/**
 * 浏览器端离线高清语音模型（onnx-community/whisper-small int8/q8）与
 * @huggingface/transformers 浏览器运行时固定清单（所有字节数与 SHA-256 均为实测钉死）。
 */

export const BROWSER_STT_MANIFEST_VERSION = 'v1-whisper-small-q8-tf3.8.1';
export const BROWSER_STT_MODEL_ID = 'onnx-community/whisper-small';
export const BROWSER_STT_MODEL_REVISION = '36050c46d777d46dc4b5f43f6d90574fc38f8732';
export const BROWSER_STT_TRANSFORMERS_VERSION = '3.8.1';

const HF_MODEL_PATH = `${BROWSER_STT_MODEL_ID}/resolve/${BROWSER_STT_MODEL_REVISION}`;
const NPM_DIST_PATH = `@huggingface/transformers@${BROWSER_STT_TRANSFORMERS_VERSION}/dist`;

function npmUrls(filename) {
  return Object.freeze([
    `https://cdn.jsdelivr.net/npm/${NPM_DIST_PATH}/${filename}`,
    `https://unpkg.com/${NPM_DIST_PATH}/${filename}`,
  ]);
}

function hfUrls(relPath) {
  return Object.freeze([
    `https://hf-mirror.com/${HF_MODEL_PATH}/${relPath}`,
    `https://huggingface.co/${HF_MODEL_PATH}/${relPath}`,
  ]);
}

export const BROWSER_STT_MANIFEST = Object.freeze([
  Object.freeze({
    key: 'runtime/transformers.web.min.js',
    size: 469931,
    sha256: 'a8413eff44e055305b2028885b94caf591ce961b421e83b6d9f39fe8f29bda67',
    contentType: 'application/javascript; charset=utf-8',
    urls: npmUrls('transformers.web.min.js'),
  }),
  Object.freeze({
    key: 'runtime/ort-wasm-simd-threaded.jsep.mjs',
    size: 44484,
    sha256: '08fb86ec433c78bfb032c5d84a68b8e8e5a8d81268fa39e24314179a5767a5b9',
    contentType: 'application/javascript; charset=utf-8',
    urls: npmUrls('ort-wasm-simd-threaded.jsep.mjs'),
  }),
  Object.freeze({
    key: 'runtime/ort-wasm-simd-threaded.jsep.wasm',
    size: 21596019,
    sha256: 'c46655e8a94afc45338d4cb2b840475f88e5012d524509916e505079c00bfa39',
    contentType: 'application/wasm',
    urls: npmUrls('ort-wasm-simd-threaded.jsep.wasm'),
  }),
  Object.freeze({
    key: 'whisper-small/config.json',
    size: 2227,
    sha256: '457854d452f17661e197d74aee12b8e74fb75ba30ebfaa7426d0d61ea1e08a18',
    contentType: 'application/json; charset=utf-8',
    urls: hfUrls('config.json'),
  }),
  Object.freeze({
    key: 'whisper-small/generation_config.json',
    size: 3893,
    sha256: 'f538b28220c6a6d6f1af1458d4141cacb4ef4963df3de98a19490440c412ddf0',
    contentType: 'application/json; charset=utf-8',
    urls: hfUrls('generation_config.json'),
  }),
  Object.freeze({
    key: 'whisper-small/preprocessor_config.json',
    size: 339,
    sha256: 'a6a76d28c93edb273669eb9e0b0636a2bddbb1272c3261e47b7ca6dfdbac1b8d',
    contentType: 'application/json; charset=utf-8',
    urls: hfUrls('preprocessor_config.json'),
  }),
  Object.freeze({
    key: 'whisper-small/tokenizer.json',
    size: 2480466,
    sha256: '27fc476bfe7f17299480be2273fc0608e4d5a99aba2ab5dec5374b4482d1a566',
    contentType: 'application/json; charset=utf-8',
    urls: hfUrls('tokenizer.json'),
  }),
  Object.freeze({
    key: 'whisper-small/tokenizer_config.json',
    size: 282683,
    sha256: '2a4c4281cf9f51ac6ccc406fdc711a087afe6530f671fa7b80953edc498275ce',
    contentType: 'application/json; charset=utf-8',
    urls: hfUrls('tokenizer_config.json'),
  }),
  Object.freeze({
    key: 'whisper-small/added_tokens.json',
    size: 34604,
    sha256: '9715fd2243b6f06a5858b5e32950d2853f73dd5bc201aafcf76f5082a2d8acd1',
    contentType: 'application/json; charset=utf-8',
    urls: hfUrls('added_tokens.json'),
  }),
  Object.freeze({
    key: 'whisper-small/special_tokens_map.json',
    size: 2194,
    sha256: 'e67ae3a0aaa99abcd9f187138e12db1f65c16a14761c50ef10eef2c174a7a691',
    contentType: 'application/json; charset=utf-8',
    urls: hfUrls('special_tokens_map.json'),
  }),
  Object.freeze({
    key: 'whisper-small/normalizer.json',
    size: 52666,
    sha256: 'bf1c507dc8724ca9cf9903640dacfb69dae2f00edee4f21ceba106a7392f26dd',
    contentType: 'application/json; charset=utf-8',
    urls: hfUrls('normalizer.json'),
  }),
  Object.freeze({
    key: 'whisper-small/quantize_config.json',
    size: 10126,
    sha256: '6e0e27f293a5c17ff2ca8046f06079c0120aa2ede6456faac8ec4b3203471a55',
    contentType: 'application/json; charset=utf-8',
    urls: hfUrls('quantize_config.json'),
  }),
  Object.freeze({
    key: 'whisper-small/onnx/encoder_model_quantized.onnx',
    size: 92326160,
    sha256: 'a43a83f3c5361cd591cfa7c36f14b43cf7cb22f47a415cc14a8d557be800fa92',
    contentType: 'application/octet-stream',
    urls: hfUrls('onnx/encoder_model_quantized.onnx'),
  }),
  Object.freeze({
    key: 'whisper-small/onnx/decoder_model_merged_quantized.onnx',
    size: 156750845,
    sha256: 'ec07c3cbb64172c39791e26ee870a65ac22b458c36722bfe2776b3dbf741e0c9',
    contentType: 'application/octet-stream',
    urls: hfUrls('onnx/decoder_model_merged_quantized.onnx'),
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
 */
export function isAllowedBrowserSttHost(rawHostname) {
  if (typeof rawHostname !== 'string') return false;
  const host = rawHostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!host || host.includes('..') || !/^[a-z0-9.-]+$/.test(host)) return false;
  if (ALLOWED_EXACT_HOSTS.has(host)) return true;
  return ALLOWED_HOST_SUFFIXES.some(suffix => host.length > suffix.length && host.endsWith(suffix));
}
