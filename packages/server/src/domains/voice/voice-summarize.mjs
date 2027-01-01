// @ts-check
import { lookup as dnsLookup } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { MAX_TRANSCRIPT_LENGTH } from '../changes/edits-annotations.mjs';
import { redactHeadersAndSecrets } from '../security-public/public-proxy-policy.mjs';
import {
  DEFAULT_MAX_AUDIO_BYTES,
  normalizeMediaMime,
  validAudioMp4,
  validWebm,
} from '../storage/review-media.mjs';
import { isBlockedIp, parseIpv6Groups, resolvePinnedAddresses } from '../proxy-snapshot/snapshot-image.mjs';
import {
  DEFAULT_VOICE_MODEL,
  DEFAULT_VOICE_SYSTEM_PROMPT,
  DEFAULT_VOICE_TEXT_SYSTEM_PROMPT,
  LOCAL_INFERENCE_HOSTS,
  VoiceSummarizeError,
  buildGeminiTargetUrl,
  getServerVoiceRuntimeInfo,
  isOfficialVoiceHost,
  isOpenAiCompatibleEndpoint,
  isServerVoiceSummarizeConfigured,
  isVoicePreferStt,
  resolveServerSttConfig,
  resolveServerVoiceConfig,
  trimVoiceString,
} from './voice-config.mjs';
import { buildOpenAiChatTargetUrl, isRfc1918PrivateIpv4 } from './voice-endpoint-utils.mjs';
import { transcribeVoiceAudio } from './voice-stt.mjs';

export {
  DEFAULT_VOICE_MODEL,
  DEFAULT_VOICE_SYSTEM_PROMPT,
  DEFAULT_VOICE_TEXT_SYSTEM_PROMPT,
  VoiceSummarizeError,
  buildGeminiTargetUrl,
  buildOpenAiChatTargetUrl,
  getServerVoiceRuntimeInfo,
  isOpenAiCompatibleEndpoint,
  isRfc1918PrivateIpv4,
  isServerVoiceSummarizeConfigured,
  resolveServerSttConfig,
  resolveServerVoiceConfig,
};

export const DEFAULT_VOICE_MAX_OUTPUT_TOKENS = 4096;
export const DEFAULT_VOICE_TIMEOUT_MS = 45_000;
export const DEFAULT_VOICE_MAX_CONCURRENT = 3;
export const DEFAULT_VOICE_MAX_QUEUE = 6;
const MAX_URL_LENGTH = 2048;
const MAX_TEXT_REQUEST_BYTES = 64 * 1024;
const AUDIO_UNSUPPORTED_HINT_RE = /未收到(?:可听取的)?音频|没有收到(?:可听取的)?音频|未传入音频|未附带音频|无法听取|没有听到|未能听到|不支持(?:直接)?(?:传|输入|处理)?音频|无法处理音频|未提供音频|音频(?:未收到|缺失|内容为空|不受支持)|no[\s_-]*audio|audio[\s_-]*(?:not[\s_-]*supported|unsupported|missing|not[\s_-]*provided|not[\s_-]*received)|cannot[\s_-]*(?:hear|listen|process[\s_-]*audio)|unsupported[\s_-]*(?:audio|modality|media)/i;
const UPSTREAM_AUDIO_REJECT_RE = /input_audio|inlinedata|inline_data|audio\/(?:webm|mp4|wav|mpeg)|unsupported[\s_-]*(?:mime|media|modality|audio)|does not support audio|audio.*not supported/i;

/** @param {unknown} rawText */
export function detectAudioUnsupportedHint(rawText) {
  return typeof rawText === 'string' && rawText.trim().length > 0 && AUDIO_UNSUPPORTED_HINT_RE.test(rawText);
}
const MAX_UPSTREAM_RESPONSE_BYTES = 2 * 1024 * 1024;
const UNSAFE_URL_CHARS = /[\s\x00-\x1f\x7f\\]/;
const FORBIDDEN_AGENT_HEADERS = ['x-miyoo-agent', 'x-miyoo-agent-token', 'x-miyoo-control-token'];
const REDIRECT_STATUSES = new Set([300, 301, 302, 303, 307, 308]);
/** @param {unknown} rawIp */
function isLoopbackIp(rawIp) {
  const trimmed = String(rawIp || '').trim().toLowerCase();
  if (!trimmed || trimmed.includes('%')) return false;
  const unbracketed = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  const kind = isIP(unbracketed);
  if (kind === 4) {
    const firstOctet = Number(unbracketed.split('.')[0]);
    return firstOctet === 127 || firstOctet === 0;
  }
  if (kind === 6) {
    const g = parseIpv6Groups(unbracketed);
    if (!g) return false;
    const isZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    if (isZeroPrefix && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
    if (isZeroPrefix && g[5] === 0xffff) {
      const firstOctet = g[6] >> 8;
      return firstOctet === 127 || firstOctet === 0;
    }
  }
  return false;
}

/** @param {unknown} raw */
export function normalizeVoiceAudioMime(raw) {
  const base = normalizeMediaMime(raw);
  if (base === 'audio/x-wav' || base === 'audio/wave') return 'audio/wav';
  if (base === 'audio/mp3') return 'audio/mpeg';
  if (base === 'audio/webm' || base === 'audio/mp4' || base === 'audio/wav' || base === 'audio/mpeg') return base;
  return '';
}
/** @param {unknown} bytes */
export function validWav(bytes) {
  return Buffer.isBuffer(bytes)
    && bytes.length >= 44
    && bytes.toString('ascii', 0, 4) === 'RIFF'
    && bytes.toString('ascii', 8, 12) === 'WAVE';
}
/** @param {unknown} bytes */
export function validMp3(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 4) return false;
  if (bytes.toString('ascii', 0, 3) === 'ID3') return true;
  return bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0;
}
/** @param {unknown} bytes @param {string} mime */
export function validVoiceAudioBuffer(bytes, mime) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) return false;
  if (mime === 'audio/webm') return validWebm(bytes);
  if (mime === 'audio/mp4') return validAudioMp4(bytes);
  if (mime === 'audio/wav') return validWav(bytes);
  if (mime === 'audio/mpeg') return validMp3(bytes);
  return false;
}
/** @param {string} hostname @returns {Promise<Array<{ address: string, family: number }>>} */
function defaultDnsLookupAll(hostname) {
  return new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error) reject(error);
      else resolve(addresses);
    });
  });
}
/** @param {unknown} text @param {string[]} [secrets] */
export function scrubVoiceText(text, secrets = []) {
  let out = redactHeadersAndSecrets(String(text || ''));
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      out = out.split(secret).join('<redacted>');
    }
  }
  out = out.replace(/\b(x-goog-api-key)\s*[:=]\s*[^\r\n;,]+/gi, '$1: <redacted>');
  return out;
}
/** @param {number} maxConcurrent @param {number} maxQueue */
function createVoiceSemaphore(maxConcurrent, maxQueue) {
  let active = 0;
  /** @type {Array<{ resolve: (v?: any) => void, reject: (e: any) => void, signal?: AbortSignal | null, onAbort: (() => void) | null }>} */
  const queue = [];
  /** @param {AbortSignal | null | undefined} [signal] */
  function acquire(signal) {
    if (signal?.aborted) return Promise.reject(new VoiceSummarizeError(499, 'VOICE_ABORTED', '请求已取消'));
    if (active < maxConcurrent) { active += 1; return Promise.resolve(); }
    if (queue.length >= maxQueue) {
      return Promise.reject(new VoiceSummarizeError(429, 'VOICE_CONCURRENCY_EXCEEDED', '语音提炼并发已达上限，请稍后重试'));
    }
    return new Promise((resolve, reject) => {
      /** @type {{ resolve: (v?: any) => void, reject: (e: any) => void, signal?: AbortSignal | null, onAbort: (() => void) | null }} */
      const entry = { resolve, reject, signal, onAbort: null };
      if (signal) {
        entry.onAbort = () => {
          const idx = queue.indexOf(entry);
          if (idx >= 0) queue.splice(idx, 1);
          reject(new VoiceSummarizeError(499, 'VOICE_ABORTED', '请求已取消'));
        };
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      queue.push(entry);
    });
  }
  function release() {
    if (queue.length > 0) {
      const next = /** @type {{ resolve: (v?: any) => void, reject: (e: any) => void, signal?: AbortSignal | null, onAbort: (() => void) | null }} */ (queue.shift());
      if (next.onAbort) next.signal?.removeEventListener('abort', next.onAbort);
      next.resolve();
      return;
    }
    active = Math.max(0, active - 1);
  }
  return { acquire, release };
}

/** 校验出站语音 API URL 并执行 SSRF 防护与 DNS Pinning。 @param {unknown} rawUrl @param {{ isCustom?: boolean, selfPort?: number | null, lookupAll?: any }} [opts] */
export async function validateAndPinVoiceEndpoint(rawUrl, {
  isCustom = false,
  selfPort = null,
  lookupAll = undefined,
} = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || rawUrl.length > MAX_URL_LENGTH || UNSAFE_URL_CHARS.test(rawUrl)) {
    throw new VoiceSummarizeError(400, 'VOICE_URL_INVALID', '语音 API 地址无效');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new VoiceSummarizeError(400, 'VOICE_URL_INVALID', '语音 API 地址格式无效');
  }
  const rawAuthority = /^https?:\/\/([^/?#]+)/i.exec(rawUrl.trim())?.[1] ?? '';
  if (parsed.username || parsed.password || rawAuthority.includes('@')) {
    throw new VoiceSummarizeError(400, 'VOICE_URL_INVALID', '语音 API 地址禁止携带账号密码');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new VoiceSummarizeError(400, 'VOICE_URL_INVALID', '语音 API 地址协议不受支持');
  }

  const hostname = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
    ? parsed.hostname.slice(1, -1).toLowerCase()
    : parsed.hostname.toLowerCase();
  const strippedAuthorityHost = rawAuthority.startsWith('[')
    ? rawAuthority.slice(1, rawAuthority.indexOf(']') > 0 ? rawAuthority.indexOf(']') : rawAuthority.length).toLowerCase()
    : rawAuthority.replace(/:\d*$/, '').toLowerCase();
  const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new VoiceSummarizeError(400, 'VOICE_URL_INVALID', '语音 API 端口无效');
  }
  const hitsSelfPort = typeof selfPort === 'number' && Number.isInteger(selfPort) && selfPort > 0 && port === selfPort;

  if (LOCAL_INFERENCE_HOSTS.has(hostname) && strippedAuthorityHost === hostname) {
    if (hitsSelfPort) {
      throw new VoiceSummarizeError(403, 'VOICE_SELF_PORT_FORBIDDEN', '禁止将语音 API 指向 MiYoo 自身监听端口');
    }
    return {
      url: parsed,
      hostname,
      port,
      pinnedAddresses: [{ address: '127.0.0.1', family: 4 }],
      isLocalInference: true,
    };
  }

  const ipKind = isIP(hostname);
  const isCustomPrivateIpv4 = isCustom && ipKind === 4 && strippedAuthorityHost === hostname && isRfc1918PrivateIpv4(hostname);
  if (isCustom && parsed.protocol !== 'https:' && !isCustomPrivateIpv4) {
    throw new VoiceSummarizeError(400, 'VOICE_HTTPS_REQUIRED', '自定义外部语音 API 必须使用 HTTPS');
  }
  if (ipKind) {
    if (isCustom) {
      if (isCustomPrivateIpv4) {
        if (hitsSelfPort) throw new VoiceSummarizeError(403, 'VOICE_SELF_PORT_FORBIDDEN', '禁止将语音 API 指向 MiYoo 自身监听端口');
        return { url: parsed, hostname, port, pinnedAddresses: [{ address: hostname, family: 4 }], isLocalInference: false, isPrivateLan: true };
      }
      if (isBlockedIp(hostname)) {
        throw new VoiceSummarizeError(403, 'VOICE_SSRF_BLOCKED', '禁止访问内网或受限语音 API 地址');
      }
      return { url: parsed, hostname, port, pinnedAddresses: [{ address: hostname, family: ipKind }], isLocalInference: false };
    }
    const loopback = isLoopbackIp(hostname);
    if (loopback && hitsSelfPort) {
      throw new VoiceSummarizeError(403, 'VOICE_SELF_PORT_FORBIDDEN', '禁止将语音 API 指向 MiYoo 自身监听端口');
    }
    return { url: parsed, hostname, port, pinnedAddresses: [{ address: hostname, family: ipKind }], isLocalInference: loopback };
  }

  if (isCustom) {
    let pinnedAddresses;
    try {
      pinnedAddresses = await resolvePinnedAddresses({ hostname, ipKind: 0 }, lookupAll);
    } catch (error) {
      const status = /** @type {any} */ (error)?.status === 403 ? 403 : 502;
      const code = status === 403 ? 'VOICE_SSRF_BLOCKED' : 'VOICE_DNS_FAILED';
      throw new VoiceSummarizeError(status, code, status === 403 ? '禁止访问内网或受限语音 API 地址' : '语音 API 域名解析失败');
    }

    return {
      url: parsed,
      hostname,
      port,
      pinnedAddresses,
      isLocalInference: false,
    };
  }

  // 服务端显式配置的内网或外网域名：执行 DNS Pinning，不拦截私网 IP，但显式拦截解析到回环 + selfPort
  const resolver = typeof lookupAll === 'function' ? lookupAll : defaultDnsLookupAll;
  let resolved;
  try {
    resolved = await resolver(hostname);
  } catch {
    throw new VoiceSummarizeError(502, 'VOICE_DNS_FAILED', '语音 API 域名解析失败');
  }
  const pinnedAddresses = Array.isArray(resolved)
    ? resolved.filter(entry => entry && typeof entry.address === 'string' && isIP(entry.address))
      .map(entry => ({ address: entry.address, family: entry.family || isIP(entry.address) }))
    : [];
  if (!pinnedAddresses.length) {
    throw new VoiceSummarizeError(502, 'VOICE_DNS_FAILED', '语音 API 域名解析失败');
  }
  if (hitsSelfPort && pinnedAddresses.some(entry => isLoopbackIp(entry.address))) {
    throw new VoiceSummarizeError(403, 'VOICE_SELF_PORT_FORBIDDEN', '禁止将语音 API 指向 MiYoo 自身监听端口');
  }

  return {
    url: parsed,
    hostname,
    port,
    pinnedAddresses,
    isLocalInference: false,
  };
}

/** @param {string} transcript */
function buildTextUserPrompt(transcript) {
  return [
    '以下是用户口述的 UI/UX 评审语音逐字稿。请按系统指令的「短话直出 / 长聊取拍板 / 零脑补零套话 / 无效拦截」规则提炼核心修改要点，并将规范整理后的逐字稿输出到 transcript 字段，仅输出严格 JSON：',
    transcript,
  ].join('\n\n');
}
/** @param {Record<string, any>} params */
export function buildUpstreamPayload({
  apiBaseUrl, apiKey, model, systemPrompt, mode = 'audio',
  audioBytes = null, audioMime = '', transcript = '', protocol: preferredProtocol = null,
}) {
  const openAiMode = preferredProtocol ? preferredProtocol === 'openai' : isOpenAiCompatibleEndpoint(apiBaseUrl, model);
  const base = apiBaseUrl.replace(/\/+$/, '');
  const effectiveSystemPrompt = mode === 'text' && systemPrompt === DEFAULT_VOICE_SYSTEM_PROMPT
    ? DEFAULT_VOICE_TEXT_SYSTEM_PROMPT
    : systemPrompt;

  if (openAiMode) {
    const targetUrl = buildOpenAiChatTargetUrl(base);
    const headers = { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) };
    let userContent;
    if (mode === 'text') {
      userContent = buildTextUserPrompt(transcript);
    } else {
      const format = audioMime === 'audio/wav' ? 'wav' : audioMime === 'audio/mpeg' ? 'mp3' : null;
      if (!format) throw new VoiceSummarizeError(400, 'VOICE_AUDIO_FORMAT_UNSUPPORTED', 'OpenAI 兼容接口仅支持 WAV/MP3 音频');
      userContent = [
        { type: 'text', text: '请按系统指令处理这段评审语音并仅输出 JSON。' },
        { type: 'input_audio', input_audio: { data: audioBytes.toString('base64'), format } },
      ];
    }
    const body = JSON.stringify({
      model, max_tokens: DEFAULT_VOICE_MAX_OUTPUT_TOKENS, temperature: 0.2,
      messages: [{ role: 'system', content: effectiveSystemPrompt }, { role: 'user', content: userContent }],
    });
    return { protocol: 'openai', targetUrl, headers, body };
  }

  const targetUrl = buildGeminiTargetUrl(base, model);
  const headers = { 'Content-Type': 'application/json', ...(apiKey ? { 'x-goog-api-key': apiKey } : {}) };
  const parts = mode === 'text'
    ? [{ text: buildTextUserPrompt(transcript) }]
    : [{ inlineData: { mimeType: audioMime, data: audioBytes.toString('base64') } }, { text: '请按系统指令处理这段评审语音并仅输出 JSON。' }];
  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: effectiveSystemPrompt }] },
    contents: [{ role: 'user', parts }],
    generationConfig: { maxOutputTokens: DEFAULT_VOICE_MAX_OUTPUT_TOKENS, responseMimeType: 'application/json', temperature: 0.2 },
  });
  return { protocol: 'gemini', targetUrl, headers, body };
}

/** @param {Record<string, any>} params @returns {Promise<{ status: number, text: string }>} */
export function defaultPinnedRequest({ url, hostname, port, pinnedAddresses, headers, body, signal }) {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? https : http;
    const pinned = pinnedAddresses[0];
    const req = transport.request({
      protocol: url.protocol,
      hostname,
      port,
      path: `${url.pathname}${url.search}`,
      method: 'POST',
      headers: {
        ...headers,
        Host: url.host,
        'Content-Length': Buffer.isBuffer(body) ? body.length : Buffer.byteLength(body, 'utf8'),
      },
      ...(isHttps && !isIP(hostname) ? { servername: hostname } : {}),
      lookup: (_host, opts, cb) => {
        const callback = typeof opts === 'function' ? opts : cb;
        if (typeof opts === 'object' && opts?.all) {
          callback(null, pinnedAddresses);
        } else {
          callback(null, pinned.address, pinned.family);
        }
      },
    }, res => {
      if (REDIRECT_STATUSES.has(res.statusCode ?? 0)) {
        res.resume();
        reject(new VoiceSummarizeError(502, 'VOICE_UPSTREAM_REDIRECT_FORBIDDEN', '禁止语音 API 上游 3xx 重定向'));
        return;
      }
      /** @type {Buffer[]} */
      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        total += chunk.length;
        if (total > MAX_UPSTREAM_RESPONSE_BYTES) {
          req.destroy();
          reject(new VoiceSummarizeError(502, 'VOICE_UPSTREAM_TOO_LARGE', '语音 API 返回体过大'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 502,
          text: Buffer.concat(chunks, total).toString('utf8'),
        });
      });
      res.on('error', err => reject(err));
    });

    const onAbort = () => {
      req.destroy(new VoiceSummarizeError(499, 'VOICE_ABORTED', '语音提炼请求已取消'));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    req.on('close', () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    });
    req.on('error', err => {
      if (err instanceof VoiceSummarizeError) reject(err);
      else reject(new VoiceSummarizeError(502, 'VOICE_UPSTREAM_ERROR', '语音 API 上游连接失败'));
    });
    req.end(body);
  });
}

/** 解析多模态模型返回的结构化 JSON。 @param {string} rawText @param {string} [protocol] @param {{ mode?: string, fallbackTranscript?: string }} [opts] */
export function parseVoiceSummarizeResponse(rawText, protocol = 'gemini', { mode = 'audio', fallbackTranscript = '' } = {}) {
  let outer;
  try {
    outer = JSON.parse(rawText);
  } catch {
    throw new VoiceSummarizeError(502, 'VOICE_PARSE_ERROR', '语音 API 返回非合法 JSON');
  }

  let contentText = '';
  if (protocol === 'openai') {
    const content = outer?.choices?.[0]?.message?.content;
    if (typeof content === 'string') contentText = content;
    else if (Array.isArray(content)) {
      contentText = content.map(part => (typeof part?.text === 'string' ? part.text : '')).join('');
    }
  } else {
    const parts = outer?.candidates?.[0]?.content?.parts;
    if (Array.isArray(parts)) {
      contentText = parts.map(part => (typeof part?.text === 'string' ? part.text : '')).join('');
    }
  }

  const trimmed = String(contentText || '').trim();
  if (!trimmed) {
    return { status: 'empty', summary: '', transcript: '' };
  }

  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let parsed;
  try {
    parsed = JSON.parse(unfenced);
  } catch {
    const start = unfenced.indexOf('{');
    const end = unfenced.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        parsed = JSON.parse(unfenced.slice(start, end + 1));
      } catch {
        throw new VoiceSummarizeError(502, 'VOICE_PARSE_ERROR', '语音提炼结果格式无效');
      }
    } else {
      throw new VoiceSummarizeError(502, 'VOICE_PARSE_ERROR', '语音提炼结果格式无效');
    }
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new VoiceSummarizeError(502, 'VOICE_PARSE_ERROR', '语音提炼结果结构无效');
  }

  const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
  const transcript = typeof parsed.transcript === 'string'
    ? parsed.transcript.trim().slice(0, MAX_TRANSCRIPT_LENGTH)
    : '';
  if (mode === 'audio' && parsed.status === 'no_audio') {
    return { status: 'empty', summary: '', transcript: '', audioUnsupported: true };
  }
  const status = parsed.status === 'empty' || parsed.status === 'no_audio' || !summary ? 'empty' : 'ok';

  if (status === 'empty') {
    const audioUnsupported = mode === 'audio' && detectAudioUnsupportedHint(summary || contentText);
    return audioUnsupported
      ? { status: 'empty', summary: '', transcript: '', audioUnsupported: true }
      : { status: 'empty', summary: '', transcript: '' };
  }

  return {
    status: 'ok',
    summary: summary.slice(0, 2000),
    transcript: transcript || (mode === 'text' ? String(fallbackTranscript || '').trim().slice(0, MAX_TRANSCRIPT_LENGTH) : ''),
  };
}

/** @param {any} request @param {number} maxBytes @param {string} tooLargeMessage */
async function readRequestBody(request, maxBytes, tooLargeMessage) {
  const contentLength = Number(request.headers['content-length']);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new VoiceSummarizeError(413, 'VOICE_BODY_TOO_LARGE', tooLargeMessage);
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > maxBytes) {
      throw new VoiceSummarizeError(413, 'VOICE_BODY_TOO_LARGE', tooLargeMessage);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}
/** @param {any} request */
async function readTextTranscriptPayload(request) {
  const bytes = await readRequestBody(request, MAX_TEXT_REQUEST_BYTES, '逐字稿请求体不能超过 64 KiB');
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new VoiceSummarizeError(400, 'VOICE_TRANSCRIPT_INVALID', '请求体不是有效的 UTF-8 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.transcript !== 'string') {
    throw new VoiceSummarizeError(400, 'VOICE_TRANSCRIPT_INVALID', '逐字稿字段无效');
  }
  const transcript = parsed.transcript.trim();
  if (!transcript || transcript.length > MAX_TRANSCRIPT_LENGTH) {
    throw new VoiceSummarizeError(400, 'VOICE_TRANSCRIPT_INVALID', `逐字稿长度须在 1 到 ${MAX_TRANSCRIPT_LENGTH} 字之间`);
  }
  return transcript;
}
/** @param {any} request @param {string} origin @param {any} verifyPageToken */
function assertVoiceInboundAuth(request, origin, verifyPageToken) {
  if (request.method !== 'POST') {
    throw new VoiceSummarizeError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST 请求');
  }
  const expectedHost = new URL(origin).host;
  if (request.headers.host !== expectedHost) {
    throw new VoiceSummarizeError(421, 'HOST_MISMATCH', 'Host 不匹配');
  }
  if (request.headers.origin !== origin) {
    throw new VoiceSummarizeError(403, 'ORIGIN_MISMATCH', 'Origin 不匹配');
  }
  const fetchSite = request.headers['sec-fetch-site'];
  if (fetchSite !== undefined && fetchSite !== 'same-origin') {
    throw new VoiceSummarizeError(403, 'CROSS_SITE_FORBIDDEN', '禁止跨站调用语音提炼接口');
  }
  const referer = request.headers.referer;
  if (referer !== undefined) {
    let refOrigin = '';
    try { refOrigin = new URL(referer).origin; } catch { refOrigin = ''; }
    if (refOrigin !== origin) {
      throw new VoiceSummarizeError(403, 'REFERER_MISMATCH', 'Referer 不匹配');
    }
  }
  for (const headerName of FORBIDDEN_AGENT_HEADERS) {
    if (request.headers[headerName] !== undefined) {
      throw new VoiceSummarizeError(403, 'AGENT_PROXY_FORBIDDEN', '禁止 Agent 或控制令牌代理调用语音提炼接口');
    }
  }
  const pageToken = request.headers['x-miyoo-page-token'];
  if (typeof pageToken !== 'string' || !pageToken || typeof verifyPageToken !== 'function' || !verifyPageToken(pageToken)) {
    throw new VoiceSummarizeError(403, 'PAGE_TOKEN_INVALID', '可信画布页面令牌缺失或无效');
  }
}

/** @param {Record<string, any>} [opts] */
export function createVoiceSummarizer({
  env = process.env,
  miyooHomeDir,
  timeoutMs = DEFAULT_VOICE_TIMEOUT_MS,
  maxAudioBytes = DEFAULT_MAX_AUDIO_BYTES,
  maxConcurrent = DEFAULT_VOICE_MAX_CONCURRENT,
  maxQueue = DEFAULT_VOICE_MAX_QUEUE,
  lookupAll = undefined,
  requestImpl = defaultPinnedRequest,
  sttRequestImpl = undefined,
  detectLocalCli = undefined,
  execFileImpl = undefined,
  logger = console,
} = {}) {
  const semaphore = createVoiceSemaphore(maxConcurrent, maxQueue);
  /** @param {any} request @param {any} response @param {{ origin: string, verifyPageToken?: any, isPublicReview?: boolean, selfPort?: number | null }} opts */
  async function handle(request, response, {
    origin,
    verifyPageToken,
    isPublicReview = false,
    selfPort = null,
  }) {
    /** @type {string[]} */
    const secretsToRedact = [];
    /** @param {number} status @param {any} body @param {Record<string, any>} [extraHeaders] */
    const sendJson = (status, body, extraHeaders = {}) => {
      if (response.writableEnded || response.destroyed) return;
      response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...extraHeaders,
      });
      response.end(JSON.stringify(body));
    };

    try {
      assertVoiceInboundAuth(request, origin, verifyPageToken);

      const customBaseUrl = typeof request.headers['x-miyoo-voice-api-base-url'] === 'string'
        ? request.headers['x-miyoo-voice-api-base-url'].trim()
        : '';
      const customApiKey = typeof request.headers['x-miyoo-voice-api-key'] === 'string'
        ? request.headers['x-miyoo-voice-api-key'].trim()
        : '';
      const customModel = typeof request.headers['x-miyoo-voice-model'] === 'string'
        ? request.headers['x-miyoo-voice-model'].trim()
        : '';
      const hasCustomConfig = Boolean(customBaseUrl || customApiKey || customModel);

      const serverMode = isPublicReview ? 'public-review' : 'local';
      const serverConfig = resolveServerVoiceConfig({ env, miyooHomeDir, serverMode });
      const sttConfig = resolveServerSttConfig({ env, miyooHomeDir, serverMode, detectLocalCli });

      for (const secret of [
        customApiKey,
        serverConfig.apiKey,
        sttConfig.apiKey,
        trimVoiceString(env?.MIYOO_VOICE_API_KEY),
        trimVoiceString(env?.MIYOO_STT_API_KEY),
        trimVoiceString(env?.GEMINI_API_KEY),
        trimVoiceString(env?.GOOGLE_API_KEY),
        trimVoiceString(env?.OPENAI_API_KEY),
      ]) {
        if (secret) secretsToRedact.push(secret);
      }

      if (isPublicReview && hasCustomConfig) {
        throw new VoiceSummarizeError(403, 'PUBLIC_CUSTOM_API_FORBIDDEN', '公网评审模式禁止自定义语音 API 配置');
      }

      const isCustomEndpoint = !isPublicReview && Boolean(customBaseUrl);
      const apiBaseUrl = isCustomEndpoint ? customBaseUrl : serverConfig.apiBaseUrl;
      // 自定义 apiBaseUrl 时严禁回退服务端密钥，防密钥外泄到第三方或自定义端点
      const apiKey = isCustomEndpoint
        ? customApiKey
        : ((!isPublicReview && customApiKey) ? customApiKey : serverConfig.apiKey);
      const model = (!isPublicReview && customModel)
        ? customModel
        : (isCustomEndpoint ? DEFAULT_VOICE_MODEL : serverConfig.model);
      const allowNoKey = !isCustomEndpoint && !customApiKey && serverConfig.allowNoKey && !isOfficialVoiceHost(apiBaseUrl);
      const preferredProtocol = (!isCustomEndpoint && serverConfig.configured) ? serverConfig.protocol : null;
      const systemPrompt = trimVoiceString(env?.MIYOO_VOICE_SYSTEM_PROMPT) || DEFAULT_VOICE_SYSTEM_PROMPT;

      const baseContentType = normalizeMediaMime(request.headers['content-type']);
      const isTextMode = baseContentType === 'application/json';
      let mode = 'audio';
      let audioMime = '';
      let audioBytes = null;
      let inputTranscript = '';
      if (isTextMode) {
        mode = 'text';
        inputTranscript = await readTextTranscriptPayload(request);
      } else {
        audioMime = normalizeVoiceAudioMime(request.headers['content-type']);
        if (!audioMime) {
          throw new VoiceSummarizeError(415, 'VOICE_UNSUPPORTED_MEDIA_TYPE', '仅支持 audio/webm、audio/mp4、audio/wav、audio/mpeg 与 application/json');
        }
        audioBytes = await readRequestBody(request, maxAudioBytes, '音频文件不能超过 10 MiB');
        if (!validVoiceAudioBuffer(audioBytes, audioMime)) {
          throw new VoiceSummarizeError(400, 'VOICE_AUDIO_INVALID', '音频数据格式无效');
        }
      }

      const preferStt = mode === 'audio' && sttConfig.configured && isVoicePreferStt(env);
      const probePayload = buildUpstreamPayload({
        apiBaseUrl, apiKey, model, systemPrompt, mode: 'text', transcript: inputTranscript || 'probe', protocol: preferredProtocol,
      });
      const pinned = await validateAndPinVoiceEndpoint(probePayload.targetUrl, {
        isCustom: isCustomEndpoint,
        selfPort,
        lookupAll,
      });
      if (!apiKey && !pinned.isLocalInference && !pinned.isPrivateLan && !allowNoKey) {
        throw new VoiceSummarizeError(503, 'VOICE_NOT_CONFIGURED', '未配置语音提炼服务凭据');
      }

      if (request.aborted || response.destroyed) {
        throw new VoiceSummarizeError(499, 'VOICE_ABORTED', '客户端已断开连接');
      }
      const abortController = new AbortController();
      const timeoutHandle = setTimeout(() => {
        abortController.abort(new VoiceSummarizeError(504, 'VOICE_TIMEOUT', '语音提炼上游超时'));
      }, timeoutMs);
      const onClientClose = () => {
        if (!response.writableEnded) {
          abortController.abort(new VoiceSummarizeError(499, 'VOICE_ABORTED', '客户端已断开连接'));
        }
      };
      request.once('aborted', onClientClose);
      response.once('close', onClientClose);

      /** @param {string} targetMode @param {string} [transcriptText] */
      const invokeUpstream = async (targetMode, transcriptText = '') => {
        const { protocol, headers, body } = buildUpstreamPayload({
          apiBaseUrl, apiKey, model, systemPrompt, mode: targetMode,
          audioBytes, audioMime, transcript: transcriptText, protocol: preferredProtocol,
        });
        const upstream = await requestImpl({ ...pinned, headers, body, signal: abortController.signal });
        if (upstream.status < 200 || upstream.status >= 300) {
          const safeDetail = scrubVoiceText(upstream.text.slice(0, 300), secretsToRedact);
          logger?.error?.(`[miyoo-voice] 上游返回异常 status=${upstream.status} detail=${safeDetail}`);
          if (targetMode === 'audio' && upstream.status >= 400 && upstream.status < 500
            && (UPSTREAM_AUDIO_REJECT_RE.test(upstream.text) || detectAudioUnsupportedHint(upstream.text))) {
            throw new VoiceSummarizeError(422, 'VOICE_AUDIO_UNSUPPORTED', '当前语音接口不支持直接传音频，请更换支持音频的模型接口或在 Safari 中使用');
          }
          throw new VoiceSummarizeError(502, 'VOICE_UPSTREAM_FAILED', `语音提炼服务返回异常（HTTP ${upstream.status}）`);
        }
        return parseVoiceSummarizeResponse(upstream.text, protocol, { mode: targetMode, fallbackTranscript: transcriptText });
      };

      const runSttThenSummarize = async () => {
        const sttResult = await transcribeVoiceAudio({
          sttConfig, audioBytes, audioMime, selfPort, lookupAll,
          validateAndPin: validateAndPinVoiceEndpoint, requestImpl: sttRequestImpl || requestImpl,
          execFileImpl, timeoutMs, signal: abortController.signal,
          secretsToRedact, scrubText: scrubVoiceText, logger,
        });
        const sttText = trimVoiceString(sttResult?.text);
        if (!sttText) return { status: 'empty', summary: '', transcript: '' };
        return await invokeUpstream('text', sttText);
      };

      let acquired = false;
      try {
        await semaphore.acquire(abortController.signal);
        acquired = true;

        let result;
        if (mode === 'text') {
          result = await invokeUpstream('text', inputTranscript);
        } else if (preferStt) {
          result = await runSttThenSummarize();
        } else {
          let fallbackToStt = false;
          try {
            result = await invokeUpstream('audio');
            if (result.audioUnsupported && sttConfig.configured) fallbackToStt = true;
          } catch (err) {
            if (sttConfig.configured && err instanceof VoiceSummarizeError
              && (err.code === 'VOICE_AUDIO_UNSUPPORTED' || err.code === 'VOICE_AUDIO_FORMAT_UNSUPPORTED')) {
              fallbackToStt = true;
            } else {
              throw err;
            }
          }
          if (fallbackToStt) result = await runSttThenSummarize();
        }
        sendJson(200, result);
      } finally {
        clearTimeout(timeoutHandle);
        request.off('aborted', onClientClose);
        response.off('close', onClientClose);
        if (acquired) semaphore.release();
      }
    } catch (error) {
      if (error instanceof VoiceSummarizeError) {
        const extra = error.status === 405 ? { Allow: 'POST' } : error.status === 413 ? { Connection: 'close' } : {};
        sendJson(error.status, {
          code: error.code,
          message: scrubVoiceText(error.message, secretsToRedact),
        }, extra);
        return;
      }
      const safeMsg = scrubVoiceText(/** @type {any} */ (error)?.message || '未知错误', secretsToRedact);
      logger?.error?.(`[miyoo-voice] 处理失败: ${safeMsg}`);
      sendJson(500, { code: 'VOICE_INTERNAL_ERROR', message: '语音提炼服务异常' });
    }
  }

  return { handle };
}
