// @ts-check
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MAX_TRANSCRIPT_LENGTH } from '../changes/edits-annotations.mjs';
import {
  DEFAULT_STT_MODEL,
  STT_MODEL_FILE_EXT_RE,
  VoiceSummarizeError,
  inferCliKind,
  isOfficialVoiceHost,
  isSafeAbsolutePath,
  isSafeSttLanguage,
  isSafeSttModelName,
  trimVoiceString,
} from './voice-config.mjs';

/** @type {Readonly<Record<string, string>>} */
const AUDIO_EXT_BY_MIME = Object.freeze({
  'audio/webm': 'webm',
  'audio/mp4': 'm4a',
  'audio/wav': 'wav',
  'audio/mpeg': 'mp3',
});
const UNSAFE_MULTIPART_HEADER_RE = /[\r\n"]/;
const UNSAFE_MULTIPART_VALUE_RE = /[\r\n]/;

/** @param {string} audioMime */
function extForAudioMime(audioMime) {
  return Object.hasOwn(AUDIO_EXT_BY_MIME, audioMime) ? AUDIO_EXT_BY_MIME[audioMime] : 'webm';
}

/**
 * 构造标准 Whisper 转写端点 URL，兼容带/不带 `/v1` 与 `/audio/transcriptions` 结尾。
 * @param {string} apiBaseUrl
 */
export function buildWhisperTargetUrl(apiBaseUrl) {
  const base = trimVoiceString(apiBaseUrl).replace(/\/+$/, '');
  if (!base) return '';
  if (/\/audio\/transcriptions$/i.test(base)) return base;
  let cleanPath = '';
  try {
    cleanPath = new URL(base).pathname.replace(/\/+$/, '');
  } catch {
    cleanPath = '';
  }
  if (/(?:^|\/)v1$/i.test(cleanPath)) {
    return `${base}/audio/transcriptions`;
  }
  return `${base}/v1/audio/transcriptions`;
}

/**
 * 手写轻量规范 `multipart/form-data` 载荷（零第三方依赖），包含音频文件与标准 Whisper 字段。
 */
/** @param {Record<string, any>} params */
export function buildMultipartFormData({
  audioBytes,
  audioMime = 'audio/webm',
  model = DEFAULT_STT_MODEL,
  responseFormat = 'json',
  language = 'zh',
  boundary = `----MiyooSttBoundary${randomBytes(12).toString('hex')}`,
}) {
  if (typeof boundary !== 'string' || !boundary || UNSAFE_MULTIPART_HEADER_RE.test(boundary)) {
    throw new VoiceSummarizeError(400, 'VOICE_STT_INVALID_INPUT', 'multipart boundary 无效');
  }
  if (typeof audioMime !== 'string' || !audioMime || UNSAFE_MULTIPART_HEADER_RE.test(audioMime)) {
    throw new VoiceSummarizeError(400, 'VOICE_STT_INVALID_INPUT', '音频 MIME 类型无效');
  }
  const ext = extForAudioMime(audioMime);
  const filename = `audio.${ext}`;
  /** @type {Buffer[]} */
  const chunks = [];
  /** @param {string} text */
  const pushText = text => chunks.push(Buffer.from(text, 'utf8'));
  /** @param {string} name @param {unknown} rawValue */
  const pushField = (name, rawValue) => {
    const value = trimVoiceString(rawValue);
    if (!value) return;
    if (UNSAFE_MULTIPART_VALUE_RE.test(value)) {
      throw new VoiceSummarizeError(400, 'VOICE_STT_INVALID_INPUT', `转写请求参数 ${name} 包含非法换行符`);
    }
    pushText(`--${boundary}\r\n`);
    pushText(`Content-Disposition: form-data; name="${name}"\r\n\r\n`);
    pushText(`${value}\r\n`);
  };

  pushText(`--${boundary}\r\n`);
  pushText(`Content-Disposition: form-data; name="file"; filename="${filename}"\r\n`);
  pushText(`Content-Type: ${audioMime}\r\n\r\n`);
  chunks.push(Buffer.isBuffer(audioBytes) ? audioBytes : Buffer.from(audioBytes));
  pushText('\r\n');

  pushField('model', trimVoiceString(model) || DEFAULT_STT_MODEL);
  pushField('response_format', trimVoiceString(responseFormat) || 'json');
  pushField('language', trimVoiceString(language));
  pushText(`--${boundary}--\r\n`);

  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat(chunks),
  };
}

/**
 * 调用标准 Whisper HTTP 转写接口（`POST <base>/audio/transcriptions`）：
 * - 复用 `validateAndPin`（强制拦 selfPort / userinfo / 非法协议，物理禁 3xx 重定向）；
 * - 严禁使用浏览器传入的任何 STT 头，仅使用服务端解析配置；
 * - STT Key 全量加入脱敏集合，错误日志先脱敏再截断。
 */
/** @param {Record<string, any>} params */
export async function transcribeViaHttpWhisper({
  sttConfig,
  audioBytes,
  audioMime,
  selfPort = null,
  lookupAll = undefined,
  validateAndPin,
  requestImpl,
  signal,
  secretsToRedact = [],
  scrubText = /** @param {string} text @param {any} [_secrets] */ (text, _secrets) => String(text || ''),
  logger = console,
  language = 'zh',
}) {
  const targetUrl = buildWhisperTargetUrl(sttConfig?.apiBaseUrl);
  if (!targetUrl) {
    throw new VoiceSummarizeError(503, 'VOICE_STT_NOT_CONFIGURED', '未配置语音转写服务地址');
  }
  const pinned = await validateAndPin(targetUrl, {
    isCustom: false,
    selfPort,
    lookupAll,
  });
  const apiKey = trimVoiceString(sttConfig?.apiKey);
  const allowNoKey = Boolean(sttConfig?.allowNoKey) && !isOfficialVoiceHost(targetUrl);
  if (!apiKey && !pinned.isLocalInference && !allowNoKey) {
    throw new VoiceSummarizeError(503, 'VOICE_STT_NOT_CONFIGURED', '未配置语音转写服务凭据');
  }

  const { contentType, body } = buildMultipartFormData({
    audioBytes,
    audioMime,
    model: sttConfig?.model || DEFAULT_STT_MODEL,
    language,
  });
  const headers = {
    'Content-Type': contentType,
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
  };

  const upstream = await requestImpl({
    ...pinned,
    headers,
    body,
    signal,
  });

  if (upstream.status < 200 || upstream.status >= 300) {
    const safeDetail = scrubText(String(upstream.text || '').slice(0, 4096), secretsToRedact).slice(0, 300);
    logger?.error?.(`[miyoo-voice-stt] HTTP 转写返回异常 status=${upstream.status} detail=${safeDetail}`);
    throw new VoiceSummarizeError(502, 'VOICE_STT_FAILED', `语音转写服务返回异常（HTTP ${upstream.status}）`);
  }

  let parsed;
  try {
    parsed = JSON.parse(upstream.text);
  } catch {
    throw new VoiceSummarizeError(502, 'VOICE_STT_PARSE_ERROR', '语音转写服务返回非合法 JSON');
  }
  const text = typeof parsed?.text === 'string'
    ? parsed.text.trim().slice(0, MAX_TRANSCRIPT_LENGTH)
    : '';
  return { text };
}

/**
 * 强杀安全 `execFile` Promise 封装：
 * - 不将 `signal` 透传给 Node `execFile`（避免 Node 对 AbortSignal 默认仅发 SIGTERM 且未等退出即 reject）；
 * - 监听外层 `signal` 的 `abort` 事件，立即发送 `killSignal`（默认 `SIGKILL`）并销毁 stdio；
 * - 仅在子进程触发 `close`（或启动期 `error`）后才 settle，保证 `rm(tmpDir)` 与并发信号量释放无竞态。
 */
/** @param {string} file @param {string[]} args @param {Record<string, any>} [options] */
export function defaultExecFilePromise(file, args, options = {}) {
  const { signal, killSignal = 'SIGKILL', ...execOpts } = options || {};
  if (signal?.aborted) {
    throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
  }
  return new Promise((resolve, reject) => {
    let aborted = false;
    let settled = false;
    const child = execFile(file, args, { ...execOpts, shell: false, killSignal }, (error, stdout, stderr) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      if (aborted) {
        reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' }));
        return;
      }
      if (error) {
        reject(Object.assign(error, { stdout, stderr }));
      } else {
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    });

    const onAbort = () => {
      aborted = true;
      try { child.kill(killSignal); } catch { /* 进程已退出时忽略 */ }
      try { child.stdout?.destroy(); } catch { /* 清理忽略 */ }
      try { child.stderr?.destroy(); } catch { /* 清理忽略 */ }
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
  });
}

/** @param {any} sttConfig @param {{ inputPath: string, tmpDir: string, language?: string }} opts */
function buildLocalCliInvocation(sttConfig, { inputPath, tmpDir, language = 'zh' }) {
  const cliPath = trimVoiceString(sttConfig?.cliPath);
  if (!isSafeAbsolutePath(cliPath)) {
    throw new VoiceSummarizeError(503, 'VOICE_STT_NOT_CONFIGURED', '本地语音转写工具路径无效');
  }
  const detectedKind = inferCliKind(cliPath);
  const cliKind = sttConfig?.cliKind || detectedKind;
  if (!detectedKind || (cliKind !== 'whisper-cli' && cliKind !== 'mlx_whisper' && cliKind !== 'whisper')) {
    throw new VoiceSummarizeError(503, 'VOICE_STT_NOT_CONFIGURED', '本地语音转写工具不在允许白名单内');
  }
  const lang = trimVoiceString(language) || 'zh';
  if (!isSafeSttLanguage(lang)) {
    throw new VoiceSummarizeError(503, 'VOICE_STT_NOT_CONFIGURED', '本地语音转写语言参数无效');
  }
  const model = trimVoiceString(sttConfig?.model);
  if (model && !isSafeSttModelName(model)) {
    throw new VoiceSummarizeError(503, 'VOICE_STT_NOT_CONFIGURED', '本地语音转写模型名无效');
  }

  if (cliKind === 'whisper-cli') {
    const modelPath = trimVoiceString(sttConfig?.modelPath);
    if (!isSafeAbsolutePath(modelPath) || modelPath.includes('..') || !STT_MODEL_FILE_EXT_RE.test(modelPath)) {
      throw new VoiceSummarizeError(503, 'VOICE_STT_NOT_CONFIGURED', '本地语音转写模型路径无效');
    }
    const outputBase = path.join(tmpDir, 'out');
    return {
      cliPath,
      args: ['-m', modelPath, '-f', inputPath, '-l', lang, '-nt', '-otxt', '-of', outputBase],
      outputFile: `${outputBase}.txt`,
    };
  }
  if (cliKind === 'mlx_whisper') {
    const args = [inputPath, '--output-format', 'txt', '--output-dir', tmpDir, '--language', lang];
    if (model && model !== DEFAULT_STT_MODEL) args.push('--model', model);
    return {
      cliPath,
      args,
      outputFile: path.join(tmpDir, 'input.txt'),
    };
  }
  // OpenAI Python whisper CLI
  const args = [inputPath, '--output_format', 'txt', '--output_dir', tmpDir, '--language', lang];
  if (model && model !== DEFAULT_STT_MODEL) args.push('--model', model);
  return {
    cliPath,
    args,
    outputFile: path.join(tmpDir, 'input.txt'),
  };
}

/**
 * 调用本机离线 Whisper CLI（whisper-cli / mlx_whisper / whisper）：
 * - 严禁使用 shell，强制 `execFile(..., { shell: false })` 参数数组，并对路径/可执行名/模型/语言做纵深白名单校验；
 * - 独立 `0700` 临时目录写入音频并读取输出，finally 100% 在子进程彻底退出后强制清理；
 * - 非 WAV 输入且 `needsWav` 为真时返回 422 `VOICE_AUDIO_NEEDS_WAV` 通知前端自动转 WAV 重试；
 * - 绑定 AbortSignal 与 timeoutMs，超时/断连立即 `SIGKILL` 并等待子进程退出。
 */
/** @param {Record<string, any>} params */
export async function transcribeViaLocalCli({
  sttConfig,
  audioBytes,
  audioMime,
  timeoutMs = 45_000,
  signal,
  execFileImpl = defaultExecFilePromise,
  secretsToRedact = [],
  scrubText = /** @param {string} text @param {any} [_secrets] */ (text, _secrets) => String(text || ''),
  logger = console,
  language = 'zh',
}) {
  if (sttConfig?.needsWav !== false && audioMime !== 'audio/wav') {
    throw new VoiceSummarizeError(422, 'VOICE_AUDIO_NEEDS_WAV', '需要 WAV 音频格式以进行本地转写');
  }
  if (!sttConfig?.cliPath) {
    throw new VoiceSummarizeError(503, 'VOICE_STT_NOT_CONFIGURED', '未找到可用的本地语音转写工具');
  }
  // 在创建临时目录前先做参数纵深校验
  buildLocalCliInvocation(sttConfig, { inputPath: '/tmp/probe.wav', tmpDir: '/tmp', language });

  if (signal?.aborted) {
    if (signal.reason instanceof VoiceSummarizeError) throw signal.reason;
    throw new VoiceSummarizeError(499, 'VOICE_ABORTED', '语音转写请求已取消');
  }

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'miyoo-stt-'));
  try {
    await chmod(tmpDir, 0o700);
    const ext = extForAudioMime(audioMime);
    const inputPath = path.join(tmpDir, `input.${ext}`);
    await writeFile(inputPath, audioBytes, { mode: 0o600 });

    const { cliPath, args, outputFile } = buildLocalCliInvocation(sttConfig, { inputPath, tmpDir, language });
    let stdout = '';
    try {
      const result = await execFileImpl(cliPath, args, {
        shell: false,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        signal,
        maxBuffer: 4 * 1024 * 1024,
        cwd: tmpDir,
      });
      stdout = String(result?.stdout || '');
    } catch (error) {
      const err = /** @type {any} */ (error);
      if (signal?.aborted) {
        if (signal.reason instanceof VoiceSummarizeError) throw signal.reason;
        throw new VoiceSummarizeError(499, 'VOICE_ABORTED', '语音转写请求已取消');
      }
      if (err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
        throw new VoiceSummarizeError(499, 'VOICE_ABORTED', '语音转写请求已取消');
      }
      if (err?.killed || err?.signal === 'SIGTERM' || err?.signal === 'SIGKILL') {
        throw new VoiceSummarizeError(504, 'VOICE_STT_TIMEOUT', '本地语音转写超时');
      }
      const safeErr = scrubText(String(err?.stderr || err?.message || '未知错误').slice(0, 4096), secretsToRedact).slice(0, 300);
      logger?.error?.(`[miyoo-voice-stt] 本地转写执行失败: ${safeErr}`);
      throw new VoiceSummarizeError(502, 'VOICE_STT_FAILED', '本地语音转写失败');
    }

    let rawText = '';
    try {
      rawText = await readFile(outputFile, 'utf8');
    } catch (readErr) {
      if (/** @type {any} */ (readErr)?.code !== 'ENOENT') throw readErr;
      // 输出文本文件未生成时降级读取 stdout
      rawText = stdout;
    }
    const text = String(rawText || '').trim().slice(0, MAX_TRANSCRIPT_LENGTH);
    return { text };
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

/**
 * 统一服务端 STT 调度入口：根据 `sttConfig.transport` 分发到 HTTP Whisper 或本机离线 CLI。
 * @param {any} options
 */
export async function transcribeVoiceAudio(options) {
  const { sttConfig } = options;
  if (!sttConfig?.configured) {
    throw new VoiceSummarizeError(503, 'VOICE_STT_NOT_CONFIGURED', '未配置语音转写服务');
  }
  if (sttConfig.transport === 'http') {
    return await transcribeViaHttpWhisper(options);
  }
  if (sttConfig.transport === 'cli') {
    return await transcribeViaLocalCli(options);
  }
  throw new VoiceSummarizeError(503, 'VOICE_STT_NOT_CONFIGURED', '未配置语音转写服务');
}
