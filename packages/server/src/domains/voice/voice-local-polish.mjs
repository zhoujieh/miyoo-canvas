// @ts-check
import { execFile, spawn as nodeSpawn } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { MAX_TRANSCRIPT_LENGTH } from '../changes/edits-annotations.mjs';
import { miyooHome } from '../kernel/project-location.mjs';
import { BrowserSttError, validateBrowserSttUrl } from './voice-browser-stt.mjs';
import { trimVoiceString } from './voice-config.mjs';
import {
  attachLlamaStartupStderr,
  defaultPinnedHttpsStream,
  extractCustomVoiceApiConfig,
  openValidatedDownloadStream,
  requestRemoteCustomPolish,
  streamAndVerifyAsset,
} from './voice-polish-remote.mjs';
import {
  applyLcsContentGuardrail,
  deterministicPausePolish,
  deterministicSubmitStructure,
  isWithinPauseLengthGuardrail,
  measureNonSpaceLength,
  normalizeLockedSegments,
  restoreLockedTokens,
  runTier1Polish,
  sanitizePolishHotwords,
  selectTopHotwords,
  shouldEscalateToLlm,
  splitLockedSegments,
  stripSingleShortSentencePeriod,
} from './voice-polish-rules.mjs';
import { defaultPinnedRequest, parseVoiceSummarizeResponse } from './voice-summarize.mjs';
import {
  SIDECAR_KILL_GRACE_MS,
  terminateSidecarProcess,
  trackSidecarProcess,
} from './voice-sidecar-process.mjs';

export {
  applyLcsContentGuardrail,
  deterministicPausePolish,
  deterministicSubmitStructure,
  isWithinPauseLengthGuardrail,
  runTier1Polish,
  sanitizePolishHotwords,
  selectTopHotwords,
  shouldEscalateToLlm,
};

export const LOCAL_POLISH_MANIFEST_VERSION = 'v1-qwen3-1.7b-q4km-llama-b13712';
export const LOCAL_POLISH_MODEL_ID = 'qwen3-1.7b-q4_k_m';
export const DEFAULT_POLISH_IDLE_MS = 90 * 1000;
export const DEFAULT_POLISH_TIMEOUT_MS = 12_000;
export const MAX_POLISH_REQUEST_BYTES = 64 * 1024;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const FORBIDDEN_AGENT_HEADERS = ['x-miyoo-agent', 'x-miyoo-agent-token', 'x-miyoo-control-token'];
const THINK_BLOCK_RE = /<think>[\s\S]*?<\/think>/gi;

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
  '你是语音输入纠偏器。严格只做以下事：',
  '1. 删除明显口水词和口吃重复（如嗯、呃、啊、那个、就是说、然后呢）。',
  '2. 中途改口留后弃前（如「改成12不对改成16」只保留「改成16」）。',
  '3. 结合热词表修正明显同音错字，补全必要标点（单短句不加句末「。」）。',
  '硬约束：',
  '- 严禁篡改原意实词、严禁扩写脑补或加客套话，1-2 句连贯口述严禁硬拆 `- ` 列表。',
  '- 遇到 [[__LOCK_n__]] 占位符必须原样保留在原位，严禁修改或删除。',
  '- 只输出最终纯文本，不要引号、代码块、JSON 或任何前后缀说明。',
].join('\n');

export const LOCAL_POLISH_SYSTEM_PROMPT = [
  '你是 UI/UX 语音输入极速整理器，直接输出整理后的纯文本（不要 JSON、不要代码块、不要前后缀客套话）。',
  '核心规则：',
  '1. 中途改口留后弃前：若说话人推翻前面的数值、颜色或方案（如「不对/不是/算了/重说」），只保留最终拍板结果。',
  '2. 去口水与热词纠偏：删除嗯、呃、那个、就是说等口水词，结合热词表修正明显同音错字。',
  '3. 克制分条：1-2 句连贯口述严禁硬拆成 `- ` 列表；仅当包含 ≥3 个独立修改动作或显式序数词（首先/其次/第一/第二/另外）时，才整理为精简 `- ` 要点列表。',
  '4. 实词零篡改：严禁把原话中的界面元素、动作或数值替换为未说过的新词，严禁扩写脑补，单短句不加句末「。」。',
  '5. 遇到 [[__LOCK_n__]] 占位符必须原样保留在原位。',
].join('\n');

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

/** @param {unknown} raw */
const stripThinkAndFences = raw => String(raw || '')
  .replace(THINK_BLOCK_RE, '').replace(/^```(?:text|markdown|json)?\s*/i, '').replace(/\s*```$/i, '').trim();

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
      const chunks = [];
      let total = 0;
      res.on('data', c => {
        total += c.length;
        if (total > 512 * 1024) { req.destroy(); reject(new VoicePolishError(502, 'POLISH_RESPONSE_TOO_LARGE', '本地模型响应过大')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 502, text: Buffer.concat(chunks, total).toString('utf8') }));
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new VoicePolishError(504, 'POLISH_TIMEOUT', '本地顺句超时')));
    req.on('error', reject);
    req.end(body);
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

/** 优先按纯文本提取模型输出，同时平滑兼容旧 JSON `{"status":"ok","summary":"..."}` 响应格式。 @param {string} rawResp @param {string} fallbackMasked */
function extractPlainOrLegacySummary(rawResp, fallbackMasked) {
  const direct = stripThinkAndFences(extractChatText(rawResp));
  if (!direct) return '';
  if (direct.startsWith('{') && direct.includes('"summary"')) {
    try {
      const parsed = parseVoiceSummarizeResponse(rawResp, 'openai', { mode: 'text', fallbackTranscript: fallbackMasked });
      if (parsed.status === 'ok' && parsed.summary) return parsed.summary.trim();
    } catch { /* 按纯文本兜底 */ }
  }
  return direct;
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
  const chunks = [];
  let total = 0;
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
  const mode = parsed.mode === 'submit' || parsed.mode === 'stop' || parsed.mode === 'pause' ? parsed.mode : '';
  if (!mode) throw new VoicePolishError(400, 'POLISH_INVALID_MODE', 'mode 仅支持 pause、stop 或 submit');
  const text = typeof parsed.text === 'string' ? parsed.text.trim() : '';
  if (!text || text.length > MAX_TRANSCRIPT_LENGTH) throw new VoicePolishError(400, 'POLISH_INVALID_TEXT', `text 长度须在 1 到 ${MAX_TRANSCRIPT_LENGTH} 字之间`);
  const voiceAutoStructure = parsed.voiceAutoStructure !== false;
  return { mode, text, hotwords: sanitizePolishHotwords(parsed.hotwords), lockedSegments: normalizeLockedSegments(parsed.lockedSegments), voiceAutoStructure };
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

/** @param {Record<string, any>} deps @param {Record<string, any>} params */
async function executePolishPipeline(deps, {
  mode, text, hotwords = [], lockedSegments = [], customApi = null,
  selfPort = null, voiceAutoStructure = true, forceLlm = false,
}) {
  const { now, getStatus, startDownload, autoStartDownload, supported, hasDownload, callLocalChat, modelId, lookupAll, remoteRequestImpl, remoteTimeoutMs, logger } = deps;
  const startedAt = now();
  const rawText = String(text || '').trim();
  const safeHotwords = sanitizePolishHotwords(hotwords);
  const runtimeState = getStatus().state;
  /** @param {Record<string, any>} extra */
  const meta = extra => ({
    ok: true, mode, rawText, latencyMs: Math.max(0, now() - startedAt), runtimeState, ...extra, changed: String(extra.text || '') !== rawText,
  });

  const tier1 = runTier1Polish(rawText, { hotwords: safeHotwords, lockedSegments });
  const tier1Text = tier1.text || rawText;
  const gate = shouldEscalateToLlm(tier1Text, { rawText, mode, voiceAutoStructure });

  if (!gate.escalate && !forceLlm) {
    return meta({
      text: tier1Text, summary: tier1Text, transcript: rawText,
      source: 'fast-path', tier: 'tier1', degraded: false, guardrailTriggered: false, lockedPreserved: true,
    });
  }

  const topHotwords = selectTopHotwords(tier1Text, safeHotwords, 12);
  const isPause = mode === 'pause';
  const systemPrompt = isPause ? PAUSE_POLISH_SYSTEM_PROMPT : LOCAL_POLISH_SYSTEM_PROMPT;

  if (customApi) {
    const remote = await requestRemoteCustomPolish({
      customApi, mode, text: tier1Text, rawText, hotwords: topHotwords, lockedSegments,
      pauseSystemPrompt: PAUSE_POLISH_SYSTEM_PROMPT, polishSystemPrompt: LOCAL_POLISH_SYSTEM_PROMPT,
      allowSelfCorrection: gate.hasSelfCorrection, splitLockedSegments, restoreLockedTokens,
      isWithinPauseLengthGuardrail, selfPort, lookupAll, requestImpl: remoteRequestImpl, timeoutMs: remoteTimeoutMs, logger,
    });
    if (remote) return meta({ ...remote, transcript: rawText, tier: 'remote-llm' });
  }

  if (autoStartDownload && supported && runtimeState === 'not_installed' && !hasDownload()) startDownload();

  const { maskedText, tokens } = splitLockedSegments(tier1Text, lockedSegments);
  const hotwordLine = topHotwords.length ? `\n热词：${topHotwords.join('、')}` : '';
  const maxTokens = Math.min(320, Math.max(96, Math.ceil(measureNonSpaceLength(maskedText) * 1.25) + 24));
  const userContent = isPause
    ? `待整理语音：${maskedText}${hotwordLine}`
    : (gate.isMultiPoint
      ? `请将以下多要点口述整理为以「- 」开头的精简要点列表（每条一行，去掉首先/其次/第一/第二等序数词）：\n${maskedText}${hotwordLine}`
      : `请整理以下语音口述：\n${maskedText}${hotwordLine}`);

  let rawResp = null;
  try {
    rawResp = await callLocalChat({
      model: modelId, temperature: 0, max_tokens: maxTokens, cache_prompt: true,
      chat_template_kwargs: { enable_thinking: false },
      messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userContent }],
    });
  } catch { rawResp = null; }

  const fallbackText = isPause ? tier1Text : deterministicSubmitStructure(tier1Text, { hotwords: safeHotwords, lockedSegments });
  if (!rawResp) {
    return meta({ text: fallbackText, summary: fallbackText, transcript: rawText, source: 'deterministic-fallback', tier: 'deterministic-fallback', degraded: true, guardrailTriggered: false, lockedPreserved: true });
  }
  const extracted = extractPlainOrLegacySummary(rawResp, maskedText);
  const restored = extracted ? restoreLockedTokens(extracted, tokens) : { ok: false, text: '' };
  if (!extracted || !restored.ok || (isPause && !isWithinPauseLengthGuardrail(tier1Text, restored.text))) {
    return meta({ text: fallbackText, summary: fallbackText, transcript: rawText, source: 'deterministic-fallback', tier: 'deterministic-fallback', degraded: true, guardrailTriggered: true, lockedPreserved: true });
  }
  const guarded = applyLcsContentGuardrail(tier1Text, restored.text, { hotwords: safeHotwords, allowSelfCorrection: gate.hasSelfCorrection });
  let finalText = stripSingleShortSentencePeriod(guarded.text) || fallbackText;
  // 若多要点模式模型未输出 `- ` 列表，则对模型已纠偏结果做确定性分条兜底
  if (!isPause && gate.isMultiPoint && !/(?:^|\n)-\s+/.test(finalText)) {
    const bulleted = deterministicSubmitStructure(finalText, { hotwords: safeHotwords, lockedSegments });
    if (/(?:^|\n)-\s+/.test(bulleted)) finalText = bulleted;
  }
  const fullyReverted = guarded.guardrailTriggered && finalText === tier1Text && fallbackText !== tier1Text;
  return meta({
    text: fullyReverted ? fallbackText : finalText, summary: fullyReverted ? fallbackText : finalText,
    transcript: rawText, source: 'local-llm', tier: 'tier3-llm', degraded: false, guardrailTriggered: guarded.guardrailTriggered, lockedPreserved: true,
  });
}

/** @param {any} entry @param {{ graceMs: number, setTimer: typeof setTimeout, clearTimer: typeof clearTimeout }} opts */
function terminatePolishEntry(entry, { graceMs, setTimer, clearTimer }) {
  if (!entry) return Promise.resolve(false);
  entry.stderrCap.markStopping();
  entry.stderrCap.detach();
  return terminateSidecarProcess(entry.proc, {
    graceMs, isExited: () => entry.exited, setTimer, clearTimer,
  }).finally(() => entry.untrack());
}

/** @param {Record<string, any>} ctx */
async function launchAndProbePolishProcess(ctx) {
  const { disk, allocatePort, spawnImpl, waitReadyImpl, isAborted, logger, setEntry, clearIfMatch, terminateEntry, subprocessSupervisor } = ctx;
  const port = await allocatePort();
  if (isAborted()) return null;
  const proc = spawnImpl(disk.binaryPath, [
    '-m', disk.modelPath, '--host', '127.0.0.1', '--port', String(port),
    '-c', '2048', '-ngl', '99', '--threads', '4', '--no-webui',
  ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  const untrackSidecar = trackSidecarProcess(proc);
  const supervised = subprocessSupervisor?.trackProcess?.(proc, { label: 'voice-local-polish', kind: 'voice-polish', scope: 'server' });
  const entry = {
    proc, port, exited: false,
    untrack: () => { untrackSidecar(); supervised?.untrack?.(); },
    stderrCap: attachLlamaStartupStderr(proc, { logger }),
  };
  setEntry(entry);
  proc.unref?.();
  const onProcDown = (/** @type {string} */ reason) => {
    entry.exited = true;
    entry.untrack();
    if (reason) entry.stderrCap.logFailure(reason);
    clearIfMatch(entry);
  };
  proc.once?.('exit', () => onProcDown(''));
  proc.once?.('error', () => onProcDown('启动失败'));
  if (isAborted()) {
    clearIfMatch(entry);
    await terminateEntry(entry);
    return null;
  }
  let healthy = false;
  try {
    healthy = Boolean(await waitReadyImpl(port, {
      timeoutMs: 15_000,
      shouldAbort: () => entry.exited || isAborted() || !ctx.isCurrentEntry(entry),
    }));
  } catch (err) {
    if (!isAborted()) entry.stderrCap.logFailure('健康检查异常');
    clearIfMatch(entry);
    await terminateEntry(entry);
    throw err;
  }
  if (!healthy || isAborted() || entry.exited) {
    if (!isAborted()) entry.stderrCap.logFailure('健康检查超时');
    clearIfMatch(entry);
    await terminateEntry(entry);
    return null;
  }
  entry.stderrCap.markReady();
  return entry;
}

/** @param {Record<string, any>} [opts] */
export function createLocalPolishManager({
  miyooHomeDir, manifest = LOCAL_POLISH_MANIFEST, manifestVersion = LOCAL_POLISH_MANIFEST_VERSION, modelId = LOCAL_POLISH_MODEL_ID,
  idleTimeoutMs = DEFAULT_POLISH_IDLE_MS, requestTimeoutMs = DEFAULT_POLISH_TIMEOUT_MS, downloadTimeoutMs = DOWNLOAD_TIMEOUT_MS,
  autoStartDownload = true, platform = process.platform, arch = process.arch, lookupAll,
  downloadRequestImpl = defaultPinnedHttpsStream, extractArchiveImpl = defaultExtractArchive, isAllowedHost = isAllowedPolishHost,
  allocatePort = defaultAllocatePort, spawnImpl = nodeSpawn, chatRequestImpl = defaultLoopbackChatRequest,
  remoteRequestImpl = defaultPinnedRequest, remoteTimeoutMs = undefined, subprocessSupervisor = null,
  waitReadyImpl = waitForPolishHealth, killGraceMs = SIDECAR_KILL_GRACE_MS,
  setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now, logger = console,
} = {}) {
  const totalBytes = manifest.reduce(/** @param {number} sum @param {any} item */ (sum, item) => sum + item.size, 0);
  const supported = platform === 'darwin' && arch === 'arm64';
  let state = 'not_installed';
  let downloadedBytes = 0;
  let lastError = '';
  /** @type {Promise<any> | null} */ let downloadPromise = null;
  /** @type {AbortController | null} */ let downloadAbort = null;
  /** @type {any} */ let childProc = null;
  /** @type {any} */ let childEntry = null;
  let childPort = 0;
  let stopEpoch = 0;
  let disposed = false;
  /** @type {Promise<any> | null} */ let startPromise = null;
  /** @type {any} */ let idleTimer = null;
  let lastActivityAt = 0;
  const versionDir = () => path.join(resolvePolishRootDir(miyooHomeDir), manifestVersion);
  /** @param {any} entry */
  const entryPath = entry => walkSafePath(resolvePolishRootDir(miyooHomeDir), [manifestVersion, ...entry.key.split('/')]);

  function inspectDisk() {
    let presentBytes = 0;
    let allReady = true;
    let modelPath = '';
    let binaryPath = '';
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
  const terminateEntry = (/** @type {any} */ entry) => terminatePolishEntry(entry, { graceMs: killGraceMs, setTimer, clearTimer });
  function shutdownProcess() {
    stopEpoch += 1; stopIdleTimer();
    const entry = childEntry, proc = childProc ?? entry?.proc ?? null;
    childProc = null; childEntry = null; childPort = 0;
    if (!proc) return false;
    if (entry) void terminateEntry(entry);
    else void terminateSidecarProcess(proc, { graceMs: killGraceMs, setTimer, clearTimer });
    return true;
  }

  function touchIdleTimer() {
    lastActivityAt = now();
    stopIdleTimer();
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
      running: Boolean(childProc), pid: childProc?.pid ?? null,
      idleTimeoutMs, error: downloadPromise ? '' : lastError,
    };
  }

  function startDownload() {
    if (!supported) {
      state = 'error';
      lastError = '当前平台暂不支持 Apple Silicon 本地顺句引擎';
      return { started: false, status: getStatus(), promise: Promise.resolve(getStatus()) };
    }
    if (downloadPromise) return { started: false, status: getStatus(), promise: downloadPromise };
    if (inspectDisk().allReady) {
      state = 'ready';
      downloadedBytes = totalBytes;
      return { started: false, status: getStatus(), promise: Promise.resolve(getStatus()) };
    }
    const controller = new AbortController();
    downloadAbort = controller;
    state = 'downloading';
    lastError = '';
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
            let ok = false;
            let lastErr = null;
            for (const url of entry.urls) {
              let fileBytes = 0;
              try {
                const stream = await openValidatedDownloadStream(url, { signal: controller.signal, timeoutMs: downloadTimeoutMs, lookupAll, requestImpl: downloadRequestImpl, isAllowedHost, validateUrl: validatePolishDownloadUrl, ErrorCls: VoicePolishError });
                await streamAndVerifyAsset({ responseStream: stream, targetPath, expectedSize: entry.size, expectedSha256: entry.sha256, signal: controller.signal, onBytes: /** @param {number} d */ d => { fileBytes += d; downloadedBytes = completed + fileBytes; }, ErrorCls: VoicePolishError });
                ok = true;
                break;
              } catch (err) {
                downloadedBytes = completed;
                lastErr = err;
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
          completed += entry.size;
          downloadedBytes = completed;
        }
        if (!inspectDisk().allReady) throw new VoicePolishError(500, 'POLISH_VERIFY_FAILED', '本地顺句引擎校验未通过');
        state = 'ready';
        downloadedBytes = totalBytes;
        downloadPromise = null;
        downloadAbort = null;
        return getStatus();
      } catch (err) {
        state = 'error';
        lastError = trimVoiceString(/** @type {any} */ (err)?.message) || '模型下载失败';
        downloadPromise = null;
        downloadAbort = null;
        return getStatus();
      } finally {
        downloadPromise = null;
        downloadAbort = null;
      }
    })();
    return { started: true, status: getStatus(), promise: downloadPromise };
  }

  async function ensureServerRunning() {
    if (!supported || disposed) return null;
    if (childProc && childPort > 0) { touchIdleTimer(); return { port: childPort }; }
    if (startPromise) return startPromise;
    const disk = inspectDisk();
    if (!disk.allReady) return null;
    const epochAtStart = stopEpoch;
    const isAborted = () => disposed || stopEpoch !== epochAtStart;
    startPromise = (async () => {
      try {
        const entry = await launchAndProbePolishProcess({
          disk, allocatePort, spawnImpl, waitReadyImpl, isAborted, logger, terminateEntry, subprocessSupervisor,
          setEntry: (/** @type {any} */ next) => { childEntry = next; },
          isCurrentEntry: (/** @type {any} */ target) => childEntry === target,
          clearIfMatch: (/** @type {any} */ target) => {
            if (childEntry === target) childEntry = null;
            if (childProc === target.proc) { childProc = null; childPort = 0; stopIdleTimer(); }
          },
        });
        if (!entry) return null;
        childProc = entry.proc;
        childPort = entry.port;
        touchIdleTimer();
        return { port: entry.port };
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

  /** @param {any} params */
  const polish = params => executePolishPipeline({
    now, getStatus, startDownload, autoStartDownload, supported,
    hasDownload: () => Boolean(downloadPromise), callLocalChat, modelId,
    lookupAll, remoteRequestImpl, remoteTimeoutMs, logger,
  }, params);

  return {
    getStatus, startDownload, ensureServerRunning, shutdownProcess, polish, versionDir,
    dispose: () => { disposed = true; downloadAbort?.abort(); shutdownProcess(); },
  };
}

/** @type {ReturnType<typeof createLocalPolishManager> | null} */
let defaultPolishManager = null;
function getDefaultPolishManager() {
  defaultPolishManager ??= createLocalPolishManager();
  return defaultPolishManager;
}

/** @param {any} request @param {any} response @param {Record<string, any>} [ctx] */
export async function handleVoicePolishRequest(request, response, ctx = {}) {
  const { origin = 'http://127.0.0.1:47631', verifyPageToken, isPublicReview = false, selfPort = null, subpath = null, manager = getDefaultPolishManager(), logger = console } = ctx;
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
