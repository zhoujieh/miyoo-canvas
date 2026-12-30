// @ts-check
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream, lstatSync, renameSync, rmSync } from 'node:fs';
import https from 'node:https';
import { resolveBrowserSttPinnedAddresses } from './voice-browser-stt.mjs';
import {
  DEFAULT_GEMINI_BASE_URL,
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENAI_TEXT_MODEL,
  DEFAULT_VOICE_MODEL,
  buildGeminiTargetUrl,
  isOpenAiCompatibleEndpoint,
  trimVoiceString,
} from './voice-config.mjs';
import { buildOpenAiChatTargetUrl } from './voice-endpoint-utils.mjs';
import {
  applyLcsContentGuardrail,
  selectTopHotwords,
  stripSingleShortSentencePeriod,
} from './voice-polish-rules.mjs';
import {
  defaultPinnedRequest,
  parseVoiceSummarizeResponse,
  scrubVoiceText,
  validateAndPinVoiceEndpoint,
} from './voice-summarize.mjs';

export const DEFAULT_REMOTE_POLISH_TIMEOUT_MS = 8_000;
const THINK_BLOCK_RE = /<think>[\s\S]*?<\/think>/gi;

/**
 * 从入站请求头提取本机个人语音 API 配置（仅本机模式调用，公网评审入口已物理 403）。
 * @param {Record<string, any>} headers
 */
export function extractCustomVoiceApiConfig(headers = {}) {
  const apiBaseUrl = trimVoiceString(headers['x-miyoo-voice-api-base-url']);
  const apiKey = trimVoiceString(headers['x-miyoo-voice-api-key']);
  const model = trimVoiceString(headers['x-miyoo-voice-model']);
  if (!apiBaseUrl && !apiKey) return null;
  return { apiBaseUrl, apiKey, model };
}

/** @param {string} rawText @param {'openai' | 'gemini'} protocol */
function extractRemoteChatText(rawText, protocol) {
  let outer;
  try { outer = JSON.parse(rawText); } catch { return ''; }
  if (protocol === 'openai') {
    const content = outer?.choices?.[0]?.message?.content;
    if (typeof content === 'string') return content;
    return Array.isArray(content) ? content.map(/** @param {any} p */ p => (typeof p?.text === 'string' ? p.text : '')).join('') : '';
  }
  const parts = outer?.candidates?.[0]?.content?.parts;
  return Array.isArray(parts) ? parts.map(/** @param {any} p */ p => (typeof p?.text === 'string' ? p.text : '')).join('') : '';
}

/** @param {unknown} raw */
const stripThinkAndFences = raw => String(raw || '')
  .replace(THINK_BLOCK_RE, '').replace(/^```(?:text|markdown)?\s*/i, '').replace(/\s*```$/i, '').trim();

/**
 * 通过个人/内网语音 API 执行停顿顺句或发送整理：
 * - 强制经 `validateAndPinVoiceEndpoint({ isCustom: true, selfPort, lookupAll })` 校验并固定 IP；
 * - 严禁 3xx 重定向、严禁回退服务端密钥、错误日志全量脱敏 apiKey；
 * - 失败或超时返回 null，由调用方无缝降级回本地 `qwen3-1.7b` / 确定性整理。
 * @param {Record<string, any>} params
 */
export async function requestRemoteCustomPolish({
  customApi,
  mode,
  text,
  rawText = '',
  hotwords = [],
  lockedSegments = [],
  pauseSystemPrompt,
  polishSystemPrompt = '',
  allowSelfCorrection = false,
  splitLockedSegments,
  restoreLockedTokens,
  isWithinPauseLengthGuardrail,
  selfPort = null,
  lookupAll = undefined,
  requestImpl = defaultPinnedRequest,
  timeoutMs = DEFAULT_REMOTE_POLISH_TIMEOUT_MS,
  logger = console,
}) {
  if (!customApi || (!customApi.apiBaseUrl && !customApi.apiKey)) return null;
  const secretsToRedact = customApi.apiKey ? [customApi.apiKey] : [];
  const rawModel = trimVoiceString(customApi.model);
  const rawBaseUrl = trimVoiceString(customApi.apiBaseUrl);
  const baseUrl = rawBaseUrl || (rawModel.toLowerCase().startsWith('gpt-') ? DEFAULT_OPENAI_BASE_URL : DEFAULT_GEMINI_BASE_URL);
  const openAiMode = isOpenAiCompatibleEndpoint(baseUrl, rawModel);
  const protocol = openAiMode ? 'openai' : 'gemini';
  const model = rawModel || (openAiMode ? DEFAULT_OPENAI_TEXT_MODEL : DEFAULT_VOICE_MODEL);
  const targetUrl = openAiMode ? buildOpenAiChatTargetUrl(baseUrl) : buildGeminiTargetUrl(baseUrl, model);

  let pinned;
  try {
    pinned = await validateAndPinVoiceEndpoint(targetUrl, { isCustom: true, selfPort, lookupAll });
  } catch (err) {
    logger?.error?.(`[miyoo-voice-polish] 个人 API 地址校验未通过: ${scrubVoiceText(/** @type {any} */ (err)?.message || 'invalid', secretsToRedact)}`);
    return null;
  }
  if (!customApi.apiKey && !pinned.isLocalInference && !pinned.isPrivateLan) return null;

  const isPause = mode === 'pause';
  const topHotwords = selectTopHotwords(text, hotwords, 12);
  const { maskedText, tokens } = splitLockedSegments(text, lockedSegments);
  const hotwordLine = topHotwords.length ? `\n热词：${topHotwords.join('、')}` : '';
  const systemPrompt = isPause ? pauseSystemPrompt : (polishSystemPrompt || pauseSystemPrompt);
  const userContent = isPause
    ? `待整理语音：${maskedText}${hotwordLine}`
    : `请整理以下语音口述：\n${maskedText}${hotwordLine}`;
  const maxTokens = isPause ? 220 : 384;
  const temperature = 0;

  const headers = openAiMode
    ? { 'Content-Type': 'application/json', ...(customApi.apiKey ? { Authorization: `Bearer ${customApi.apiKey}` } : {}) }
    : { 'Content-Type': 'application/json', ...(customApi.apiKey ? { 'x-goog-api-key': customApi.apiKey } : {}) };
  const body = openAiMode
    ? JSON.stringify({ model, temperature, max_tokens: maxTokens, messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userContent }] })
    : JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: 'user', parts: [{ text: userContent }] }],
      generationConfig: { maxOutputTokens: maxTokens, temperature },
    });

  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(new Error('timeout')), timeoutMs);
  timer?.unref?.();
  try {
    const upstream = await requestImpl({ ...pinned, headers, body, signal: abortController.signal });
    if (!upstream || upstream.status < 200 || upstream.status >= 300) {
      logger?.error?.(`[miyoo-voice-polish] 个人 API 返回异常 status=${upstream?.status ?? 0}`);
      return null;
    }
    const rawContent = stripThinkAndFences(extractRemoteChatText(String(upstream.text || ''), protocol));
    let candidate = rawContent;
    if (candidate.startsWith('{') && candidate.includes('"summary"')) {
      try {
        const parsed = parseVoiceSummarizeResponse(String(upstream.text || ''), protocol, { mode: 'text', fallbackTranscript: maskedText });
        if (parsed.status === 'ok' && parsed.summary) candidate = parsed.summary.trim();
      } catch { /* 纯文本兜底 */ }
    }
    const restored = restoreLockedTokens(candidate, tokens);
    if (!restored.ok) return null;
    if (isPause && !isWithinPauseLengthGuardrail(text, restored.text)) return null;
    const guarded = applyLcsContentGuardrail(text, restored.text, { hotwords, allowSelfCorrection });
    const finalText = stripSingleShortSentencePeriod(guarded.text);
    if (!finalText) return null;
    return {
      text: finalText,
      summary: finalText,
      transcript: rawText || text,
      source: 'custom-api',
      degraded: false,
      guardrailTriggered: guarded.guardrailTriggered,
      lockedPreserved: true,
    };
  } catch (err) {
    logger?.error?.(`[miyoo-voice-polish] 个人 API 调用失败: ${scrubVoiceText(/** @type {any} */ (err)?.message || 'error', secretsToRedact)}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 启动本地 llama-server 子进程并保留启动阶段尾行 stderr（上限 512B）。
 * @param {any} proc
 * @param {{ logger?: any, maxBytes?: number }} [opts]
 */
export function attachLlamaStartupStderr(proc, { logger = console, maxBytes = 512 } = {}) {
  let ready = false;
  /** @type {Buffer[]} */ let chunks = [];
  let bytes = 0;
  const onData = /** @param {any} chunk */ chunk => {
    if (ready || !chunk) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (!buf.length) return;
    chunks.push(buf);
    bytes += buf.length;
    while (bytes > maxBytes && chunks.length) {
      const over = bytes - maxBytes;
      const first = chunks[0];
      if (first.length <= over) { chunks.shift(); bytes -= first.length; }
      else { chunks[0] = first.subarray(over); bytes -= over; }
    }
  };
  const log = (/** @type {string} */ reason) => {
    if (!bytes) return;
    const msg = Buffer.concat(chunks, bytes).toString('utf8').replace(/\s+/g, ' ').trim();
    chunks = []; bytes = 0;
    if (msg) logger?.error?.(`[miyoo-voice-polish] ${reason} stderr: ${msg}`);
  };
  const detach = () => {
    chunks = []; bytes = 0;
    proc.stderr?.off?.('data', onData) ?? proc.stderr?.removeListener?.('data', onData);
    proc.stderr?.resume?.();
  };
  proc.stderr?.on?.('data', onData);
  proc.stderr?.resume?.();
  return {
    markReady() { ready = true; detach(); },
    logFailure(/** @type {string} */ reason) { if (!ready) log(reason); detach(); },
  };
}

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** @param {Record<string, any>} params @param {any} ErrorCls @returns {Promise<any>} */
export function defaultPinnedHttpsStream({ url, pinnedAddress, pinnedFamily, signal, timeoutMs }, ErrorCls) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: 'GET',
      headers: { 'User-Agent': 'MiYoo-Canvas/voice-local-polish', Accept: '*/*' },
      lookup: (_h, opts, cb) => (typeof opts === 'function' ? /** @type {any} */ (opts)(null, pinnedAddress, pinnedFamily)
        : opts?.all ? cb(null, [{ address: pinnedAddress, family: pinnedFamily }]) : cb(null, pinnedAddress, pinnedFamily)),
      servername: url.hostname,
      signal,
    }, resolve);
    req.setTimeout(timeoutMs, () => req.destroy(new ErrorCls(504, 'POLISH_DOWNLOAD_TIMEOUT', '下载超时')));
    req.on('error', reject);
    req.end();
  });
}

/** @param {string} initialUrl @param {Record<string, any>} opts */
export async function openValidatedDownloadStream(initialUrl, { signal, timeoutMs, lookupAll, requestImpl, isAllowedHost, validateUrl, ErrorCls }) {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (signal?.aborted) throw new ErrorCls(499, 'POLISH_DOWNLOAD_CANCELLED', '已取消下载');
    const target = validateUrl(currentUrl, { isAllowedHost });
    const [pinned] = await resolveBrowserSttPinnedAddresses(target, lookupAll);
    const res = await requestImpl({ url: target.parsed, pinnedAddress: pinned.address, pinnedFamily: pinned.family, signal, timeoutMs }, ErrorCls);
    const status = Number(res?.statusCode || 0);
    if (REDIRECT_STATUSES.has(status)) {
      const location = res.headers?.location;
      res.resume?.(); res.destroy?.();
      if (typeof location !== 'string' || !location.trim() || hop >= MAX_REDIRECTS) throw new ErrorCls(502, 'POLISH_BAD_REDIRECT', '下载重定向无效或超过上限');
      currentUrl = new URL(location.trim(), target.parsed).href;
      continue;
    }
    if (status !== 200) {
      res.resume?.(); res.destroy?.();
      throw new ErrorCls(502, 'POLISH_UPSTREAM_STATUS', `上游返回异常状态码 ${status}`);
    }
    return res;
  }
  throw new ErrorCls(502, 'POLISH_BAD_REDIRECT', '重定向次数超过上限');
}

/** @param {Record<string, any>} params */
export async function streamAndVerifyAsset({ responseStream, targetPath, expectedSize, expectedSha256, signal, onBytes, ErrorCls }) {
  const partPath = `${targetPath}.part.${randomBytes(6).toString('hex')}`;
  const hash = createHash('sha256');
  const writeStream = createWriteStream(partPath, { flags: 'wx', mode: 0o644 });
  let written = 0;
  try {
    await new Promise((resolve, reject) => {
      let settled = false; let ended = false;
      /** @param {any} err */
      const fail = err => {
        if (settled) return;
        settled = true; signal?.removeEventListener?.('abort', onAbort);
        responseStream.destroy?.(); writeStream.destroy(); reject(err);
      };
      const onAbort = () => fail(new ErrorCls(499, 'POLISH_DOWNLOAD_CANCELLED', '已取消下载'));
      if (signal?.aborted) return onAbort();
      signal?.addEventListener?.('abort', onAbort, { once: true });
      responseStream.on('error', fail);
      responseStream.on('close', () => { if (!settled && !ended) fail(new ErrorCls(502, 'POLISH_STREAM_CLOSED', '下载连接中断')); });
      writeStream.on('error', fail);
      responseStream.on('data', /** @param {any} chunk */ chunk => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        written += buf.length;
        if (written > expectedSize) return fail(new ErrorCls(502, 'POLISH_SIZE_EXCEEDED', '文件超出清单大小'));
        hash.update(buf); onBytes?.(buf.length);
        if (!writeStream.write(buf)) { responseStream.pause?.(); writeStream.once('drain', () => responseStream.resume?.()); }
      });
      responseStream.on('end', () => { ended = true; if (!settled) writeStream.end(); });
      writeStream.on('finish', () => { settled = true; signal?.removeEventListener?.('abort', onAbort); resolve(undefined); });
    });
    if (written !== expectedSize) throw new ErrorCls(502, 'POLISH_SIZE_MISMATCH', `文件体积不匹配（预期 ${expectedSize}，实际 ${written}）`);
    if (hash.digest('hex') !== expectedSha256) throw new ErrorCls(502, 'POLISH_SHA256_MISMATCH', '文件 SHA-256 校验失败');
    if (lstatSync(targetPath, { throwIfNoEntry: false })?.isSymbolicLink()) throw new ErrorCls(500, 'POLISH_SYMLINK_FORBIDDEN', '目标文件禁止符号链接');
    renameSync(partPath, targetPath);
  } catch (error) {
    try { writeStream.destroy(); } catch { /* 清理期忽略 */ }
    try { rmSync(partPath, { force: true }); } catch { /* 清理期忽略 */ }
    throw error;
  }
}
