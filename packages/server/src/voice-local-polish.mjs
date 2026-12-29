// @ts-check
import { execFile, spawn as nodeSpawn } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { MAX_TRANSCRIPT_LENGTH } from './edits-annotations.mjs';
import { miyooHome } from './project-location.mjs';
import { BrowserSttError, validateBrowserSttUrl } from './voice-browser-stt.mjs';
import { DEFAULT_VOICE_TEXT_SYSTEM_PROMPT, trimVoiceString } from './voice-config.mjs';
import {
  attachLlamaStartupStderr,
  defaultPinnedHttpsStream,
  extractCustomVoiceApiConfig,
  openValidatedDownloadStream,
  requestRemoteCustomPolish,
  streamAndVerifyAsset,
} from './voice-polish-remote.mjs';
import { defaultPinnedRequest, parseVoiceSummarizeResponse } from './voice-summarize.mjs';

export const LOCAL_POLISH_MANIFEST_VERSION = 'v1-qwen3-1.7b-q4km-llama-b13712';
export const LOCAL_POLISH_MODEL_ID = 'qwen3-1.7b-q4_k_m';
export const DEFAULT_POLISH_IDLE_MS = 8 * 60 * 1000;
export const DEFAULT_POLISH_TIMEOUT_MS = 12_000;
export const MAX_POLISH_REQUEST_BYTES = 64 * 1024;
const MAX_HOTWORDS = 64;
const MAX_HOTWORD_LEN = 24;
const MAX_LOCKED_SEGMENTS = 32;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const FORBIDDEN_AGENT_HEADERS = ['x-miyoo-agent', 'x-miyoo-agent-token', 'x-miyoo-control-token'];

/**
 * 实测核验的开源上游清单（Apache-2.0 / MIT）：
 * - 模型：unsloth/Qwen3-1.7B-GGUF @ d7f544eead698dbd1f15126ef60b45a1e1933222（Apache-2.0）
 * - 运行时：ggml-org/llama.cpp b13712 macOS arm64 Metal（MIT）
 */
const QWEN3_COMMIT = 'd7f544eead698dbd1f15126ef60b45a1e1933222';
export const LOCAL_POLISH_MANIFEST = Object.freeze([
  Object.freeze({
    key: 'runtime/llama-b13712-bin-macos-arm64.tar.gz',
    kind: 'runtime-archive',
    license: 'MIT',
    size: 17924305,
    sha256: 'cafd1a6f5144847ca7189efe24558b932ac1e88e84f6e38be1b4b53d7500e5d8',
    urls: Object.freeze(['https://github.com/ggml-org/llama.cpp/releases/download/b13712/llama-b13712-bin-macos-arm64.tar.gz']),
  }),
  Object.freeze({
    key: 'model/Qwen3-1.7B-Q4_K_M.gguf',
    kind: 'model',
    license: 'Apache-2.0',
    size: 1107409472,
    sha256: 'b139949c5bd74937ad8ed8c8cf3d9ffb1e99c866c823204dc42c0d91fa181897',
    urls: Object.freeze([
      `https://hf-mirror.com/unsloth/Qwen3-1.7B-GGUF/resolve/${QWEN3_COMMIT}/Qwen3-1.7B-Q4_K_M.gguf`,
      `https://huggingface.co/unsloth/Qwen3-1.7B-GGUF/resolve/${QWEN3_COMMIT}/Qwen3-1.7B-Q4_K_M.gguf`,
    ]),
  }),
]);

const ALLOWED_EXACT_HOSTS = new Set([
  'hf-mirror.com', 'huggingface.co', 'github.com',
  'objects.githubusercontent.com', 'release-assets.githubusercontent.com',
]);
const ALLOWED_SUFFIXES = ['.hf.co', '.huggingface.co', '.hf-mirror.com'];

export const PAUSE_POLISH_SYSTEM_PROMPT = [
  '你是语音输入停顿顺句器。严格只做以下 3 件事：',
  '1. 删除明显口水词和口吃重复（如嗯、呃、啊、那个、就是说、然后呢、这个这个）。',
  '2. 结合提供的热词表修正明显同音错字（如欧卡→Orca，绘画→会话）。',
  '3. 补全或清理标点符号。',
  '硬约束：',
  '- 严禁扩写、解释、润色成新句子或编造任何未说过的信息，字数只能持平或更短。',
  '- 遇到 [[__LOCK_n__]] 占位符必须原样保留在原位，严禁修改、删除或调换顺序。',
  '- 只输出最终文本本身，不要输出引号、前缀说明或任何思考过程。',
].join('\n');

export const DEFAULT_HOMOPHONE_RULES = Object.freeze([
  ['欧卡', 'Orca'], ['奥卡', 'Orca'], ['米优', 'MiYoo'], ['米友', 'MiYoo'], ['米悠', 'MiYoo'],
  ['哈弗', 'Hover'], ['派丁', 'Padding'], ['帕丁', 'Padding'], ['玛金', 'Margin'], ['马金', 'Margin'],
  ['泰布', 'Tab'], ['弗莱克斯', 'Flex'], ['波特', 'Bot'],
  ['画版', '画板'], ['角囊', '胶囊'], ['流白', '留白'], ['原角', '圆角'], ['对棋', '对齐'], ['绘画', '会话'],
].map(([from, to]) => Object.freeze({ from, to })));

const SENSITIVE_HOTWORD_RE = /(?:https?:\/\/|file:\/\/|\/(?:Users|home|var|tmp|private|etc|opt|root|Volumes)\b|\\|\bsk-[A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9]{10,}|api[_-]?key|token=|secret=|password=|\r|\n)/i;
const FILLER_REPEAT_RE = /(?:这个这个|那个那个|就是就是|然后然后|我想我想|就是说就是说)/g;
const CHAR_STUTTER_RE = /([\u4e00-\u9fff])\1{2,}/g;
const FUNC_DOUBLE_RE = /(我|你|他|她|它|把|被|让|给|在|是|的|就|也|都|这|那)\1+/g;
const FILLER_START_RE = /^(?:[，、,\s]*(?:嗯+|呃+|额+|啊+|哦+|噢+|那个|就是说|怎么说呢|然后呢))+/;
const FILLER_WORD_RE = /(?:^|(?<=[，。！？、,.;:!?\s]))(?:嗯+|呃+|额+|啊+|哦+|噢+|哎呀|就是说|怎么说呢|那个|然后呢)(?=[，。！？、,.;:!?\s]|$)/g;
const INLINE_FILLER_RE = /(?:嗯+|呃+)(?=[，。、,\s]?)/g;
const THINK_BLOCK_RE = /<think>[\s\S]*?<\/think>/gi;
const LOCK_PLACEHOLDER_RE = /\[\[__LOCK_(\d+)__\]\]/g;
const SUBMIT_LONG_MARKER_RE = /(?:首先|其次|再次|最后|另外|还有|以及|第一|第二|第三|第四|1[.、．]|2[.、．]|3[.、．]|再就是|同时|顺便)/g;
const SUBMIT_SPLIT_RE = /(?:[。！？!?；;]+|\n+|(?=(?:首先|其次|最后|另外|还有|第一|第二|第三|第四|再就是|顺便)))/;

export class VoicePolishError extends Error {
  /** @param {number} status @param {string} code @param {string} message */
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
/** @param {unknown} rawHostname */
export function isAllowedPolishHost(rawHostname) {
  if (typeof rawHostname !== 'string') return false;
  const host = rawHostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!host || host.includes('..') || !/^[a-z0-9.-]+$/.test(host)) return false;
  return ALLOWED_EXACT_HOSTS.has(host) || ALLOWED_SUFFIXES.some(s => host.length > s.length && host.endsWith(s));
}
/** @param {unknown} rawUrl @param {{ isAllowedHost?: (host: string) => boolean }} [opts] */
export function validatePolishDownloadUrl(rawUrl, { isAllowedHost = isAllowedPolishHost } = {}) {
  try {
    return validateBrowserSttUrl(rawUrl, { isAllowedHost });
  } catch (error) {
    if (error instanceof BrowserSttError) {
      throw new VoicePolishError(error.status, error.code.replace(/^STT_/, 'POLISH_'), error.message);
    }
    throw error;
  }
}
/** @param {unknown} miyooHomeDir */
function resolvePolishRootDir(miyooHomeDir) {
  const base = typeof miyooHomeDir === 'string' && miyooHomeDir.trim() ? path.resolve(miyooHomeDir.trim()) : miyooHome();
  return path.join(base, 'voice-runtime', 'polish');
}
/** @param {string} rootDir @param {string[]} [relSegments] @param {{ create?: boolean }} [opts] */
function walkSafePath(rootDir, relSegments = [], { create = false } = {}) {
  if (create) mkdirSync(path.dirname(rootDir), { recursive: true });
  const rootStat = lstatSync(rootDir, { throwIfNoEntry: false });
  if (rootStat) {
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new VoicePolishError(500, 'POLISH_CACHE_UNSAFE', '本地顺句模型目录不安全');
    }
  } else if (create) {
    mkdirSync(rootDir, { recursive: true });
  }
  let current = rootDir;
  for (const seg of relSegments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
      throw new VoicePolishError(400, 'POLISH_INVALID_PATH', '非法模型路径段');
    }
    current = path.join(current, seg);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat) {
      if (stat.isSymbolicLink() || (create && !stat.isDirectory())) {
        throw new VoicePolishError(500, 'POLISH_SYMLINK_FORBIDDEN', '本地顺句模型路径禁止符号链接');
      }
    } else if (create) {
      mkdirSync(current);
    }
  }
  return current;
}

/** @param {unknown} rawHotwords @returns {string[]} */
export function sanitizePolishHotwords(rawHotwords) {
  if (!Array.isArray(rawHotwords)) return [];
  const seen = new Set();
  /** @type {string[]} */
  const out = [];
  for (const item of rawHotwords) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().replace(/\s+/g, ' ');
    if (!cleaned || cleaned.length < 2 || cleaned.length > MAX_HOTWORD_LEN || SENSITIVE_HOTWORD_RE.test(cleaned)) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= MAX_HOTWORDS) break;
  }
  return out;
}
/** @param {unknown} rawLocked @returns {string[]} */
function normalizeLockedSegments(rawLocked) {
  if (!Array.isArray(rawLocked)) return [];
  const seen = new Set();
  /** @type {string[]} */
  const out = [];
  for (const seg of rawLocked) {
    if (typeof seg !== 'string' || !seg.length || seg.length > 500 || seen.has(seg)) continue;
    seen.add(seg);
    out.push(seg);
    if (out.length >= MAX_LOCKED_SEGMENTS) break;
  }
  // 最长优先匹配，避免短片段抢先切碎长锁定文本
  return out.sort((a, b) => b.length - a.length);
}
/** @param {string} text @param {string[]} [lockedSegments] */
export function splitLockedSegments(text, lockedSegments = []) {
  const locked = normalizeLockedSegments(lockedSegments);
  if (!text || !locked.length) return { spans: [{ locked: false, text }], maskedText: text, tokens: [] };
  /** @type {Array<{ locked: boolean, text: string, placeholder?: string }>} */
  const spans = [];
  /** @type {Array<{ placeholder: string, text: string }>} */
  const tokens = [];
  let maskedText = '';
  let buf = '';
  const flush = () => {
    if (buf) { spans.push({ locked: false, text: buf }); maskedText += buf; buf = ''; }
  };
  for (let i = 0; i < text.length;) {
    const matched = locked.find(seg => text.startsWith(seg, i));
    if (matched) {
      flush();
      const placeholder = `[[__LOCK_${tokens.length}__]]`;
      tokens.push({ placeholder, text: matched });
      spans.push({ locked: true, text: matched, placeholder });
      maskedText += placeholder;
      i += matched.length;
    } else {
      buf += text[i++];
    }
  }
  flush();
  return { spans, maskedText, tokens };
}
/** @param {string} text @param {Array<{ placeholder: string, text: string }>} tokens */
function restoreLockedTokens(text, tokens) {
  if (!tokens.length) return { ok: true, text };
  let cursor = 0;
  for (const { placeholder } of tokens) {
    const first = text.indexOf(placeholder);
    if (first < 0 || first < cursor || text.indexOf(placeholder, first + placeholder.length) >= 0) {
      return { ok: false, text: '' };
    }
    cursor = first + placeholder.length;
  }
  let out = text;
  for (const { placeholder, text: original } of tokens) out = out.replace(placeholder, original);
  LOCK_PLACEHOLDER_RE.lastIndex = 0;
  return LOCK_PLACEHOLDER_RE.test(out) ? { ok: false, text: '' } : { ok: true, text: out };
}
/** @param {string} text */
function normalizePunctuation(text) {
  return text
    .replace(/\s*([，。！？；：、])\s*/g, '$1')
    .replace(/([，,、]){2,}/g, '，')
    .replace(/([。！？]){2,}/g, '$1')
    .replace(/^[，、；：,.;:\s]+/, '')
    .replace(/[，、,\s]+$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
/** @param {string} text @param {string[]} [hotwords] */
function applyHomophoneRules(text, hotwords = []) {
  const hotwordSet = new Set(hotwords.map(item => item.toLowerCase()));
  let out = text;
  for (const { from, to } of DEFAULT_HOMOPHONE_RULES) {
    if (!out.includes(from)) continue;
    const allow = hotwordSet.size === 0
      || hotwordSet.has(to.toLowerCase())
      || /[A-Za-z]/.test(to)
      || from !== '绘画'
      || hotwordSet.has('会话') || hotwordSet.has('画板') || hotwordSet.has('orca');
    if (allow) out = out.split(from).join(to);
  }
  return out;
}
/** @param {string} rawSpan @param {string[]} [hotwords] */
function cleanupUnlockedSpan(rawSpan, hotwords = []) {
  if (!rawSpan) return '';
  let out = rawSpan
    .replace(FILLER_REPEAT_RE, '')
    .replace(CHAR_STUTTER_RE, '$1')
    .replace(FUNC_DOUBLE_RE, '$1')
    .replace(FILLER_WORD_RE, '')
    .replace(FILLER_START_RE, '')
    .replace(INLINE_FILLER_RE, '');
  return applyHomophoneRules(out, hotwords)
    .replace(/\s*([，。！？；：、])\s*/g, '$1')
    .replace(/([，,、]){2,}/g, '，')
    .replace(/([。！？]){2,}/g, '$1')
    .replace(/\s{2,}/g, ' ');
}

/** @param {string} text @param {{ hotwords?: string[], lockedSegments?: string[] }} [opts] */
export function deterministicPausePolish(text, { hotwords = [], lockedSegments = [] } = {}) {
  const safeHotwords = sanitizePolishHotwords(hotwords);
  const { spans } = splitLockedSegments(String(text || ''), lockedSegments);
  let result = spans.map(s => (s.locked ? s.text : cleanupUnlockedSpan(s.text, safeHotwords))).join('');
  if (!spans[0]?.locked) result = result.replace(/^[，、；：,.;:\s]+/, '');
  if (!spans[spans.length - 1]?.locked) result = result.replace(/[，、,\s]+$/, '');
  return !result && spans.every(s => !s.locked) ? normalizePunctuation(String(text || '')) : result;
}
/** @param {string} text */
function measureSemanticUnits(text) {
  const stripped = String(text || '').replace(/[\s\p{P}\p{S}]+/gu, '');
  const asciiTokens = stripped.match(/[A-Za-z0-9]+/g) ?? [];
  return [...stripped.replace(/[A-Za-z0-9]+/g, '')].length + asciiTokens.length * 2;
}
/** @param {string} text */
const measureNonSpaceLength = text => [...String(text || '').replace(/\s+/g, '')].length;
/** @param {string} inputText @param {string} outputText */
export function isWithinPauseLengthGuardrail(inputText, outputText) {
  const inTrim = String(inputText || '').trim();
  const outTrim = String(outputText || '').trim();
  if (!outTrim) return false;
  if (measureSemanticUnits(outTrim) > measureSemanticUnits(inTrim) + 1) return false;
  const inRaw = measureNonSpaceLength(inTrim);
  return measureNonSpaceLength(outTrim) <= inRaw + Math.max(6, Math.ceil(inRaw * 0.15));
}
/** @param {string} text */
export function isShortSubmitUtterance(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return true;
  const sentences = trimmed.split(/[。！？!?]+/).filter(Boolean);
  const markers = trimmed.match(SUBMIT_LONG_MARKER_RE) ?? [];
  return measureNonSpaceLength(trimmed) <= 60 && sentences.length <= 2 && markers.length <= 1;
}
/** @param {string} text @param {{ hotwords?: string[], lockedSegments?: string[] }} [opts] */
export function deterministicSubmitStructure(text, { hotwords = [], lockedSegments = [] } = {}) {
  const cleaned = deterministicPausePolish(text, { hotwords, lockedSegments });
  if (!cleaned || isShortSubmitUtterance(cleaned)) return cleaned;
  const { maskedText, tokens } = splitLockedSegments(cleaned, lockedSegments);
  const parts = maskedText
    .split(SUBMIT_SPLIT_RE)
    .map(p => p.replace(/^(?:首先|其次|再次|最后|另外|还有|以及|第一|第二|第三|第四|再就是|顺便)[，,、：:\s]*/, '').replace(/^[，,、；;：:\s-]+|[，,、；;：:\s]+$/g, '').trim())
    .filter(Boolean);
  const joined = parts.length <= 1 ? maskedText : parts.map(p => `- ${p}`).join('\n');
  const restored = restoreLockedTokens(joined, tokens);
  return restored.ok ? restored.text : cleaned;
}
/** @param {unknown} raw */
const stripThinkAndFences = raw => String(raw || '')
  .replace(THINK_BLOCK_RE, '').replace(/^```(?:text|markdown)?\s*/i, '').replace(/\s*```$/i, '').trim();

/** @param {string} dir @param {string} targetName @returns {string} */
function findRegularExecutable(dir, targetName) {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return '';
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const s = lstatSync(full, { throwIfNoEntry: false });
    if (!s || s.isSymbolicLink()) continue;
    if (s.isDirectory()) { const nested = findRegularExecutable(full, targetName); if (nested) return nested; }
    else if (s.isFile() && entry.name === targetName) return full;
  }
  return '';
}
/** @returns {Promise<number>} */
function defaultAllocatePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      probe.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}
/** @param {{ port: number, payload: any, timeoutMs: number, signal?: AbortSignal }} params @returns {Promise<{ status: number, text: string }>} */
function defaultLoopbackChatRequest({ port, payload, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = http.request({
      hostname: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body, 'utf8') }, signal,
    }, res => {
      /** @type {Buffer[]} */
      const chunks = []; let total = 0;
      res.on('data', c => {
        total += c.length;
        if (total > 512 * 1024) { req.destroy(); reject(new VoicePolishError(502, 'POLISH_RESPONSE_TOO_LARGE', '本地模型响应过大')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 502, text: Buffer.concat(chunks, total).toString('utf8') }));
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new VoicePolishError(504, 'POLISH_TIMEOUT', '本地顺句超时')));
    req.on('error', reject); req.end(body);
  });
}
/** @param {string} archivePath @param {string} destDir */
const defaultExtractArchive = (archivePath, destDir) => new Promise((resolve, reject) => {
  execFile('/usr/bin/tar', ['-xzf', archivePath, '-C', destDir], { shell: false, timeout: 30_000 },
    err => (err ? reject(new VoicePolishError(500, 'POLISH_EXTRACT_FAILED', '解压本地顺句运行时失败')) : resolve(undefined)));
});
/** @param {string} rawText */
function extractChatText(rawText) {
  let outer;
  try { outer = JSON.parse(rawText); } catch { return ''; }
  const content = outer?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map(/** @param {any} p */ p => (typeof p?.text === 'string' ? p.text : '')).join('') : '';
}
/** @param {any} request @param {string} origin @param {{ verifyPageToken?: any, requireOrigin?: boolean }} opts */
function assertInboundPolishAuth(request, origin, { verifyPageToken, requireOrigin }) {
  if (request.headers.host !== new URL(origin).host) throw new VoicePolishError(421, 'HOST_MISMATCH', 'Host 不匹配');
  const fetchSite = request.headers['sec-fetch-site'];
  if (fetchSite !== undefined && fetchSite !== 'same-origin') throw new VoicePolishError(403, 'CROSS_SITE_FORBIDDEN', '禁止跨站调用本地顺句接口');
  if (FORBIDDEN_AGENT_HEADERS.some(h => request.headers[h] !== undefined)) {
    throw new VoicePolishError(403, 'AGENT_PROXY_FORBIDDEN', '禁止 Agent 或控制令牌调用本地顺句接口');
  }
  if (request.headers.referer !== undefined) {
    let refOrigin = '';
    try { refOrigin = new URL(request.headers.referer).origin; } catch { refOrigin = ''; }
    if (refOrigin !== origin) throw new VoicePolishError(403, 'REFERER_MISMATCH', 'Referer 不匹配');
  }
  if (requireOrigin && request.headers.origin !== origin) throw new VoicePolishError(403, 'ORIGIN_MISMATCH', 'Origin 不匹配');
  const tok = request.headers['x-miyoo-page-token'];
  if (typeof tok !== 'string' || !tok || typeof verifyPageToken !== 'function' || !verifyPageToken(tok)) {
    throw new VoicePolishError(403, 'PAGE_TOKEN_INVALID', '可信画布页面令牌缺失或无效');
  }
}

/** @param {any} request */
async function readPolishRequestBody(request) {
  const len = Number(request.headers['content-length']);
  if (Number.isFinite(len) && len > MAX_POLISH_REQUEST_BYTES) throw new VoicePolishError(413, 'POLISH_BODY_TOO_LARGE', '顺句请求体不能超过 64 KiB');
  /** @type {Buffer[]} */
  const chunks = []; let total = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_POLISH_REQUEST_BYTES) throw new VoicePolishError(413, 'POLISH_BODY_TOO_LARGE', '顺句请求体不能超过 64 KiB');
    chunks.push(buf);
  }
  let parsed;
  try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total))); }
  catch { throw new VoicePolishError(400, 'POLISH_INVALID_JSON', '请求体不是有效 UTF-8 JSON'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new VoicePolishError(400, 'POLISH_INVALID_PAYLOAD', '请求体格式无效');
  const mode = parsed.mode === 'submit' ? 'submit' : (parsed.mode === 'pause' ? 'pause' : '');
  if (!mode) throw new VoicePolishError(400, 'POLISH_INVALID_MODE', 'mode 仅支持 pause 或 submit');
  const text = typeof parsed.text === 'string' ? parsed.text.trim() : '';
  if (!text || text.length > MAX_TRANSCRIPT_LENGTH) throw new VoicePolishError(400, 'POLISH_INVALID_TEXT', `text 长度须在 1 到 ${MAX_TRANSCRIPT_LENGTH} 字之间`);
  return { mode, text, hotwords: sanitizePolishHotwords(parsed.hotwords), lockedSegments: normalizeLockedSegments(parsed.lockedSegments) };
}
/** @param {number} port @param {{ timeoutMs?: number, intervalMs?: number, probeTimeoutMs?: number, shouldAbort?: () => boolean }} [opts] */
export async function waitForPolishHealth(port, { timeoutMs = 15_000, intervalMs = 100, probeTimeoutMs = 1000, shouldAbort = () => false } = {}) {
  const deadline = Date.now() + timeoutMs;
  const checkOnce = () => new Promise(resolve => {
    const req = http.get({ hostname: '127.0.0.1', port, path: '/health', timeout: probeTimeoutMs }, res => { res.resume(); resolve(res.statusCode === 200); });
    req.once('timeout', () => { req.destroy(); resolve(false); });
    req.once('error', () => resolve(false));
  });
  while (!shouldAbort() && Date.now() < deadline) {
    if (await checkOnce()) return true;
    if (shouldAbort() || Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(intervalMs, Math.max(10, deadline - Date.now()))));
  }
  return false;
}
/** @param {Record<string, any>} [opts] */
export function createLocalPolishManager({
  miyooHomeDir, manifest = LOCAL_POLISH_MANIFEST, manifestVersion = LOCAL_POLISH_MANIFEST_VERSION, modelId = LOCAL_POLISH_MODEL_ID,
  idleTimeoutMs = DEFAULT_POLISH_IDLE_MS, requestTimeoutMs = DEFAULT_POLISH_TIMEOUT_MS, downloadTimeoutMs = DOWNLOAD_TIMEOUT_MS,
  autoStartDownload = true, platform = process.platform, arch = process.arch, lookupAll,
  downloadRequestImpl = defaultPinnedHttpsStream, extractArchiveImpl = defaultExtractArchive, isAllowedHost = isAllowedPolishHost,
  allocatePort = defaultAllocatePort, spawnImpl = nodeSpawn, chatRequestImpl = defaultLoopbackChatRequest,
  remoteRequestImpl = defaultPinnedRequest, remoteTimeoutMs = undefined,
  waitReadyImpl = waitForPolishHealth, setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now, logger = console,
} = {}) {
  const totalBytes = manifest.reduce(/** @param {number} sum @param {any} item */ (sum, item) => sum + item.size, 0);
  const supported = platform === 'darwin' && arch === 'arm64';
  let state = 'not_installed'; let downloadedBytes = 0; let lastError = '';
  /** @type {Promise<any> | null} */ let downloadPromise = null;
  /** @type {AbortController | null} */ let downloadAbort = null;
  /** @type {any} */ let childProc = null; let childPort = 0;
  /** @type {Promise<any> | null} */ let startPromise = null;
  /** @type {any} */ let idleTimer = null; let lastActivityAt = 0;
  const versionDir = () => path.join(resolvePolishRootDir(miyooHomeDir), manifestVersion);
  /** @param {any} entry */
  const entryPath = entry => walkSafePath(resolvePolishRootDir(miyooHomeDir), [manifestVersion, ...entry.key.split('/')]);

  function inspectDisk() {
    let presentBytes = 0; let allReady = true; let modelPath = ''; let binaryPath = '';
    for (const entry of manifest) {
      try {
        const target = entryPath(entry);
        const stat = lstatSync(target, { throwIfNoEntry: false });
        if (stat && !stat.isSymbolicLink() && stat.isFile() && stat.size === entry.size) {
          presentBytes += entry.size;
          if (entry.kind === 'model') modelPath = target;
        } else allReady = false;
      } catch { allReady = false; }
    }
    try {
      binaryPath = findRegularExecutable(walkSafePath(resolvePolishRootDir(miyooHomeDir), [manifestVersion, 'runtime', 'bin']), 'llama-server');
    } catch { binaryPath = ''; }
    return { allReady: allReady && Boolean(binaryPath), presentBytes, modelPath, binaryPath };
  }

  const stopIdleTimer = () => { if (idleTimer !== null) { clearTimer(idleTimer); idleTimer = null; } };
  function shutdownProcess() {
    stopIdleTimer();
    const proc = childProc; childProc = null; childPort = 0;
    if (!proc) return false;
    try { proc.kill('SIGTERM'); } catch { /* 进程已退出时忽略 */ }
    return true;
  }
  function touchIdleTimer() {
    lastActivityAt = now(); stopIdleTimer();
    if (!childProc || !(idleTimeoutMs > 0)) return;
    idleTimer = setTimer(() => {
      if (childProc && now() - lastActivityAt >= idleTimeoutMs) shutdownProcess();
      else if (childProc) touchIdleTimer();
    }, idleTimeoutMs);
    idleTimer?.unref?.();
  }

  function getStatus() {
    if (!downloadPromise) {
      const disk = inspectDisk();
      if (disk.allReady) { state = 'ready'; downloadedBytes = totalBytes; lastError = ''; }
      else if (state !== 'error') { state = 'not_installed'; downloadedBytes = disk.presentBytes; }
    }
    return {
      enabled: true, supported, state: downloadPromise ? 'downloading' : state,
      modelId, manifestVersion, totalBytes,
      downloadedBytes: Math.min(totalBytes, downloadedBytes),
      running: Boolean(childProc), idleTimeoutMs, error: downloadPromise ? '' : lastError,
    };
  }

  function startDownload() {
    if (!supported) {
      state = 'error'; lastError = '当前平台暂不支持 Apple Silicon 本地顺句引擎';
      return { started: false, status: getStatus(), promise: Promise.resolve(getStatus()) };
    }
    if (downloadPromise) return { started: false, status: getStatus(), promise: downloadPromise };
    if (inspectDisk().allReady) {
      state = 'ready'; downloadedBytes = totalBytes;
      return { started: false, status: getStatus(), promise: Promise.resolve(getStatus()) };
    }
    const controller = new AbortController();
    downloadAbort = controller; state = 'downloading'; lastError = '';
    downloadPromise = (async () => {
      try {
        const root = resolvePolishRootDir(miyooHomeDir);
        let completed = 0;
        for (const entry of manifest) {
          const parts = entry.key.split('/');
          walkSafePath(root, [manifestVersion, ...parts.slice(0, -1)], { create: true });
          const targetPath = entryPath(entry);
          const existing = lstatSync(targetPath, { throwIfNoEntry: false });
          if (!(existing && !existing.isSymbolicLink() && existing.isFile() && existing.size === entry.size)) {
            let ok = false; let lastErr = null;
            for (const url of entry.urls) {
              let fileBytes = 0;
              try {
                const stream = await openValidatedDownloadStream(url, { signal: controller.signal, timeoutMs: downloadTimeoutMs, lookupAll, requestImpl: downloadRequestImpl, isAllowedHost, validateUrl: validatePolishDownloadUrl, ErrorCls: VoicePolishError });
                await streamAndVerifyAsset({ responseStream: stream, targetPath, expectedSize: entry.size, expectedSha256: entry.sha256, signal: controller.signal, onBytes: /** @param {number} d */ d => { fileBytes += d; downloadedBytes = completed + fileBytes; }, ErrorCls: VoicePolishError });
                ok = true; break;
              } catch (err) {
                downloadedBytes = completed; lastErr = err;
                if (controller.signal.aborted) throw err;
              }
            }
            if (!ok) throw lastErr || new VoicePolishError(502, 'POLISH_DOWNLOAD_FAILED', '模型资产下载失败');
          }
          if (entry.kind === 'runtime-archive') {
            const binDir = walkSafePath(root, [manifestVersion, 'runtime', 'bin'], { create: true });
            await extractArchiveImpl(targetPath, binDir);
            const binary = findRegularExecutable(binDir, 'llama-server');
            if (binary && existsSync(binary)) chmodSync(binary, 0o755);
          }
          completed += entry.size; downloadedBytes = completed;
        }
        state = inspectDisk().allReady ? 'ready' : 'error';
        lastError = state === 'ready' ? '' : '未在运行时压缩包中找到可用的 llama-server';
      } catch (err) {
        if (!controller.signal.aborted) {
          state = 'error'; lastError = err instanceof VoicePolishError ? err.message : '本地顺句引擎下载失败';
          logger?.error?.(`[miyoo-voice-polish] 下载失败: ${lastError}`);
        }
      } finally {
        if (downloadAbort === controller) downloadAbort = null;
        downloadPromise = null;
      }
      return getStatus();
    })();
    return { started: true, status: getStatus(), promise: downloadPromise };
  }

  async function ensureServerRunning() {
    if (childProc && childPort > 0 && !startPromise) { touchIdleTimer(); return { port: childPort }; }
    if (startPromise) return startPromise;
    if (!supported || downloadPromise) return null;
    const disk = inspectDisk();
    if (!disk.allReady) return null;
    startPromise = (async () => {
      try {
        const port = await allocatePort();
        if (!Number.isInteger(port) || port <= 0) return null;
        let procFailed = false;
        const proc = spawnImpl(disk.binaryPath, ['--host', '127.0.0.1', '--port', String(port), '-m', disk.modelPath, '-c', '2048', '-ngl', '99', '--no-webui'], { stdio: ['ignore', 'ignore', 'pipe'], shell: false });
        childProc = proc; childPort = port;
        const stderrCap = attachLlamaStartupStderr(proc, { logger });
        const clearChild = () => { if (childProc === proc) { childProc = null; childPort = 0; stopIdleTimer(); } };
        proc.on?.('error', /** @param {any} err */ err => { procFailed = true; clearChild(); logger?.error?.(`[miyoo-voice-polish] 启动失败: ${trimVoiceString(err?.message) || '未知错误'}`); stderrCap.logFailure('启动失败'); });
        proc.once?.('exit', () => { procFailed = true; clearChild(); stderrCap.logFailure('启动后异常退出'); });
        const ready = await waitReadyImpl(port, { shouldAbort: () => procFailed || childProc !== proc });
        if (!ready || procFailed || childProc !== proc) { stderrCap.logFailure('启动失败'); shutdownProcess(); return null; }
        stderrCap.markReady(); touchIdleTimer(); return { port };
      } finally { startPromise = null; }
    })();
    return startPromise;
  }
  /** @param {any} payload */
  async function callLocalChat(payload) {
    const server = await ensureServerRunning();
    if (!server) return null;
    const controller = new AbortController();
    const timer = setTimer(() => controller.abort(new VoicePolishError(504, 'POLISH_TIMEOUT', '本地顺句超时')), requestTimeoutMs);
    timer?.unref?.();
    try {
      const resp = await chatRequestImpl({ port: server.port, payload, timeoutMs: requestTimeoutMs, signal: controller.signal });
      touchIdleTimer();
      return resp && resp.status >= 200 && resp.status < 300 ? String(resp.text || '') : null;
    } finally { clearTimer(timer); }
  }
  /** @param {{ mode: string, text: string, hotwords?: string[], lockedSegments?: string[], customApi?: any, selfPort?: number | null }} params */
  async function polish({ mode, text, hotwords = [], lockedSegments = [], customApi = null, selfPort = null }) {
    const startedAt = now();
    const safeHotwords = sanitizePolishHotwords(hotwords);
    const runtimeState = getStatus().state;
    /** @param {Record<string, any>} extra */
    const meta = extra => ({ ok: true, mode, latencyMs: Math.max(0, now() - startedAt), runtimeState, ...extra });
    if (mode === 'submit' && isShortSubmitUtterance(text)) {
      const fastText = deterministicPausePolish(text, { hotwords: safeHotwords, lockedSegments });
      return meta({ text: fastText, summary: fastText, transcript: text, source: 'fast-path', degraded: false, guardrailTriggered: false, lockedPreserved: true });
    }
    if (customApi) {
      const remote = await requestRemoteCustomPolish({ customApi, mode, text, hotwords: safeHotwords, lockedSegments, pauseSystemPrompt: PAUSE_POLISH_SYSTEM_PROMPT, splitLockedSegments, restoreLockedTokens, isWithinPauseLengthGuardrail, selfPort, lookupAll, requestImpl: remoteRequestImpl, timeoutMs: remoteTimeoutMs, logger });
      if (remote) return meta(remote);
    }
    if (autoStartDownload && supported && runtimeState === 'not_installed' && !downloadPromise) startDownload();
    if (mode === 'pause') {
      const fallback = deterministicPausePolish(text, { hotwords: safeHotwords, lockedSegments });
      const { maskedText, tokens } = splitLockedSegments(text, lockedSegments);
      const hotwordLine = safeHotwords.length ? `\n热词表：${safeHotwords.join('、')}` : '';
      let rawResp = null;
      try { rawResp = await callLocalChat({ model: modelId, temperature: 0, max_tokens: 256, chat_template_kwargs: { enable_thinking: false }, messages: [{ role: 'system', content: PAUSE_POLISH_SYSTEM_PROMPT }, { role: 'user', content: `待整理语音：${maskedText}${hotwordLine}` }] }); } catch { rawResp = null; }
      if (!rawResp) return meta({ text: fallback, summary: fallback, transcript: text, source: 'deterministic-fallback', degraded: true, guardrailTriggered: false, lockedPreserved: true });
      const restored = restoreLockedTokens(stripThinkAndFences(extractChatText(rawResp)), tokens);
      if (!restored.ok || !isWithinPauseLengthGuardrail(text, restored.text)) return meta({ text: fallback, summary: fallback, transcript: text, source: 'deterministic-fallback', degraded: true, guardrailTriggered: true, lockedPreserved: true });
      return meta({ text: restored.text, summary: restored.text, transcript: text, source: 'local-llm', degraded: false, guardrailTriggered: false, lockedPreserved: true });
    }

    const { maskedText, tokens } = splitLockedSegments(text, lockedSegments);
    const hotwordNote = safeHotwords.length ? `\n\n专有名词参考：${safeHotwords.join('、')}` : '';
    let rawResp = null;
    try { rawResp = await callLocalChat({ model: modelId, temperature: 0.1, max_tokens: 512, chat_template_kwargs: { enable_thinking: false }, messages: [{ role: 'system', content: DEFAULT_VOICE_TEXT_SYSTEM_PROMPT }, { role: 'user', content: `以下是用户口述的 UI/UX 评审语音逐字稿：\n\n${maskedText}${hotwordNote}` }] }); } catch { rawResp = null; }
    let guardrailTriggered = false;
    if (rawResp) {
      try {
        const parsed = parseVoiceSummarizeResponse(rawResp, 'openai', { mode: 'text', fallbackTranscript: maskedText });
        if (parsed.status === 'ok' && parsed.summary) {
          const restoredSummary = restoreLockedTokens(parsed.summary, tokens);
          if (restoredSummary.ok) {
            const restoredTranscript = tokens.length ? restoreLockedTokens(parsed.transcript || maskedText, tokens) : { ok: true, text: parsed.transcript || text };
            return meta({ text: restoredSummary.text, summary: restoredSummary.text, transcript: restoredTranscript.ok ? restoredTranscript.text : text, source: 'local-llm', degraded: false, guardrailTriggered: false, lockedPreserved: true });
          }
          guardrailTriggered = true;
        }
      } catch { /* 模型输出异常时平滑降级到确定性分条结构化 */ }
    }
    const structured = deterministicSubmitStructure(text, { hotwords: safeHotwords, lockedSegments });
    return meta({ text: structured, summary: structured, transcript: text, source: 'deterministic-fallback', degraded: true, guardrailTriggered, lockedPreserved: true });
  }

  return { getStatus, startDownload, ensureServerRunning, shutdownProcess, polish, dispose: () => { downloadAbort?.abort(); shutdownProcess(); }, versionDir };
}

const defaultPolishManager = createLocalPolishManager();

/** @param {any} request @param {any} response @param {Record<string, any>} [ctx] */
export async function handleVoicePolishRequest(request, response, ctx = {}) {
  const { origin = 'http://127.0.0.1:47631', verifyPageToken, isPublicReview = false, selfPort = null, subpath = null, manager = defaultPolishManager, logger = console } = ctx;
  /** @param {number} status @param {any} body @param {Record<string, any>} [extraHeaders] */
  const sendJson = (status, body, extraHeaders = {}) => {
    if (response.writableEnded || response.destroyed) return;
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extraHeaders });
    response.end(JSON.stringify(body));
  };
  try {
    if (isPublicReview) throw new VoicePolishError(403, 'PUBLIC_ROUTE_FORBIDDEN', '公网评审模式禁止访问本地顺句接口');
    const routePath = typeof subpath === 'string' && subpath ? subpath : new URL(request.url || '/', origin).pathname;
    if (routePath === '/api/voice/polish/status') {
      if (request.method !== 'GET') throw new VoicePolishError(405, 'METHOD_NOT_ALLOWED', '仅支持 GET 请求');
      assertInboundPolishAuth(request, origin, { verifyPageToken, requireOrigin: false });
      return sendJson(200, manager.getStatus());
    }
    if (routePath === '/api/voice/polish/prepare') {
      if (request.method !== 'POST') throw new VoicePolishError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST 请求');
      assertInboundPolishAuth(request, origin, { verifyPageToken, requireOrigin: true });
      const { started, status } = manager.startDownload();
      if (status?.state === 'ready' && typeof manager.ensureServerRunning === 'function') {
        void Promise.resolve(manager.ensureServerRunning()).catch((/** @type {unknown} */ err) => {
          logger?.error?.(`[miyoo-voice-polish] 预热失败: ${trimVoiceString(/** @type {any} */ (err)?.message) || '未知错误'}`);
        });
      }
      return sendJson(started || status.state === 'downloading' ? 202 : 200, status);
    }
    if (routePath === '/api/voice/polish') {
      if (request.method !== 'POST') throw new VoicePolishError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST 请求');
      assertInboundPolishAuth(request, origin, { verifyPageToken, requireOrigin: true });
      const body = await readPolishRequestBody(request);
      const customApi = extractCustomVoiceApiConfig(request.headers);
      return sendJson(200, await manager.polish({ ...body, customApi, selfPort }));
    }
    throw new VoicePolishError(404, 'POLISH_ROUTE_NOT_FOUND', '本地顺句接口路径不存在');
  } catch (error) {
    if (error instanceof VoicePolishError) {
      sendJson(error.status, { code: error.code, message: error.message }, error.status === 405 ? { Allow: 'GET, POST' } : error.status === 413 ? { Connection: 'close' } : {});
      return;
    }
    logger?.error?.(`[miyoo-voice-polish] 请求失败: ${trimVoiceString(/** @type {any} */ (error)?.message) || '未知错误'}`);
    sendJson(500, { code: 'POLISH_INTERNAL_ERROR', message: '本地顺句服务异常' });
  }
}
