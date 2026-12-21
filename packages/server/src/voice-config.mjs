import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { miyooHome } from './project-location.mjs';

export const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_VOICE_MODEL = 'gemini-2.5-flash';
export const DEFAULT_OPENAI_VOICE_MODEL = 'gpt-4o-mini-audio-preview';

const MAX_LOCAL_VOICE_CONFIG_BYTES = 64 * 1024;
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
    return {
      apiBaseUrl: trimVoiceString(parsed.apiBaseUrl),
      apiKey: trimVoiceString(parsed.apiKey),
      model: trimVoiceString(parsed.model),
      allowNoKey: isTruthyFlag(parsed.allowNoKey),
    };
  } catch {
    // 配置文件不存在或 JSON 损坏时静默降级，不阻断画布启动
    return null;
  }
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
 * 脱敏下发给前端 `/api/canvas` runtime 的语音能力状态（绝不下发任何 URL/IP/Key/模型名/路径）。
 */
export function getServerVoiceRuntimeInfo({
  env = process.env,
  miyooHomeDir,
  serverMode = 'local',
} = {}) {
  const cfg = resolveServerVoiceConfig({ env, miyooHomeDir, serverMode });
  return {
    voiceSummarizeEnabled: cfg.configured,
    voiceSummarizeSource: cfg.source,
    voiceSummarizeProtocol: cfg.configured ? cfg.protocol : null,
  };
}

export function isServerVoiceSummarizeConfigured(env = process.env, options = {}) {
  return resolveServerVoiceConfig({ env, ...options }).configured;
}
