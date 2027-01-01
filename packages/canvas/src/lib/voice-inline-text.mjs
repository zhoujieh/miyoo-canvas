// @ts-check

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
const LEADING_PUNCT_RE = /^[，。、；：！？,.;:!?)）\]】…]/;

/**
 * 判断中英混排两段文本拼接时是否需要插入空格。
 * @param {string} left
 * @param {string} right
 * @returns {boolean}
 */
export function needsSpaceBetween(left, right) {
  if (!left || !right) return false;
  if (/\s$/.test(left) || /^\s/.test(right)) return false;
  if (LEADING_PUNCT_RE.test(right)) return false;
  const lastChar = left[left.length - 1];
  const firstChar = right[0];
  if (CJK_RE.test(lastChar) && CJK_RE.test(firstChar)) return false;
  if (CJK_RE.test(lastChar) || CJK_RE.test(firstChar)) return false;
  return true;
}

/**
 * 合并已定稿文本与当前未定稿半句（中英混排智能间距，避免多余空格）。
 * @param {unknown} [confirmedText]
 * @param {unknown} [activeClause]
 * @returns {string}
 */
export function mergeConfirmedAndDraft(confirmedText = '', activeClause = '') {
  const confirmed = typeof confirmedText === 'string' ? confirmedText : '';
  const draft = typeof activeClause === 'string' ? activeClause : '';
  if (!confirmed) return draft;
  if (!draft) return confirmed;
  return needsSpaceBetween(confirmed, draft) ? `${confirmed} ${draft}` : `${confirmed}${draft}`;
}

/**
 * 构建音字同框双色渲染模型（支持光标位置中段续录时保留后文）。
 * @param {unknown} [finalText]
 * @param {unknown} [activeClause]
 * @param {number | null} [insertOffset]
 * @returns {{ beforeText: string, draftText: string, afterText: string, combinedText: string, hasDraft: boolean }}
 */
export function splitTextForInlineRender(finalText = '', activeClause = '', insertOffset = null) {
  const base = typeof finalText === 'string' ? finalText : '';
  const draft = typeof activeClause === 'string' ? activeClause : '';
  if (!draft) {
    return { beforeText: base, draftText: '', afterText: '', combinedText: base, hasDraft: false };
  }
  const safeOffset = Number.isInteger(insertOffset) && insertOffset !== null && insertOffset >= 0 && insertOffset <= base.length
    ? insertOffset
    : base.length;
  const rawBefore = base.slice(0, safeOffset);
  const rawAfter = base.slice(safeOffset);
  const leadGap = needsSpaceBetween(rawBefore, draft) ? ' ' : '';
  const tailGap = needsSpaceBetween(draft, rawAfter) ? ' ' : '';
  const draftDisplay = `${leadGap}${draft}${tailGap}`;
  return {
    beforeText: rawBefore,
    draftText: draftDisplay,
    afterText: rawAfter,
    combinedText: `${rawBefore}${draftDisplay}${rawAfter}`,
    hasDraft: Boolean(draft.trim()),
  };
}
