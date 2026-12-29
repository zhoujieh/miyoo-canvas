// @ts-check
/**
 * `/` 斜杠命令选择 Skill / MCP 的纯函数模型（零 DOM 依赖）。
 */

export const SLASH_ITEM_KINDS = Object.freeze({
  SKILL: 'skill',
  MCP: 'mcp',
});

export const DEFAULT_SLASH_LIMIT = 12;

function clamp(/** @type {any} */ value, /** @type {any} */ min, /** @type {any} */ max) {
  return Math.max(min, Math.min(max, value));
}

/**
 * 将 activeIndex 规范化到 [0, length - 1]；列表为空时返回 0。
 */
export function clampActiveIndex(/** @type {any} */ index, /** @type {any} */ length) {
  if (!Number.isFinite(length) || length <= 0) return 0;
  const safe = Number.isFinite(index) ? Math.trunc(index) : 0;
  return clamp(safe, 0, length - 1);
}

const SLASH_BLOCKED_PREV_RE = /[A-Za-z0-9_.:/\\-]/;

/**
 * 检测光标前是否存在可触发斜杠命令的 `/<query>`。
 * - 行首、空白后或非英文/数字/网址路径字符（如中文字符、标点）后均可触发；
 * - 紧贴 `[A-Za-z0-9_.:/\\-]` 的 `/`（如 `https://`、`src/ui`、`1/2`、`./a`）返回 `null`。
 * 返回 `{ active: true, query, start, end }` 或 `null`。
 */
export function parseSlashTrigger(/** @type {any} */ text, /** @type {any} */ caretIndex) {
  if (typeof text !== 'string' || text.length === 0) return null;
  const end = Number.isFinite(caretIndex) ? clamp(Math.trunc(caretIndex), 0, text.length) : text.length;
  const before = text.slice(0, end);
  let cursor = end - 1;

  while (cursor >= 0) {
    const ch = before[cursor];
    if (/\s/.test(ch)) return null;
    if (ch === '/') {
      const prev = cursor === 0 ? '' : before[cursor - 1];
      if (cursor === 0 || /\s/.test(prev) || !SLASH_BLOCKED_PREV_RE.test(prev)) {
        return {
          active: true,
          query: before.slice(cursor + 1, end),
          start: cursor,
          end,
        };
      }
      return null;
    }
    cursor -= 1;
  }

  return null;
}

/**
 * 判断斜杠查询无匹配时是否应自动收起菜单（不显示空状态、不吞 `Enter`）。
 * 只要斜杠后输入了非空查询且匹配结果为空，一律返回 `true`；仅敲裸 `/` 时保留正常弹出行为。
 */
export function shouldHideEmptySlashMenu(/** @type {any} */ _text, /** @type {any} */ trigger, /** @type {any} */ itemCount) {
  if (!trigger || !trigger.active) return false;
  if (itemCount > 0) return false;
  return Boolean(trigger.query && trigger.query.length > 0);
}

function isSubsequence(/** @type {any} */ needle, /** @type {any} */ haystack) {
  if (!needle) return true;
  if (!haystack) return false;
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi += 1) {
    if (haystack[hi] === needle[ni]) ni += 1;
  }
  return ni === needle.length;
}

function scoreLowerField(/** @type {any} */ normalized, /** @type {any} */ query) {
  if (!normalized) return 0;
  if (normalized === query) return 100;
  if (normalized.startsWith(query)) return 80;
  if (normalized.includes(query)) return 55;
  if (isSubsequence(query, normalized)) return 20;
  return 0;
}

const BASE_COLLATOR = typeof Intl !== 'undefined' && typeof Intl.Collator === 'function'
  ? new Intl.Collator(undefined, { sensitivity: 'base' })
  : null;

function compareCaseInsensitive(/** @type {any} */ a, /** @type {any} */ b) {
  if (a === b) return 0;
  return BASE_COLLATOR
    ? BASE_COLLATOR.compare(a, b)
    : a.localeCompare(b, undefined, { sensitivity: 'base' });
}

const PROMPT_TRIGGER_CLAUSE_RE = /^(?:(?:ACTIVATE|TRIGGER|ONLY\s+FOR|Read\s+this\s+before|Use\s+(?:this\s+skill\s+)?(?:when(?:ever)?|before|if|to|for))\b[^。！!？?\n.;:：—–-]*?(?:[。.;:：—–-]+\s*|\n+))+/i;
const PROMPT_TRIGGER_LEAD_RE = /^(?:(?:ACTIVATE|TRIGGER)\s+(?:this\s+skill\s+)?(?:when(?:ever)?\s+)?|ONLY\s+for\s+|Read\s+this\s+before\s+|Use\s+(?:this\s+skill\s+)?when(?:ever)?\s+(?:(?:the\s+)?user\s+(?:mentions?|asks?(?:\s+for|\s+to)?|wants?(?:\s+to)?|says?)\s+)?)/i;
const SLASH_RELEVANCE_EN_RE = /(?:^|[^a-z0-9])(?:astryx|motion|reactbits|chrome-devtools|frontend|prototype|figma|a11y|css|ui|design|canvas|layout|svg|tailwind|component|style)(?:$|[^a-z0-9])/i;
const SLASH_RELEVANCE_ZH_RE = /(?:画布|设计|前端|组件|动效|浏览器|样式|原型|界面|交互)/;
const OPAQUE_HEX_ID_RE = /^[0-9a-f]{12,}$/i;

export function cleanSlashDescription(/** @type {any} */ raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  let human = cleaned.replace(PROMPT_TRIGGER_CLAUSE_RE, '').trim();
  if (!human) {
    human = cleaned.replace(PROMPT_TRIGGER_LEAD_RE, '').trim() || cleaned;
  } else if (PROMPT_TRIGGER_LEAD_RE.test(human)) {
    human = human.replace(PROMPT_TRIGGER_LEAD_RE, '').trim() || human;
  }
  return human.replace(/^[:：—–\-·•,，;；.]+\s*/, '').trim() || cleaned;
}

function defaultSkillPriority(/** @type {any} */ item) {
  if (item.scope === 'project') return 0;
  const haystack = `${item.id} ${item.name} ${item.description}`;
  if (SLASH_RELEVANCE_EN_RE.test(haystack) || SLASH_RELEVANCE_ZH_RE.test(haystack)) {
    return 1;
  }
  return 2;
}

function comparePreparedSkills(/** @type {any} */ a, /** @type {any} */ b) {
  const rankDiff = a.priority - b.priority;
  if (rankDiff !== 0) return rankDiff;
  return compareCaseInsensitive(a.item.name, b.item.name)
    || (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0);
}

function normalizeSkillItem(/** @type {any} */ item) {
  const rawId = typeof item?.id === 'string' ? item.id.trim() : '';
  const rawName = typeof item?.name === 'string' ? item.name.trim() : '';
  const id = (OPAQUE_HEX_ID_RE.test(rawId) && rawName) ? rawName : (rawId || rawName);
  if (!id) return null;
  const name = rawName || id;
  const description = cleanSlashDescription(item?.description ?? '');
  const scope = typeof item?.scope === 'string' ? item.scope.trim() : '';
  return {
    id,
    kind: SLASH_ITEM_KINDS.SKILL,
    typeLabel: 'Skill',
    name,
    description,
    scope,
    transport: '',
  };
}

function normalizeMcpItem(/** @type {any} */ item) {
  const id = typeof item?.id === 'string' ? item.id.trim() : '';
  if (!id) return null;
  const name = typeof item?.name === 'string' && item.name.trim() ? item.name.trim() : id;
  const scope = typeof item?.scope === 'string' ? item.scope.trim() : '';
  const transport = typeof item?.transport === 'string' ? item.transport.trim() : '';
  const fallbackDesc = [scope, transport].filter(Boolean).join(' · ');
  const description = typeof item?.description === 'string' && item.description.trim()
    ? item.description.trim()
    : fallbackDesc;
  return {
    id,
    kind: SLASH_ITEM_KINDS.MCP,
    typeLabel: 'MCP',
    name,
    description,
    scope,
    transport,
  };
}

function toPreparedEntry(/** @type {any} */ item, priority = 2) {
  return {
    item,
    priority,
    idLower: item.id.toLowerCase(),
    nameLower: item.name.toLowerCase(),
    descLower: item.description ? item.description.toLowerCase() : '',
    scopeLower: item.scope ? item.scope.toLowerCase() : '',
    transportLower: item.transport ? item.transport.toLowerCase() : '',
  };
}

/**
 * 一次性预归一化、去重、默认排序并缓存小写检索索引，彻底消除打开 `/` 与逐字检索时的正则清洗与重复排序开销。
 */
export function prepareSlashCandidates(/** @type {any} */ { skills = [], mcps = [] } = {}) {
  const seen = new Set();
  const skillEntries = [];
  const mcpEntries = [];

  for (const raw of Array.isArray(skills) ? skills : []) {
    const item = normalizeSkillItem(raw);
    if (!item) continue;
    const key = `${item.kind}:${item.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    skillEntries.push(toPreparedEntry(item, defaultSkillPriority(item)));
  }

  for (const raw of Array.isArray(mcps) ? mcps : []) {
    const item = normalizeMcpItem(raw);
    if (!item) continue;
    const key = `${item.kind}:${item.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    mcpEntries.push(toPreparedEntry(item));
  }

  skillEntries.sort(comparePreparedSkills);
  const entries = [...skillEntries, ...mcpEntries];
  const items = entries.map(entry => entry.item);
  return Object.freeze({ entries, items });
}

/**
 * 统一归一化并按 id/name/description 过滤 Skill 与 MCP 工具列表。
 * 支持中英文模糊子串与子序列匹配，返回带 typeLabel 的排序结果。
 */
export function filterSlashItems(/** @type {any} */ {
  skills = [],
  mcps = [],
  candidates = null,
  query = '',
  limit = DEFAULT_SLASH_LIMIT,
} = {}) {
  const maxItems = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : DEFAULT_SLASH_LIMIT;
  if (maxItems === 0) return [];

  const prepared = (candidates && Array.isArray(candidates.entries) && Array.isArray(candidates.items))
    ? candidates
    : prepareSlashCandidates({ skills, mcps });

  const normalizedQuery = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (!normalizedQuery) {
    return prepared.items.slice(0, maxItems);
  }

  const ranked = [];
  const { entries } = prepared;
  for (let order = 0; order < entries.length; order += 1) {
    const entry = entries[order];
    const score = Math.max(
      scoreLowerField(entry.idLower, normalizedQuery) * 1.15,
      scoreLowerField(entry.nameLower, normalizedQuery) * 1.1,
      scoreLowerField(entry.descLower, normalizedQuery) * 0.9,
      scoreLowerField(entry.scopeLower, normalizedQuery) * 0.5,
      scoreLowerField(entry.transportLower, normalizedQuery) * 0.5,
    );
    if (score > 0) {
      ranked.push({ item: entry.item, score, order });
    }
  }

  ranked.sort((a, b) => (b.score - a.score) || (a.order - b.order));
  return ranked.slice(0, maxItems).map(entry => entry.item);
}

/**
 * 从输入文本中移除本次 `/<query>` 触发片段并清理多余空白，返回 `{ nextText, nextCaret }`。
 */
export function applySlashSelection(/** @type {any} */ text, /** @type {any} */ trigger, /** @type {any} */ _item = null) {
  const source = typeof text === 'string' ? text : '';
  if (!trigger || !trigger.active) {
    return { nextText: source, nextCaret: source.length };
  }

  const start = clamp(Math.trunc(trigger.start ?? 0), 0, source.length);
  const end = clamp(Math.trunc(trigger.end ?? start), start, source.length);
  let before = source.slice(0, start);
  let after = source.slice(end);

  const beforeEndsSpace = /[ \t]$/.test(before);
  const afterStartsSpace = /^[ \t]/.test(after);
  if (beforeEndsSpace && afterStartsSpace) {
    after = after.replace(/^[ \t]+/, '');
  } else if (before.length === 0 || /\n$/.test(before)) {
    after = after.replace(/^[ \t]+/, '');
  }

  const nextText = `${before}${after}`;
  return {
    nextText,
    nextCaret: before.length,
  };
}

/**
 * 处理斜杠命令菜单的键盘导航：`ArrowUp` / `ArrowDown` / `Enter` / `Tab` / `Escape`。
 * 若已处理返回 `true`，否则返回 `false`。
 */
export function handleSlashKeyDown(
  /** @type {any} */ event,
  /** @type {any} */ { items = [], activeIndex = 0, onMove, onSelect, onClose } = {},
) {
  if (!event || typeof event.key !== 'string') return false;
  if (event.isComposing) return false;

  const list = Array.isArray(items) ? items : [];
  const count = list.length;

  switch (event.key) {
    case 'ArrowDown':
      if (count === 0) return false;
      event.preventDefault?.();
      onMove?.((clampActiveIndex(activeIndex, count) + 1) % count);
      return true;
    case 'ArrowUp':
      if (count === 0) return false;
      event.preventDefault?.();
      onMove?.((clampActiveIndex(activeIndex, count) - 1 + count) % count);
      return true;
    case 'Enter':
    case 'Tab':
      if (count === 0) return false;
      event.preventDefault?.();
      onSelect?.(list[clampActiveIndex(activeIndex, count)]);
      return true;
    case 'Escape':
      event.preventDefault?.();
      onClose?.();
      return true;
    default:
      return false;
  }
}
