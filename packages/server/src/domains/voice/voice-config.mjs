// @ts-check
import { accessSync, constants as fsConstants, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { miyooHome } from '../kernel/project-location.mjs';

export const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_VOICE_MODEL = 'gemini-2.5-flash';
export const DEFAULT_OPENAI_VOICE_MODEL = 'gpt-4o-mini-audio-preview', DEFAULT_OPENAI_TEXT_MODEL = 'gpt-4o-mini';
export const DEFAULT_STT_MODEL = 'whisper-1';
export const DEFAULT_MLX_WHISPER_MODEL = 'mlx-community/whisper-small-mlx';

export const DEFAULT_VOICE_SYSTEM_PROMPT = [
  '你是 UI/UX 设计评审助手，请直接听取音频并输出严格 JSON，绝不输出 Markdown 代码块或任何前后缀说明。',
  'JSON 字段顺序固定为：{"status":"ok"|"empty"|"no_audio","summary":"...","transcript":"..."}（summary 必须排在 transcript 之前）。',
  '提炼规则：',
  '1. 短话直出：单人 1-2 句明确指令，只去口水词并补全标点，尽量保留原话输出到 summary。',
  '2. 长聊取拍板：多人讨论或长段口述自动过滤寒暄、重复和被推翻方案，只保留最终拍板的修改要点（面向研发/AI 可执行，保留界面元素、文案、数值；多点用精简短句列表）。',
  '3. 零脑补、零套话：未提及细节绝不编造；若有未定稿分歧，仅在末尾补 1 句「待确认：…」；严禁「好的，总结如下」「核心观点如下」等客套前后缀。',
  '4. 静音/无效拦截：全段静音、纯噪音或完全无有效修改意见时，返回 {"status":"empty","summary":"","transcript":""}。',
  '5. 无音频识别：仅在请求既未附带可听取的音频内容、也未提供逐字稿文本时，必须返回 {"status":"no_audio","summary":"","transcript":""}，与静音/无有效修改意见的 empty 严格区分。',
  '6. transcript 填写忠实整理的原始逐字稿（不超过 10000 字）。',
].join('\n');

export const DEFAULT_VOICE_TEXT_SYSTEM_PROMPT = [
  '你是 UI/UX 设计评审助手，请根据用户口述的语音逐字稿提炼修改要点并输出严格 JSON，绝不输出 Markdown 代码块或任何前后缀说明。',
  'JSON 字段顺序固定为：{"status":"ok"|"empty","summary":"...","transcript":"..."}（summary 必须排在 transcript 之前）。',
  '提炼规则：',
  '1. 短话直出：单人 1-2 句明确指令，只去口水词并补全标点，尽量保留原话输出到 summary。',
  '2. 长聊取拍板：多人讨论或长段口述自动过滤寒暄、重复和被推翻方案，只保留最终拍板的修改要点（面向研发/AI 可执行，保留界面元素、文案、数值；多点用精简短句列表）。',
  '3. 零脑补、零套话：未提及细节绝不编造；若逐字稿中存在明显语音识别同音错字（如界面术语、控件名或排版词），结合 UI/UX 评审语境自然纠偏后再提炼；若有未定稿分歧，仅在末尾补 1 句「待确认：…」；严禁「好的，总结如下」「核心观点如下」等客套前后缀。',
  '4. 无效拦截：逐字稿为空、纯无意义拟声词或完全无有效修改意见时，返回 {"status":"empty","summary":"","transcript":""}。',
  '5. transcript 填写忠实整理的原始逐字稿（不超过 10000 字）。',
].join('\n');

export class VoiceSummarizeError extends Error {
  /** @param {number} status @param {string} code @param {string} message */
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const CLI_BASENAME_RE = /^(?:whisper-cli|mlx[_-]whisper|whisper)(?:\.exe)?$/i;
const STT_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const STT_LANGUAGE_RE = /^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{2,8})?$/;
export const STT_MODEL_FILE_EXT_RE = /\.(?:bin|gguf)$/i;

/** @param {unknown} candidate @returns {candidate is string} */
export function isSafeAbsolutePath(candidate) {
  return typeof candidate === 'string'
    && candidate.length > 0
    && !candidate.includes('\0')
    && path.isAbsolute(candidate);
}

/** @param {unknown} model */
export function isSafeSttModelName(model) {
  const normalized = trimVoiceString(model);
  return Boolean(normalized) && STT_MODEL_RE.test(normalized) && !normalized.includes('..');
}

/** @param {unknown} language */
export function isSafeSttLanguage(language) {
  const normalized = trimVoiceString(language);
  return Boolean(normalized) && STT_LANGUAGE_RE.test(normalized);
}

/** @param {unknown} cliPath */
export function inferCliKind(cliPath) {
  if (!isSafeAbsolutePath(cliPath)) return null;
  const base = path.basename(cliPath);
  if (!CLI_BASENAME_RE.test(base)) return null;
  const lower = base.toLowerCase();
  if (lower.startsWith('mlx_whisper') || lower.startsWith('mlx-whisper')) return 'mlx_whisper';
  if (lower === 'whisper' || lower === 'whisper.exe') return 'whisper';
  return 'whisper-cli';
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

/** @param {unknown} value @returns {string} */
export function trimVoiceString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {unknown} value */
function isTruthyFlag(value) {
  if (value === true) return true;
  const normalized = trimVoiceString(value).toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

/** @param {Record<string, any>} [env] */
export function isVoicePreferStt(env = process.env) {
  return isTruthyFlag(env?.MIYOO_VOICE_PREFER_STT);
}

export function clearLocalSttCache() {
  localCliCache.clear();
}

/** @param {unknown} rawUrl */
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

/** @param {unknown} rawUrl */
export function isLocalInferenceUrl(rawUrl) {
  return LOCAL_INFERENCE_HOSTS.has(parseVoiceUrlHostname(rawUrl));
}

/** @param {unknown} rawUrl */
export function isOfficialVoiceHost(rawUrl) {
  const host = parseVoiceUrlHostname(rawUrl);
  return !host || OFFICIAL_VOICE_HOSTS.has(host);
}

/** @param {unknown} apiBaseUrl @param {string} [model] */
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

/** @param {string} apiBaseUrl @param {string} model */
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

/** @param {{ env?: Record<string, any>, miyooHomeDir?: string | null }} [opts] */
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

/** @param {{ env?: Record<string, any>, miyooHomeDir?: string | null }} [opts] */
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

/** @param {unknown} candidate */
function resolveExecutableFile(candidate) {
  const filePath = trimVoiceString(candidate);
  if (!isSafeAbsolutePath(filePath) || !inferCliKind(filePath)) return '';
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return '';
    accessSync(filePath, fsConstants.X_OK);
    const real = realpathSync(filePath);
    // 允许 Homebrew 软链指向 Cellar，但解析后的真实可执行名仍须在白名单内
    if (!inferCliKind(real)) return '';
    return real;
  } catch {
    // 探测本机可执行文件，不存在或无权限时静默跳过
    return '';
  }
}

/** @param {unknown} candidate @param {{ rejectSymlink?: boolean }} [opts] */
function resolveModelFile(candidate, { rejectSymlink = true } = {}) {
  const filePath = trimVoiceString(candidate);
  if (!isSafeAbsolutePath(filePath) || !STT_MODEL_FILE_EXT_RE.test(filePath)) return '';
  try {
    if (rejectSymlink) {
      const lstat = lstatSync(filePath, { throwIfNoEntry: false });
      if (!lstat || lstat.isSymbolicLink() || !lstat.isFile()) return '';
    } else {
      const stat = statSync(filePath);
      if (!stat.isFile()) return '';
    }
    accessSync(filePath, fsConstants.R_OK);
    return realpathSync(filePath);
  } catch {
    // 探测本机模型文件，不存在或不可读时静默跳过
    return '';
  }
}

/** @param {string} binName @param {Record<string, any>} [env] */
function findExecutableInPath(binName, env = process.env) {
  const pathDirs = trimVoiceString(env?.PATH)
    .split(path.delimiter)
    .map(dir => dir.trim())
    .filter(Boolean);
  const searchDirs = [...new Set([...pathDirs, ...EXTRA_CLI_BIN_DIRS])];
  for (const dir of searchDirs) {
    const candidate = path.join(dir, binName);
    const resolved = resolveExecutableFile(candidate);
    if (resolved) return resolved;
  }
  return '';
}

/** @param {unknown} dirPath @param {{ rejectSymlink?: boolean }} [opts] */
function findGgmlModelInDir(dirPath, { rejectSymlink = true } = {}) {
  const dir = trimVoiceString(dirPath);
  if (!dir) return '';
  try {
    const entries = readdirSync(dir)
      .filter(name => /^ggml-.+\.(?:bin|gguf)$/i.test(name))
      .sort();
    for (const name of entries) {
      const candidate = path.join(dir, name);
      const resolved = resolveModelFile(candidate, { rejectSymlink });
      if (resolved) return resolved;
    }
  } catch {
    // 模型目录不存在或不可读时静默跳过
  }
  return '';
}

/** @param {{ env?: Record<string, any>, homeDir?: string | null, localStt?: any, cliPath?: string }} params */
function findWhisperCppModelPath({ env, homeDir, localStt, cliPath }) {
  const envModelPath = trimVoiceString(env?.MIYOO_STT_MODEL_PATH);
  if (envModelPath) {
    const resolved = resolveModelFile(envModelPath, { rejectSymlink: true });
    if (resolved) return resolved;
    // 显式指定了无效/相对/软链路径时拒绝静默回退
    return '';
  }

  const cfgModelPath = trimVoiceString(localStt?.modelPath);
  if (cfgModelPath) {
    const resolved = resolveModelFile(cfgModelPath, { rejectSymlink: true });
    if (resolved) return resolved;
    return '';
  }

  if (homeDir) {
    const homeModel = findGgmlModelInDir(path.join(homeDir, 'models'), { rejectSymlink: true });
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
    const found = findGgmlModelInDir(dir, { rejectSymlink: false });
    if (found) return found;
  }
  return '';
}

/** @param {{ env?: Record<string, any>, homeDir?: string | null, localStt?: any }} [params] */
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
    if (preferredModel && !isSafeSttModelName(preferredModel)) return null;

    // 若 voice.json 显式指定了 cliPath，仅允许绝对路径且白名单可执行名
    if (localStt?.cliPath) {
      const resolvedCli = resolveExecutableFile(localStt.cliPath);
      if (!resolvedCli) return null;
      const cliKind = inferCliKind(resolvedCli);
      if (!cliKind) return null;
      if (cliKind === 'whisper-cli') {
        const modelPath = findWhisperCppModelPath({ env, homeDir, localStt, cliPath: resolvedCli });
        if (modelPath) return { cliKind, cliPath: resolvedCli, modelPath, model: '', needsWav: true };
        return null;
      }
      const model = preferredModel && preferredModel !== DEFAULT_STT_MODEL
        ? preferredModel
        : (cliKind === 'mlx_whisper' ? DEFAULT_MLX_WHISPER_MODEL : '');
      return { cliKind, cliPath: resolvedCli, modelPath: '', model, needsWav: true };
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
/** @param {{ env?: Record<string, any>, miyooHomeDir?: string | null, serverMode?: string }} [params] */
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
/** @param {{ env?: Record<string, any>, miyooHomeDir?: string | null, serverMode?: string, detectLocalCli?: any }} [params] */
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
    if (detected && isSafeAbsolutePath(detected.cliPath)) {
      const cliKind = detected.cliKind || inferCliKind(detected.cliPath);
      const model = trimVoiceString(detected.model);
      if (cliKind && (!model || isSafeSttModelName(model))) {
        return {
          configured: true,
          source: 'local-whisper',
          transport: 'cli',
          apiBaseUrl: '',
          apiKey: '',
          model,
          allowNoKey: false,
          cliKind,
          cliPath: detected.cliPath,
          modelPath: trimVoiceString(detected.modelPath),
          needsWav: detected.needsWav !== false,
        };
      }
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
/** @param {{ env?: Record<string, any>, miyooHomeDir?: string | null, serverMode?: string, detectLocalCli?: any }} [params] */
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

/** @param {Record<string, any>} [env] @param {Record<string, any>} [options] */
export function isServerVoiceSummarizeConfigured(env = process.env, options = {}) {
  return resolveServerVoiceConfig({ env, ...options }).configured;
}
