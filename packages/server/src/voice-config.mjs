import { accessSync, constants as fsConstants, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { miyooHome } from './project-location.mjs';

export const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_VOICE_MODEL = 'gemini-2.5-flash';
export const DEFAULT_OPENAI_VOICE_MODEL = 'gpt-4o-mini-audio-preview';
export const DEFAULT_STT_MODEL = 'whisper-1';
export const DEFAULT_MLX_WHISPER_MODEL = 'mlx-community/whisper-small-mlx';

export class VoiceSummarizeError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const MAX_LOCAL_VOICE_CONFIG_BYTES = 64 * 1024;
const LOCAL_CLI_CACHE_TTL_MS = 15_000;
const EXTRA_CLI_BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'];
const HOMEBREW_WHISPER_SHARE_DIRS = [
  '/opt/homebrew/share/whisper-cpp',
  '/usr/local/share/whisper-cpp',
  '/opt/homebrew/share/whisper.cpp',
  '/usr/local/share/whisper.cpp',
];
const localCliCache = new Map();
export const LOCAL_INFERENCE_HOSTS = new Set(['127.0.0.1', 'localhost']);
const OFFICIAL_VOICE_HOSTS = new Set(['generativelanguage.googleapis.com', 'api.openai.com']);

export function trimVoiceString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isTruthyFlag(value) {
  if (value === true) return true;
  const normalized = trimVoiceString(value).toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

export function isVoicePreferStt(env = process.env) {
  return isTruthyFlag(env?.MIYOO_VOICE_PREFER_STT);
}

export function clearLocalSttCache() {
  localCliCache.clear();
}

function parseVoiceUrlHostname(rawUrl) {
  const trimmed = trimVoiceString(rawUrl);
  if (!trimmed) return '';
  try {
    const host = new URL(trimmed).hostname.toLowerCase();
    const unbracketed = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
    return unbracketed.replace(/\.+$/, '');
  } catch {
    return '';
  }
}

export function isLocalInferenceUrl(rawUrl) {
  return LOCAL_INFERENCE_HOSTS.has(parseVoiceUrlHostname(rawUrl));
}

export function isOfficialVoiceHost(rawUrl) {
  const host = parseVoiceUrlHostname(rawUrl);
  return !host || OFFICIAL_VOICE_HOSTS.has(host);
}

export function isOpenAiCompatibleEndpoint(apiBaseUrl, model = '') {
  const raw = String(apiBaseUrl || '').trim().toLowerCase();
  if (!raw) return false;
  if (raw.includes('/chat/completions') || raw.includes('api.openai.com')) return true;
  if (raw.includes('generativelanguage.googleapis.com') || raw.includes('/models/') || raw.includes(':generatecontent')) {
    return false;
  }
  const normalizedModel = String(model || '').trim().toLowerCase();
  if (normalizedModel.startsWith('gemini')) return false;
  return true;
}

export function buildGeminiTargetUrl(apiBaseUrl, model) {
  const base = String(apiBaseUrl || '').trim().replace(/\/+$/, '');
  if (base.includes(':generateContent')) return base;
  if (/\/models\/[^/]+$/i.test(base)) return `${base}:generateContent`;
  let cleanPath = '';
  try {
    cleanPath = new URL(base).pathname.replace(/\/+$/, '');
  } catch {
    cleanPath = '';
  }
  if (/(?:^|\/)v1(?:beta)?$/i.test(cleanPath)) {
    return `${base}/models/${encodeURIComponent(model)}:generateContent`;
  }
  return `${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
}

function resolveVoiceHomeDir({ env = process.env, miyooHomeDir } = {}) {
  if (typeof miyooHomeDir === 'string' && miyooHomeDir.trim()) {
    return path.resolve(miyooHomeDir.trim());
  }
  if (typeof env?.MIYOO_HOME === 'string' && env.MIYOO_HOME.trim()) {
    return path.resolve(env.MIYOO_HOME.trim());
  }
  if (env === process.env) {
    return miyooHome();
  }
  return null;
}

function readLocalVoiceConfig({ env = process.env, miyooHomeDir } = {}) {
  const homeDir = resolveVoiceHomeDir({ env, miyooHomeDir });
  if (!homeDir) return null;
  const filePath = path.join(homeDir, 'voice.json');
  try {
    const stat = lstatSync(filePath, { throwIfNoEntry: false });
    // 仅允许普通文件，拒绝符号链接防路径劫持，并限制配置文件体积
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_LOCAL_VOICE_CONFIG_BYTES) {
      return null;
    }
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rawStt = parsed.stt && typeof parsed.stt === 'object' && !Array.isArray(parsed.stt)
      ? {
        apiBaseUrl: trimVoiceString(parsed.stt.apiBaseUrl),
        apiKey: trimVoiceString(parsed.stt.apiKey),
        model: trimVoiceString(parsed.stt.model),
        allowNoKey: isTruthyFlag(parsed.stt.allowNoKey),
        modelPath: trimVoiceString(parsed.stt.modelPath),
        cliPath: trimVoiceString(parsed.stt.cliPath),
      }
      : null;
    return {
      apiBaseUrl: trimVoiceString(parsed.apiBaseUrl),
      apiKey: trimVoiceString(parsed.apiKey),
      model: trimVoiceString(parsed.model),
      allowNoKey: isTruthyFlag(parsed.allowNoKey),
      stt: rawStt,
    };
  } catch {
    // 配置文件不存在或 JSON 损坏时静默降级，不阻断画布启动
    return null;
  }
}

function isExecutableFile(candidate) {
  const filePath = trimVoiceString(candidate);
  if (!filePath) return false;
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return false;
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    // 探测本机可执行文件，不存在或无权限时静默跳过
    return false;
  }
}

function isReadableFile(candidate) {
  const filePath = trimVoiceString(candidate);
  if (!filePath) return false;
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return false;
    accessSync(filePath, fsConstants.R_OK);
    return true;
  } catch {
    // 探测本机模型文件，不存在或不可读时静默跳过
    return false;
  }
}

function findExecutableInPath(binName, env = process.env) {
  const pathDirs = trimVoiceString(env?.PATH)
    .split(path.delimiter)
    .map(dir => dir.trim())
    .filter(Boolean);
  const searchDirs = [...new Set([...pathDirs, ...EXTRA_CLI_BIN_DIRS])];
  for (const dir of searchDirs) {
    const candidate = path.join(dir, binName);
    if (isExecutableFile(candidate)) return candidate;
  }
  return '';
}

function findGgmlModelInDir(dirPath) {
  const dir = trimVoiceString(dirPath);
  if (!dir) return '';
  try {
    const entries = readdirSync(dir)
      .filter(name => /^ggml-.+\.bin$/i.test(name))
      .sort();
    for (const name of entries) {
      const candidate = path.join(dir, name);
      if (isReadableFile(candidate)) return candidate;
    }
  } catch {
    // 模型目录不存在或不可读时静默跳过
  }
  return '';
}

function findWhisperCppModelPath({ env, homeDir, localStt, cliPath }) {
  const envModelPath = trimVoiceString(env?.MIYOO_STT_MODEL_PATH);
  if (envModelPath && isReadableFile(envModelPath)) return envModelPath;

  const cfgModelPath = trimVoiceString(localStt?.modelPath);
  if (cfgModelPath && isReadableFile(cfgModelPath)) return cfgModelPath;

  if (homeDir) {
    const homeModel = findGgmlModelInDir(path.join(homeDir, 'models'));
    if (homeModel) return homeModel;
  }

  const shareDirs = [];
  if (cliPath) {
    const binDir = path.dirname(cliPath);
    shareDirs.push(
      path.resolve(binDir, '../share/whisper-cpp'),
      path.resolve(binDir, '../share/whisper.cpp'),
    );
  }
  shareDirs.push(...HOMEBREW_WHISPER_SHARE_DIRS);
  for (const dir of [...new Set(shareDirs)]) {
    const found = findGgmlModelInDir(dir);
    if (found) return found;
  }
  return '';
}

function inferCliKind(cliPath) {
  const base = path.basename(cliPath).toLowerCase();
  if (base.includes('mlx_whisper') || base.includes('mlx-whisper')) return 'mlx_whisper';
  if (base === 'whisper') return 'whisper';
  return 'whisper-cli';
}

function detectLocalWhisperCli({ env = process.env, homeDir = null, localStt = null } = {}) {
  const cacheKey = JSON.stringify([
    trimVoiceString(env?.PATH),
    trimVoiceString(env?.MIYOO_STT_MODEL_PATH),
    trimVoiceString(env?.MIYOO_STT_MODEL),
    homeDir || '',
    localStt?.cliPath || '',
    localStt?.modelPath || '',
    localStt?.model || '',
  ]);
  const cached = localCliCache.get(cacheKey);
  if (cached && Date.now() - cached.at < LOCAL_CLI_CACHE_TTL_MS) {
    return cached.value;
  }

  const resolveCli = () => {
    const envModel = trimVoiceString(env?.MIYOO_STT_MODEL);
    const preferredModel = envModel || trimVoiceString(localStt?.model);

    // 若 voice.json 显式指定了 cliPath，优先探测该路径
    if (localStt?.cliPath && isExecutableFile(localStt.cliPath)) {
      const cliKind = inferCliKind(localStt.cliPath);
      if (cliKind === 'whisper-cli') {
        const modelPath = findWhisperCppModelPath({ env, homeDir, localStt, cliPath: localStt.cliPath });
        if (modelPath) return { cliKind, cliPath: localStt.cliPath, modelPath, model: '', needsWav: true };
      } else {
        const model = preferredModel && preferredModel !== DEFAULT_STT_MODEL
          ? preferredModel
          : (cliKind === 'mlx_whisper' ? DEFAULT_MLX_WHISPER_MODEL : '');
        return { cliKind, cliPath: localStt.cliPath, modelPath: '', model, needsWav: true };
      }
    }

    // 1. whisper-cli (whisper-cpp)：需同时存在可执行文件与可读 ggml 模型文件
    const whisperCppBin = findExecutableInPath('whisper-cli', env);
    if (whisperCppBin) {
      const modelPath = findWhisperCppModelPath({ env, homeDir, localStt, cliPath: whisperCppBin });
      if (modelPath) {
        return { cliKind: 'whisper-cli', cliPath: whisperCppBin, modelPath, model: '', needsWav: true };
      }
    }

    // 2. mlx_whisper
    const mlxBin = findExecutableInPath('mlx_whisper', env);
    if (mlxBin) {
      const model = preferredModel && preferredModel !== DEFAULT_STT_MODEL
        ? preferredModel
        : DEFAULT_MLX_WHISPER_MODEL;
      return { cliKind: 'mlx_whisper', cliPath: mlxBin, modelPath: '', model, needsWav: true };
    }

    // 3. OpenAI Python whisper CLI
    const pyWhisperBin = findExecutableInPath('whisper', env);
    if (pyWhisperBin) {
      const model = preferredModel && preferredModel !== DEFAULT_STT_MODEL ? preferredModel : '';
      return { cliKind: 'whisper', cliPath: pyWhisperBin, modelPath: '', model, needsWav: true };
    }

    return null;
  };

  const value = resolveCli();
  localCliCache.set(cacheKey, { at: Date.now(), value });
  return value;
}

/**
 * 服务端多级语音 API 自动发现（只读，Key 永不下发客户端）：
 * 1. 专用语音环境变量（全模式：local 与 public-review 均生效）；
 * 2. GEMINI_API_KEY / GOOGLE_API_KEY (+ GOOGLE_GEMINI_BASE_URL) -> OPENAI_API_KEY (+ OPENAI_BASE_URL)（仅 local 模式）；
 * 3. <MIYOO_HOME>/voice.json（仅 local 模式，拒绝符号链接）；
 * 4. 均未配置 -> source: 'none'。
 */
export function resolveServerVoiceConfig({
  env = process.env,
  miyooHomeDir,
  serverMode = 'local',
} = {}) {
  const isPublicReview = serverMode === 'public-review';
  const voiceKey = trimVoiceString(env?.MIYOO_VOICE_API_KEY);
  const voiceBaseUrl = trimVoiceString(env?.MIYOO_VOICE_API_BASE_URL);
  const voiceModel = trimVoiceString(env?.MIYOO_VOICE_MODEL);
  const voiceAllowNoKey = isTruthyFlag(env?.MIYOO_VOICE_ALLOW_NO_KEY);

  // 1. 专用环境变量（全模式）
  const voiceCanSkipKey = Boolean(voiceBaseUrl)
    && !isOfficialVoiceHost(voiceBaseUrl)
    && (voiceAllowNoKey || isLocalInferenceUrl(voiceBaseUrl));
  if (voiceKey || voiceCanSkipKey) {
    const apiBaseUrl = voiceBaseUrl || DEFAULT_GEMINI_BASE_URL;
    const protocol = isOpenAiCompatibleEndpoint(apiBaseUrl, voiceModel || DEFAULT_VOICE_MODEL) ? 'openai' : 'gemini';
    const model = voiceModel || (protocol === 'openai' ? DEFAULT_OPENAI_VOICE_MODEL : DEFAULT_VOICE_MODEL);
    return {
      configured: true,
      source: 'env-voice',
      protocol,
      apiBaseUrl,
      apiKey: voiceKey,
      model,
      allowNoKey: !voiceKey && voiceCanSkipKey,
    };
  }

  // 2. 本机标准通用 AI 环境变量（公网模式物理不读取）
  if (!isPublicReview) {
    const geminiKey = trimVoiceString(env?.GEMINI_API_KEY) || trimVoiceString(env?.GOOGLE_API_KEY);
    if (geminiKey) {
      const apiBaseUrl = trimVoiceString(env?.GOOGLE_GEMINI_BASE_URL) || DEFAULT_GEMINI_BASE_URL;
      const protocol = apiBaseUrl.toLowerCase().includes('/chat/completions') ? 'openai' : 'gemini';
      const model = voiceModel || (protocol === 'openai' ? DEFAULT_OPENAI_VOICE_MODEL : DEFAULT_VOICE_MODEL);
      return {
        configured: true,
        source: 'env-gemini',
        protocol,
        apiBaseUrl,
        apiKey: geminiKey,
        model,
        allowNoKey: false,
      };
    }

    const openaiKey = trimVoiceString(env?.OPENAI_API_KEY);
    if (openaiKey) {
      const apiBaseUrl = trimVoiceString(env?.OPENAI_BASE_URL) || DEFAULT_OPENAI_BASE_URL;
      const model = voiceModel || DEFAULT_OPENAI_VOICE_MODEL;
      return {
        configured: true,
        source: 'env-openai',
        protocol: 'openai',
        apiBaseUrl,
        apiKey: openaiKey,
        model,
        allowNoKey: false,
      };
    }

    // 3. 本机用户配置文件 <MIYOO_HOME>/voice.json（公网模式物理不读取）
    const localCfg = readLocalVoiceConfig({ env, miyooHomeDir });
    if (localCfg) {
      const localCanSkipKey = Boolean(localCfg.apiBaseUrl)
        && !isOfficialVoiceHost(localCfg.apiBaseUrl)
        && (localCfg.allowNoKey || isLocalInferenceUrl(localCfg.apiBaseUrl));
      if (localCfg.apiKey || localCanSkipKey) {
        const apiBaseUrl = localCfg.apiBaseUrl || DEFAULT_GEMINI_BASE_URL;
        const modelHint = localCfg.model || voiceModel || DEFAULT_VOICE_MODEL;
        const protocol = isOpenAiCompatibleEndpoint(apiBaseUrl, modelHint) ? 'openai' : 'gemini';
        const model = localCfg.model || voiceModel || (protocol === 'openai' ? DEFAULT_OPENAI_VOICE_MODEL : DEFAULT_VOICE_MODEL);
        return {
          configured: true,
          source: 'local-config',
          protocol,
          apiBaseUrl,
          apiKey: localCfg.apiKey,
          model,
          allowNoKey: !localCfg.apiKey && localCanSkipKey,
        };
      }
    }
  }

  return {
    configured: false,
    source: 'none',
    protocol: null,
    apiBaseUrl: DEFAULT_GEMINI_BASE_URL,
    apiKey: '',
    model: voiceModel || DEFAULT_VOICE_MODEL,
    allowNoKey: false,
  };
}

/**
 * 服务端 3 级独立 STT 自动发现（只读，Key 与本机路径永不下发客户端）：
 * 1. 标准 Whisper HTTP 环境变量（全模式：local 与 public-review 均生效）；
 * 2. 本机 <MIYOO_HOME>/voice.json 的 stt 字段（仅 local 模式，公网模式物理不读取）；
 * 3. 本机离线 Whisper CLI 自动发现（whisper-cli -> mlx_whisper -> whisper，仅 local 模式，公网模式物理禁用）；
 * 4. 均未配置 -> source: 'none'。
 */
export function resolveServerSttConfig({
  env = process.env,
  miyooHomeDir,
  serverMode = 'local',
  detectLocalCli = undefined,
} = {}) {
  const isPublicReview = serverMode === 'public-review';
  const sttBaseUrl = trimVoiceString(env?.MIYOO_STT_API_BASE_URL);
  const sttKey = trimVoiceString(env?.MIYOO_STT_API_KEY);
  const sttModel = trimVoiceString(env?.MIYOO_STT_MODEL) || DEFAULT_STT_MODEL;
  const sttAllowNoKey = isTruthyFlag(env?.MIYOO_STT_ALLOW_NO_KEY);

  // 1. 标准 Whisper HTTP 环境变量（本机与公网均支持）
  const sttCanSkipKey = Boolean(sttBaseUrl)
    && !isOfficialVoiceHost(sttBaseUrl)
    && (sttAllowNoKey || isLocalInferenceUrl(sttBaseUrl));
  if (sttKey || sttCanSkipKey) {
    return {
      configured: true,
      source: 'env-stt',
      transport: 'http',
      apiBaseUrl: sttBaseUrl || DEFAULT_OPENAI_BASE_URL,
      apiKey: sttKey,
      model: sttModel,
      allowNoKey: !sttKey && sttCanSkipKey,
      cliKind: null,
      cliPath: '',
      modelPath: '',
      needsWav: false,
    };
  }

  // 2 & 3. 本机配置文件与离线 Whisper CLI（公网模式物理不读取、物理禁用）
  if (!isPublicReview) {
    const localCfg = readLocalVoiceConfig({ env, miyooHomeDir });
    const localStt = localCfg?.stt ?? null;
    if (localStt) {
      const localCanSkipKey = Boolean(localStt.apiBaseUrl)
        && !isOfficialVoiceHost(localStt.apiBaseUrl)
        && (localStt.allowNoKey || isLocalInferenceUrl(localStt.apiBaseUrl));
      if (localStt.apiKey || localCanSkipKey) {
        return {
          configured: true,
          source: 'local-config-stt',
          transport: 'http',
          apiBaseUrl: localStt.apiBaseUrl || DEFAULT_OPENAI_BASE_URL,
          apiKey: localStt.apiKey,
          model: localStt.model || sttModel,
          allowNoKey: !localStt.apiKey && localCanSkipKey,
          cliKind: null,
          cliPath: '',
          modelPath: '',
          needsWav: false,
        };
      }
    }

    const homeDir = resolveVoiceHomeDir({ env, miyooHomeDir });
    const detected = typeof detectLocalCli === 'function'
      ? detectLocalCli({ env, homeDir, localStt })
      : detectLocalWhisperCli({ env, homeDir, localStt });
    if (detected && detected.cliPath) {
      return {
        configured: true,
        source: 'local-whisper',
        transport: 'cli',
        apiBaseUrl: '',
        apiKey: '',
        model: trimVoiceString(detected.model),
        allowNoKey: false,
        cliKind: detected.cliKind || inferCliKind(detected.cliPath),
        cliPath: detected.cliPath,
        modelPath: trimVoiceString(detected.modelPath),
        needsWav: detected.needsWav !== false,
      };
    }
  }

  return {
    configured: false,
    source: 'none',
    transport: null,
    apiBaseUrl: '',
    apiKey: '',
    model: '',
    allowNoKey: false,
    cliKind: null,
    cliPath: '',
    modelPath: '',
    needsWav: false,
  };
}

/**
 * 脱敏下发给前端 `/api/canvas` runtime 的语音能力状态（绝不下发任何 URL/IP/Key/模型名/路径）。
 */
export function getServerVoiceRuntimeInfo({
  env = process.env,
  miyooHomeDir,
  serverMode = 'local',
  detectLocalCli = undefined,
} = {}) {
  const cfg = resolveServerVoiceConfig({ env, miyooHomeDir, serverMode });
  const stt = resolveServerSttConfig({ env, miyooHomeDir, serverMode, detectLocalCli });
  return {
    voiceSummarizeEnabled: cfg.configured,
    voiceSummarizeSource: cfg.source,
    voiceSummarizeProtocol: cfg.configured ? cfg.protocol : null,
    voiceSttSource: stt.source,
    voiceSttNeedsWav: Boolean(stt.configured && stt.needsWav),
  };
}

export function isServerVoiceSummarizeConfigured(env = process.env, options = {}) {
  return resolveServerVoiceConfig({ env, ...options }).configured;
}
