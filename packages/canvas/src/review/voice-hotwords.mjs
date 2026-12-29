// @ts-check
/**
 * 画布动态语音热词提取与清洗纯工具（零 Node/DOM 依赖）。
 *
 * 从当前场景、可见画板、选中元素文案与活跃 Bot/会话名称中提取去重、脱敏、
 * 长度受控的热词列表，并合并精简 UI/设计/画布专业术语词表，用于压低本地小模型
 * 停顿顺句 prompt 体积与推理延迟。
 */

export const VOICE_HOTWORD_LIMITS = Object.freeze({
  maxCount: 64,
  maxChars: 360,
  maxTermLength: 24,
  minTermLength: 2,
});

export const CURATED_VOICE_HOTWORDS = Object.freeze([
  'Orca',
  'MiYoo',
  'Hover',
  'Tab',
  'Bot',
  'Padding',
  'Margin',
  'Flex',
  'Grid',
  'Gap',
  'Focus',
  'Active',
  'Disabled',
  'Modal',
  'Drawer',
  'Popover',
  'Tooltip',
  'Badge',
  'Chip',
  'Toast',
  'Avatar',
  'Button',
  'Input',
  'Dropdown',
  'Header',
  'Footer',
  'Sidebar',
  'Canvas',
  'Pin',
  'Token',
  'Layout',
  'Border',
  'Shadow',
  'Radius',
  'Dark Mode',
  'Light Mode',
  '画板',
  '胶囊',
  '留白',
  '圆角',
  '对齐',
  '会话',
  '批注',
  '场景',
  '预览',
  '按钮',
  '弹窗',
  '抽屉',
  '气泡',
  '角标',
  '头像',
  '图标',
  '描边',
  '阴影',
  '字号',
  '字重',
  '行高',
  '间距',
  '居中',
  '左对齐',
  '右对齐',
  '导航栏',
  '侧边栏',
  '输入框',
  '下拉框',
  '滚动条',
  '骨架屏',
  '热区',
  '透明度',
  '层级',
  '深色模式',
  '浅色模式',
]);

const CONTROL_AND_ZERO_WIDTH_RE = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\ufeff]/g;
const EDGE_PUNCT_RE = /^[\s"'`“”‘’()[\]{}（）【】<>《》，。、；：！？,.;:!?~`·—–\-_+=|\\/*@#$%^&]+|[\s"'`“”‘’()[\]{}（）【】<>《》，。、；：！？,.;:!?~`·—–\-_+=|\\/*@#$%^&]+$/g;
const URL_SCHEME_RE = /(?:^|[\s"'`])(?:https?|ftp|file|data|blob|ws|wss):\/\//i;
const PATH_LIKE_RE = /(?:^\/(?:Users|home|var|tmp|private|etc|opt|root|Volumes|usr|bin|lib|mnt|srv)\b|~\/|\.\.?\/|[A-Za-z]:\\|\/[\w.-]+\/[\w.-]+|\\[\w.-]+\\)/i;
const SLASH_TOKEN_RE = /[\\/]/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const IP_V4_RE = /^(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?$/;
const KNOWN_SECRET_PREFIX_RE = /^(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.)/;
const CREDENTIAL_KV_RE = /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|session[_-]?secret|password|passwd|cookie|set-cookie|authorization|bearer|basic|token|secret)\s*[:=]/i;
const OPAQUE_SECRET_RE = /^(?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Za-z])[A-Za-z0-9+/_-]{16,}$/;
const LONG_HEX_RE = /^[0-9a-f]{16,}$/i;
const PURE_NUMBER_RE = /^\d+(?:[.,:%]\d*)*$/;
const PHONE_RE = /^\+?\d{7,15}$/;
const URL_BODY = String.raw`[^\s，。、；：！？（）()【】[\]{}“”‘’"'<>《》]+`;
const EMBEDDED_UNSAFE_RE = new RegExp(
  `(?:(?:https?|ftp|file|data|blob|ws|wss):\\/\\/${URL_BODY}|(?:^|[\\s"'\\x60(（])(?:\\/(?:Users|home|var|tmp|private|etc|opt|root|Volumes|usr|bin|lib|mnt|srv)\\/${URL_BODY}|~\\/${URL_BODY}|\\.\\.?\\/${URL_BODY}|[A-Za-z]:\\\\${URL_BODY})|[^\\s@，。、；：！？]+@[^\\s@，。、；：！？]+\\.[^\\s@，。、；：！？]+|(?:\\d{1,3}\\.){3}\\d{1,3}(?::\\d{1,5})?|(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{10,}\\.${URL_BODY})|\\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|session[_-]?secret|password|passwd|cookie|token|secret)\\s*[:=]${URL_BODY})`,
  'gi',
);
const TOKEN_SPLIT_RE = /[\n\r\t，。、；：！？,.;:!?（）()【】[\]{}“”‘’"'<>《》|/\\]+/;
const MIXED_SCRIPT_BOUNDARY_RE = /(?<=[A-Za-z0-9])(?=[\u4e00-\u9fff])|(?<=[\u4e00-\u9fff])(?=[A-Za-z0-9])/;
const VALID_TERM_CHAR_RE = /[A-Za-z\u4e00-\u9fff]/;

function charCount(/** @type {any} */ text) {
  return [...text].length;
}

/**
 * 判断候选词是否包含路径、URL、邮箱、IP、密钥/令牌或长随机凭据。
 */
export function isSensitiveOrPathToken(/** @type {any} */ raw) {
  if (typeof raw !== 'string') return true;
  const trimmed = raw.replace(CONTROL_AND_ZERO_WIDTH_RE, '').trim();
  if (!trimmed) return true;
  if (URL_SCHEME_RE.test(trimmed)) return true;
  if (PATH_LIKE_RE.test(trimmed) || SLASH_TOKEN_RE.test(trimmed)) return true;
  if (EMAIL_RE.test(trimmed) || IP_V4_RE.test(trimmed)) return true;
  if (KNOWN_SECRET_PREFIX_RE.test(trimmed)) return true;
  if (CREDENTIAL_KV_RE.test(trimmed)) return true;
  if (trimmed.includes('?') && trimmed.includes('=')) return true;
  const compact = trimmed.replace(/\s+/g, '');
  if (OPAQUE_SECRET_RE.test(compact) || LONG_HEX_RE.test(compact)) return true;
  if (PHONE_RE.test(compact)) return true;
  return false;
}

/**
 * 清洗单个候选热词；命中敏感/路径特征或超出长度边界时返回空串。
 */
export function sanitizeHotwordTerm(/** @type {any} */ raw, /** @type {any} */ {
  minTermLength = VOICE_HOTWORD_LIMITS.minTermLength,
  maxTermLength = VOICE_HOTWORD_LIMITS.maxTermLength,
} = {}) {
  if (typeof raw !== 'string') return '';
  const cleanedRaw = raw.replace(CONTROL_AND_ZERO_WIDTH_RE, ' ').trim();
  if (!cleanedRaw || isSensitiveOrPathToken(cleanedRaw)) return '';

  const normalized = cleanedRaw
    .replace(/\s+/g, ' ')
    .replace(EDGE_PUNCT_RE, '')
    .trim();
  if (!normalized || isSensitiveOrPathToken(normalized)) return '';
  if (PURE_NUMBER_RE.test(normalized) || !VALID_TERM_CHAR_RE.test(normalized)) return '';

  const len = charCount(normalized);
  if (len < minTermLength || len > maxTermLength) return '';
  return normalized;
}

function splitSelectedElementText(/** @type {any} */ raw, /** @type {any} */ options) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const results = [];
  // 先剥离混在正文中的 URL/路径/邮箱/IP/凭据，避免按标点切分后残留片段
  const scrubbed = raw
    .replace(CONTROL_AND_ZERO_WIDTH_RE, ' ')
    .replace(EMBEDDED_UNSAFE_RE, ' ');
  const segments = scrubbed.split(TOKEN_SPLIT_RE);
  for (const segment of segments) {
    const trimmed = segment.trim();
    if (!trimmed || isSensitiveOrPathToken(trimmed)) continue;
    const direct = sanitizeHotwordTerm(trimmed, options);
    if (direct && charCount(direct) <= 12) {
      results.push(direct);
      continue;
    }
    // 较长选中文本按空白与中英边界拆为短词，避免整段句子挤占热词预算
    const words = trimmed
      .split(/\s+/)
      .flatMap(piece => piece.split(MIXED_SCRIPT_BOUNDARY_RE));
    for (const word of words) {
      const term = sanitizeHotwordTerm(word, options);
      if (term) results.push(term);
    }
  }
  return results;
}

function toStringList(/** @type {any} */ value) {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.filter(item => typeof item === 'string');
  return [];
}

function collectCandidateGroups(/** @type {any} */ context = {}, /** @type {any} */ termOptions = {}) {
  const groups = [
    toStringList(context.botNames),
    toStringList(context.activeBotNames),
    toStringList(context.sessionNames),
    toStringList(context.activeSessionNames),
    toStringList(context.sceneTitle),
    toStringList(context.visibleBoardTitles),
    toStringList(context.boardTitles),
    [
      ...toStringList(context.selectedText),
      ...toStringList(context.selectedElementText),
      ...toStringList(context.selectedTexts),
    ].flatMap(entry => splitSelectedElementText(entry, termOptions)),
    toStringList(context.extraHotwords),
  ];
  return groups;
}

/**
 * 从当前画布上下文提取去重、脱敏且数量/总字符数受控的动态热词数组。
 * 动态画布专有名词优先保留，剩余预算填充精简 UI/画布术语词表。
 */
export function extractVoiceHotwords(/** @type {any} */ context = {}, /** @type {any} */ options = {}) {
  const maxCount = Number.isInteger(options.maxCount) && options.maxCount > 0
    ? options.maxCount
    : VOICE_HOTWORD_LIMITS.maxCount;
  const maxChars = Number.isInteger(options.maxChars) && options.maxChars > 0
    ? options.maxChars
    : VOICE_HOTWORD_LIMITS.maxChars;
  const minTermLength = Number.isInteger(options.minTermLength) && options.minTermLength > 0
    ? options.minTermLength
    : VOICE_HOTWORD_LIMITS.minTermLength;
  const maxTermLength = Number.isInteger(options.maxTermLength) && options.maxTermLength >= minTermLength
    ? options.maxTermLength
    : VOICE_HOTWORD_LIMITS.maxTermLength;
  const includeCurated = options.includeCurated !== false;
  const termOptions = { minTermLength, maxTermLength };

  const seen = new Set();
  const out = /** @type {any[]} */ ([]);
  let usedChars = 0;

  const tryPush = (/** @type {any} */ raw) => {
    if (out.length >= maxCount) return false;
    const term = sanitizeHotwordTerm(raw, termOptions);
    if (!term) return true;
    const key = term.toLowerCase();
    if (seen.has(key)) return true;
    const delta = charCount(term) + (out.length > 0 ? 1 : 0);
    if (usedChars + delta > maxChars) return true;
    seen.add(key);
    out.push(term);
    usedChars += delta;
    return true;
  };

  for (const group of collectCandidateGroups(context, termOptions)) {
    for (const raw of group) {
      if (!tryPush(raw)) return out;
    }
  }

  if (includeCurated) {
    for (const term of CURATED_VOICE_HOTWORDS) {
      if (!tryPush(term)) return out;
    }
  }

  return out;
}

/**
 * 将热词列表格式化为紧凑的 prompt 参考串，再次执行脱敏与总字数上限裁剪。
 */
export function formatVoiceHotwordsForPrompt(/** @type {any} */ hotwords = [], /** @type {any} */ {
  separator = '、',
  maxCount = VOICE_HOTWORD_LIMITS.maxCount,
  maxChars = VOICE_HOTWORD_LIMITS.maxChars,
} = {}) {
  const safe = extractVoiceHotwords(
    { extraHotwords: Array.isArray(hotwords) ? hotwords : [] },
    { includeCurated: false, maxCount, maxChars },
  );
  return safe.join(separator);
}
