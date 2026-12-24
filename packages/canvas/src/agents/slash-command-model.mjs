/**
 * `/` 斜杠命令选择 Skill / MCP 的纯函数模型（零 DOM 依赖）。
 */

export const SLASH_ITEM_KINDS = Object.freeze({
  SKILL: 'skill',
  MCP: 'mcp',
});

export const DEFAULT_SLASH_LIMIT = 12;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

/**
 * 将 activeIndex 规范化到 [0, length - 1]；列表为空时返回 0。
 */
export function clampActiveIndex(index, length) {
  if (!Number.isFinite(length) || length <= 0) return 0;
  const safe = Number.isFinite(index) ? Math.trunc(index) : 0;
  return clamp(safe, 0, length - 1);
}

/**
 * 检测光标前是否存在行首或空白后的 `/<query>` 触发词。
 * 返回 `{ active: true, query, start, end }` 或 `null`。
 */
export function parseSlashTrigger(text, caretIndex) {
  if (typeof text !== 'string' || text.length === 0) return null;
  const end = Number.isFinite(caretIndex) ? clamp(Math.trunc(caretIndex), 0, text.length) : text.length;
  const before = text.slice(0, end);
  let cursor = end - 1;

  while (cursor >= 0) {
    const ch = before[cursor];
    if (/\s/.test(ch)) return null;
    if (ch === '/') {
      const prev = cursor === 0 ? '' : before[cursor - 1];
      if (cursor === 0 || /\s/.test(prev)) {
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

function isSubsequence(needle, haystack) {
  if (!needle) return true;
  if (!haystack) return false;
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi += 1) {
    if (haystack[hi] === needle[ni]) ni += 1;
  }
  return ni === needle.length;
}

function scoreField(value, query) {
  if (!value) return 0;
  const normalized = value.toLowerCase();
  if (normalized === query) return 100;
  if (normalized.startsWith(query)) return 80;
  if (normalized.includes(query)) return 55;
  if (isSubsequence(query, normalized)) return 20;
  return 0;
}

function normalizeSkillItem(item) {
  const id = typeof item?.id === 'string' ? item.id.trim() : '';
  if (!id) return null;
  const name = typeof item?.name === 'string' && item.name.trim() ? item.name.trim() : id;
  const description = typeof item?.description === 'string' ? item.description.trim() : '';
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

function normalizeMcpItem(item) {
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

/**
 * 统一归一化并按 id/name/description 过滤 Skill 与 MCP 工具列表。
 * 支持中英文模糊子串与子序列匹配，返回带 typeLabel 的排序结果。
 */
export function filterSlashItems({
  skills = [],
  mcps = [],
  query = '',
  limit = DEFAULT_SLASH_LIMIT,
} = {}) {
  const maxItems = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : DEFAULT_SLASH_LIMIT;
  if (maxItems === 0) return [];

  const normalizedQuery = typeof query === 'string' ? query.trim().toLowerCase() : '';
  const seen = new Set();
  const candidates = [];

  for (const raw of Array.isArray(skills) ? skills : []) {
    const item = normalizeSkillItem(raw);
    if (!item) continue;
    const key = `${item.kind}:${item.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(item);
  }

  for (const raw of Array.isArray(mcps) ? mcps : []) {
    const item = normalizeMcpItem(raw);
    if (!item) continue;
    const key = `${item.kind}:${item.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(item);
  }

  if (!normalizedQuery) {
    return candidates.slice(0, maxItems);
  }

  const ranked = [];
  for (let order = 0; order < candidates.length; order += 1) {
    const item = candidates[order];
    const score = Math.max(
      scoreField(item.id, normalizedQuery) * 1.15,
      scoreField(item.name, normalizedQuery) * 1.1,
      scoreField(item.description, normalizedQuery) * 0.9,
      scoreField(item.scope, normalizedQuery) * 0.5,
      scoreField(item.transport, normalizedQuery) * 0.5,
    );
    if (score > 0) {
      ranked.push({ item, score, order });
    }
  }

  ranked.sort((a, b) => (b.score - a.score) || (a.order - b.order));
  return ranked.slice(0, maxItems).map(entry => entry.item);
}

/**
 * 从输入文本中移除本次 `/<query>` 触发片段并清理多余空白，返回 `{ nextText, nextCaret }`。
 */
export function applySlashSelection(text, trigger, _item = null) {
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
  event,
  { items = [], activeIndex = 0, onMove, onSelect, onClose } = {},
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
