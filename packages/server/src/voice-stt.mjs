import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MAX_TRANSCRIPT_LENGTH } from './edits-annotations.mjs';
import { DEFAULT_STT_MODEL, VoiceSummarizeError, trimVoiceString } from './voice-config.mjs';

const AUDIO_EXT_BY_MIME = Object.freeze({
  'audio/webm': 'webm',
  'audio/mp4': 'm4a',
  'audio/wav': 'wav',
  'audio/mpeg': 'mp3',
});

/**
 * 构造标准 Whisper 转写端点 URL，兼容带/不带 `/v1` 与 `/audio/transcriptions` 结尾。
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
export function buildMultipartFormData({
  audioBytes,
  audioMime = 'audio/webm',
  model = DEFAULT_STT_MODEL,
  responseFormat = 'json',
  language = 'zh',
  boundary = `----MiyooSttBoundary${randomBytes(12).toString('hex')}`,
}) {
  const ext = AUDIO_EXT_BY_MIME[audioMime] || 'webm';
  const filename = `audio.${ext}`;
  const chunks = [];
  const pushText = text => chunks.push(Buffer.from(text, 'utf8'));
  const pushField = (name, value) => {
    if (!value) return;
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
 * - STT Key 全量加入脱敏集合。
 */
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
  scrubText = text => String(text || ''),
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
  if (!apiKey && !pinned.isLocalInference && !sttConfig?.allowNoKey) {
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
    const safeDetail = scrubText(String(upstream.text || '').slice(0, 300), secretsToRedact);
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

function defaultExecFilePromise(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      } else {
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    });
  });
}

function buildLocalCliInvocation(sttConfig, { inputPath, tmpDir, language = 'zh' }) {
  const cliKind = sttConfig.cliKind;
  const lang = trimVoiceString(language) || 'zh';
  const model = trimVoiceString(sttConfig.model);

  if (cliKind === 'whisper-cli') {
    const outputBase = path.join(tmpDir, 'out');
    return {
      args: ['-m', sttConfig.modelPath, '-f', inputPath, '-l', lang, '-nt', '-otxt', '-of', outputBase],
      outputFile: `${outputBase}.txt`,
    };
  }
  if (cliKind === 'mlx_whisper') {
    const args = [inputPath, '--output-format', 'txt', '--output-dir', tmpDir, '--language', lang];
    if (model && model !== DEFAULT_STT_MODEL) args.push('--model', model);
    return {
      args,
      outputFile: path.join(tmpDir, 'input.txt'),
    };
  }
  // OpenAI Python whisper CLI
  const args = [inputPath, '--output_format', 'txt', '--output_dir', tmpDir, '--language', lang];
  if (model && model !== DEFAULT_STT_MODEL) args.push('--model', model);
  return {
    args,
    outputFile: path.join(tmpDir, 'input.txt'),
  };
}

/**
 * 调用本机离线 Whisper CLI（whisper-cli / mlx_whisper / whisper）：
 * - 严禁使用 shell，强制 `execFile(..., { shell: false })` 参数数组；
 * - 独立 `0700` 临时目录写入音频并读取输出，finally 100% 强制清理；
 * - 非 WAV 输入且 `needsWav` 为真时返回 422 `VOICE_AUDIO_NEEDS_WAV` 通知前端自动转 WAV 重试；
 * - 绑定 AbortSignal 与 timeoutMs，超时/断连立即终止子进程。
 */
export async function transcribeViaLocalCli({
  sttConfig,
  audioBytes,
  audioMime,
  timeoutMs = 45_000,
  signal,
  execFileImpl = defaultExecFilePromise,
  secretsToRedact = [],
  scrubText = text => String(text || ''),
  logger = console,
  language = 'zh',
}) {
  if (sttConfig?.needsWav !== false && audioMime !== 'audio/wav') {
    throw new VoiceSummarizeError(422, 'VOICE_AUDIO_NEEDS_WAV', '需要 WAV 音频格式以进行本地转写');
  }
  if (!sttConfig?.cliPath) {
    throw new VoiceSummarizeError(503, 'VOICE_STT_NOT_CONFIGURED', '未找到可用的本地语音转写工具');
  }
  if (signal?.aborted) {
    if (signal.reason instanceof VoiceSummarizeError) throw signal.reason;
    throw new VoiceSummarizeError(499, 'VOICE_ABORTED', '语音转写请求已取消');
  }

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'miyoo-stt-'));
  try {
    await chmod(tmpDir, 0o700);
    const ext = AUDIO_EXT_BY_MIME[audioMime] || 'wav';
    const inputPath = path.join(tmpDir, `input.${ext}`);
    await writeFile(inputPath, audioBytes, { mode: 0o600 });

    const { args, outputFile } = buildLocalCliInvocation(sttConfig, { inputPath, tmpDir, language });
    let stdout = '';
    try {
      const result = await execFileImpl(sttConfig.cliPath, args, {
        shell: false,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        signal,
        maxBuffer: 4 * 1024 * 1024,
        cwd: tmpDir,
      });
      stdout = String(result?.stdout || '');
    } catch (error) {
      if (signal?.aborted) {
        if (signal.reason instanceof VoiceSummarizeError) throw signal.reason;
        throw new VoiceSummarizeError(499, 'VOICE_ABORTED', '语音转写请求已取消');
      }
      if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
        throw new VoiceSummarizeError(499, 'VOICE_ABORTED', '语音转写请求已取消');
      }
      if (error?.killed || error?.signal === 'SIGTERM' || error?.signal === 'SIGKILL') {
        throw new VoiceSummarizeError(504, 'VOICE_STT_TIMEOUT', '本地语音转写超时');
      }
      const safeErr = scrubText(error?.stderr || error?.message || '未知错误', secretsToRedact);
      logger?.error?.(`[miyoo-voice-stt] 本地转写执行失败: ${safeErr.slice(0, 300)}`);
      throw new VoiceSummarizeError(502, 'VOICE_STT_FAILED', '本地语音转写失败');
    }

    let rawText = '';
    try {
      rawText = await readFile(outputFile, 'utf8');
    } catch (readErr) {
      if (readErr?.code !== 'ENOENT') throw readErr;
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
