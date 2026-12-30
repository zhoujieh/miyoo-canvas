// @ts-check
import {
  DEFAULT_HOMOPHONE_RULES,
  applyDynamicHotwordHomophones,
  isCjkPhoneticMatch,
  sanitizePolishHotwords,
  selectTopHotwords,
} from './voice-polish-homophones.mjs';

export {
  applyDynamicHotwordHomophones,
  sanitizePolishHotwords,
  selectTopHotwords,
};

const MAX_LOCKED_SEGMENTS = 32;

const FILLER_REPEAT_RE = /(?:这个这个|那个那个|就是就是|然后然后|我想我想|就是说就是说|测试一下测试一下)/g;
const CHAR_STUTTER_RE = /([\u4e00-\u9fff])\1{2,}/g;
const FUNC_DOUBLE_RE = /(我|你|他|她|它|把|被|让|给|在|是|的|就|也|都|这|那)\1+/g;
const FILLER_START_RE = /^(?:[，、,\s]*(?:嗯+|呃+|额+|啊+|哦+|噢+|那个|就是说|怎么说呢|然后呢))+/;
const FILLER_WORD_RE = /(?:^|(?<=[，。！？、,.;:!?\s]))(?:嗯+|呃+|额+|啊+|哦+|噢+|哎呀|就是说|怎么说呢|那个|然后呢)(?=[，。！？、,.;:!?\s]|$)/g;
const INLINE_FILLER_RE = /(?:嗯+|呃+)(?=[，。、,\s]?)/g;
const LOCK_PLACEHOLDER_RE = /\[\[__LOCK_(\d+)__\]\]/g;

// 明确数值/属性改口正则（Tier-1 零幻觉直出）
const EXPLICIT_CORRECTION_RE = /(改成|改为|调成|调到|设为|设成|换成|变成|加到|减到|做到|写成)([^，。！？!?；;\n]{1,12}?)[，,、\s]*(?:不对|不是|哦不对|呃不对|算了|应该是)[，,、\s]*(?:改成|改为|调成|调到|设为|设成|换成|变成|加到|减到|做到|写成)?\s*([^，。！？!?；;\n]{1,16})/g;
const ATTR_NUM_CORRECTION_RE = /(字号|圆角|间距|留白|宽度|高度|透明度|行高|大小|边距|尺寸)([0-9一二两三四五六七八九十百点.]+(?:px|rem|em|%|像素)?)[，,、\s]*(?:不对|不是|算了|应该是)[，,、\s]*(?:改成|改为|调成|调到|设为|换成)?\s*([0-9一二两三四五六七八九十百点.]+(?:px|rem|em|%|像素)?)/g;

const COMPLEX_CORRECTION_SIGNAL_RE = /(?:不对|不是|算了|重说|说错了|打错了|刚才说错|划掉|取消前面|别用.{1,10}改用|重新说)/;
const MULTI_POINT_MARKER_RE = /(?:首先|其次|再次|最后|另外|还有|以及|第一|第二|第三|第四|1[.、．]|2[.、．]|3[.、．]|再就是|同时|顺便)/g;
const ACTION_CLAUSE_VERB_RE = /^(?:把|将|给|让|改|调|加|去|删|换|对齐|统一|优化|增加|减少|放大|缩小|去掉|移除|保留|调整|修改|替换|新增|补上|补充|缩短|拉大|调小|调大|加强|精简)/;
const SUBMIT_SPLIT_RE = /(?:[。！？!?；;]+|\n+|(?=(?:首先|其次|最后|另外|还有|第一|第二|第三|第四|再就是|顺便)))/;
const PURE_PUNCT_OR_LIST_RE = /^[\s，。！？、；：,.!?;:()（）\[\]【】"'“”‘’—…\-\n•·]+$/;
const FILLER_HUNK_RE = /^(?:[\s，,、。]*(?:嗯+|呃+|额+|啊+|哦+|噢+|哎呀|那个|这个|就是说|就是|怎么说呢|然后呢|然后|其实|反正|大概|可能|一下)+[\s，,、。]*)+$/;
const NUMERAL_TOKEN_RE = /^(?:[0-9]+(?:\.[0-9]+)?|[零〇一二两三四五六七八九十百千万点]+)$/;

/** @param {unknown} rawLocked @returns {string[]} */
export function normalizeLockedSegments(rawLocked) {
  if (!Array.isArray(rawLocked)) return [];
  const seen = new Set();
  /** @type {string[]} */
  const out = [];
  for (const seg of rawLocked) {
    if (typeof seg !== 'string' || !seg.length || seg.length > 500 || seen.has(seg)) continue;
    seen.add(seg);
    out.push(seg);
    if (out.length >= MAX_LOCKED_SEGMENTS) break;
  }
  return out;
}

/** @param {string} text @param {string[]} lockedSegments */
export function splitLockedSegments(text, lockedSegments) {
  const locked = normalizeLockedSegments(lockedSegments).sort((a, b) => b.length - a.length);
  if (!locked.length) return { spans: [{ text, locked: false }], maskedText: text, tokens: [] };
  /** @type {{ text: string, locked: boolean, token?: string }[]} */
  const spans = [];
  /** @type {{ token: string, value: string }[]} */
  const tokens = [];
  let cursor = 0;
  while (cursor < text.length) {
    let bestIdx = -1;
    let bestSeg = '';
    for (const seg of locked) {
      const idx = text.indexOf(seg, cursor);
      if (idx === -1) continue;
      if (bestIdx === -1 || idx < bestIdx || (idx === bestIdx && seg.length > bestSeg.length)) {
        bestIdx = idx;
        bestSeg = seg;
      }
    }
    if (bestIdx === -1) { spans.push({ text: text.slice(cursor), locked: false }); break; }
    if (bestIdx > cursor) spans.push({ text: text.slice(cursor, bestIdx), locked: false });
    const token = `[[__LOCK_${tokens.length}__]]`;
    tokens.push({ token, value: bestSeg });
    spans.push({ text: bestSeg, locked: true, token });
    cursor = bestIdx + bestSeg.length;
  }
  return { spans, maskedText: spans.map(s => (s.locked ? s.token : s.text)).join(''), tokens };
}

/** @param {string} text @param {{ token: string, value: string }[]} tokens */
export function restoreLockedTokens(text, tokens) {
  if (!tokens.length) return { ok: true, text };
  /** @type {number[]} */
  const found = [];
  const restored = text.replace(LOCK_PLACEHOLDER_RE, (_, rawIdx) => {
    const idx = Number(rawIdx);
    found.push(idx);
    return tokens[idx]?.value ?? `[[__INVALID_${rawIdx}__]]`;
  });
  if (found.length !== tokens.length) return { ok: false, text };
  for (let i = 0; i < tokens.length; i += 1) {
    if (found[i] !== i) return { ok: false, text };
  }
  return { ok: true, text: restored };
}

/** @param {string} text */
export function normalizePunctuation(text) {
  return text
    .replace(/\s*([，。！？；：、])\s*/g, '$1')
    .replace(/([，,、]){2,}/g, '，')
    .replace(/([。！？]){2,}/g, '$1')
    .replace(/^[，、；：,.;:\s]+/, '')
    .replace(/[，、,\s]+$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** @param {string} text */
export const measureNonSpaceLength = text => [...String(text || '').replace(/\s+/g, '')].length;

/** @param {string} text */
function measureSemanticUnits(text) {
  const stripped = String(text || '').replace(/[\s\p{P}\p{S}]+/gu, '');
  const asciiTokens = stripped.match(/[A-Za-z0-9]+/g) ?? [];
  return [...stripped.replace(/[A-Za-z0-9]+/g, '')].length + asciiTokens.length * 2;
}

/** 确定性数值/属性中途改口消解（如「改成12，不对改成16」→「改成16」）。 @param {string} text */
export function applyDeterministicSelfCorrections(text) {
  let out = String(text || '');
  let prev = '';
  let guard = 0;
  while (out !== prev && guard < 4) {
    prev = out;
    guard += 1;
    out = out.replace(EXPLICIT_CORRECTION_RE, (_, verb, _oldVal, newVal) => {
      const cleanNew = String(newVal || '').trim();
      return cleanNew ? `${verb}${cleanNew}` : `${verb}${_oldVal}`;
    });
    out = out.replace(ATTR_NUM_CORRECTION_RE, (_, attr, _oldVal, newVal) => {
      const cleanNew = String(newVal || '').trim();
      return cleanNew ? `${attr}${cleanNew}` : `${attr}${_oldVal}`;
    });
  }
  return out;
}

/** 单短句（语义长度 ≤38、无内部句号/换行）克制去掉句末「。」。 @param {string} text */
export function stripSingleShortSentencePeriod(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed || !trimmed.endsWith('。')) return trimmed;
  if (measureSemanticUnits(trimmed) > 38) return trimmed;
  const body = trimmed.slice(0, -1);
  if (/[。！？!?\n]/.test(body)) return trimmed;
  return body;
}

/** @param {string} rawSpan @param {string[]} [hotwords] */
function cleanupUnlockedSpan(rawSpan, hotwords = []) {
  if (!rawSpan) return '';
  let out = rawSpan
    .replace(FILLER_REPEAT_RE, match => (match === '测试一下测试一下' ? '测试一下' : ''))
    .replace(CHAR_STUTTER_RE, '$1')
    .replace(FUNC_DOUBLE_RE, '$1')
    .replace(FILLER_WORD_RE, '')
    .replace(FILLER_START_RE, '')
    .replace(INLINE_FILLER_RE, '');
  out = applyDeterministicSelfCorrections(out);
  out = applyDynamicHotwordHomophones(out, hotwords);
  return out
    .replace(/\s*([，。！？；：、])\s*/g, '$1')
    .replace(/([，,、]){2,}/g, '，')
    .replace(/([。！？]){2,}/g, '$1')
    .replace(/\s{2,}/g, ' ');
}

/**
 * Tier-1 确定性极速精修（<2ms，0% 幻觉）。
 * @param {string} text
 * @param {{ hotwords?: string[], lockedSegments?: string[], keepTrailingPeriod?: boolean }} [opts]
 */
export function runTier1Polish(text, { hotwords = [], lockedSegments = [], keepTrailingPeriod = false } = {}) {
  const raw = String(text || '').trim();
  if (!raw) return { text: '', changed: false, selfCorrected: false };
  const safeHotwords = sanitizePolishHotwords(hotwords);
  const { spans } = splitLockedSegments(raw, lockedSegments);
  let result = spans.map(s => (s.locked ? s.text : cleanupUnlockedSpan(s.text, safeHotwords))).join('');
  if (!spans[0]?.locked) result = result.replace(/^[，、；：,.;:\s]+/, '');
  if (!spans[spans.length - 1]?.locked) result = result.replace(/[，、,\s]+$/, '');
  if (!result && spans.every(s => !s.locked)) result = normalizePunctuation(raw);
  if (!keepTrailingPeriod && !spans[spans.length - 1]?.locked) {
    result = stripSingleShortSentencePeriod(result);
  }
  const selfCorrected = raw !== applyDeterministicSelfCorrections(raw);
  return { text: result, changed: result !== raw, selfCorrected };
}

/** 兼容既有导出：Tier-1 确定性停顿顺句。 @param {string} text @param {{ hotwords?: string[], lockedSegments?: string[] }} [opts] */
export function deterministicPausePolish(text, opts = {}) {
  return runTier1Polish(text, opts).text;
}

/** 统计独立修改动作分句数（用于 Tier-2 多要点判定）。 @param {string} text */
function countActionClauses(text) {
  const clauses = String(text || '')
    .split(/[，,。！？!?；;\n]+/)
    .map(c => c.trim())
    .filter(Boolean);
  let actionCount = 0;
  for (const clause of clauses) {
    if (ACTION_CLAUSE_VERB_RE.test(clause)) actionCount += 1;
  }
  return { totalClauses: clauses.length, actionCount };
}

/**
 * Tier-2 智能门控：判断 Tier-1 之后的文本是否需要升级到 Tier-3 LLM。
 * 规则：≤35 字且无未消解的复杂改口词、且不含多要点（<3 个动作/无序数分点信号）的短指令直接命中 Tier-1 返回。
 * @param {string} tier1Text
 * @param {{ rawText?: string, mode?: string, voiceAutoStructure?: boolean }} [opts]
 */
export function shouldEscalateToLlm(tier1Text, { rawText = '', mode = 'stop', voiceAutoStructure = true } = {}) {
  const trimmed = String(tier1Text || '').trim();
  if (!trimmed) return { escalate: false, reason: 'empty', hasSelfCorrection: false, isMultiPoint: false };

  const len = measureSemanticUnits(trimmed);
  const sentences = trimmed.split(/[。！？!?\n]+/).filter(Boolean);
  const markers = trimmed.match(MULTI_POINT_MARKER_RE) ?? [];
  const { actionCount } = countActionClauses(trimmed);
  const hasUnresolvedCorrection = COMPLEX_CORRECTION_SIGNAL_RE.test(trimmed);
  const hasRawCorrection = COMPLEX_CORRECTION_SIGNAL_RE.test(String(rawText || ''));
  const isMultiPoint = Boolean(
    voiceAutoStructure !== false && (
      sentences.length >= 3
      || markers.length >= 2
      || (markers.length >= 1 && len > 25)
      || actionCount >= 3
    ),
  );

  if (hasUnresolvedCorrection) {
    return { escalate: true, reason: 'complex-correction', hasSelfCorrection: true, isMultiPoint };
  }
  if (isMultiPoint) {
    return { escalate: true, reason: 'multi-point', hasSelfCorrection: hasRawCorrection, isMultiPoint: true };
  }
  if (len > 35) {
    return { escalate: true, reason: 'long-utterance', hasSelfCorrection: hasRawCorrection, isMultiPoint: false };
  }
  return {
    escalate: false,
    reason: mode === 'pause' ? 'tier1-pause-sufficient' : 'tier1-short-sufficient',
    hasSelfCorrection: hasRawCorrection,
    isMultiPoint: false,
  };
}

/** 确定性多要点分条兜底（1–2 句连贯口述严禁硬拆）。 @param {string} text @param {{ hotwords?: string[], lockedSegments?: string[] }} [opts] */
export function deterministicSubmitStructure(text, { hotwords = [], lockedSegments = [] } = {}) {
  const cleaned = runTier1Polish(text, { hotwords, lockedSegments }).text;
  if (!cleaned) return '';
  const gate = shouldEscalateToLlm(cleaned, { rawText: text, mode: 'submit', voiceAutoStructure: true });
  if (!gate.isMultiPoint && measureNonSpaceLength(cleaned) <= 50) return cleaned;
  const { maskedText, tokens } = splitLockedSegments(cleaned, lockedSegments);
  const parts = maskedText
    .split(SUBMIT_SPLIT_RE)
    .map(p => p.replace(/^(?:首先|其次|再次|最后|另外|还有|以及|第一|第二|第三|第四|再就是|顺便)[，,、：:\s]*/, '').replace(/^[，,、；;：:\s-]+|[，,、；;：:\s]+$/g, '').trim())
    .filter(Boolean);
  if (parts.length < 3) return cleaned;
  const joined = parts.map(p => `- ${p}`).join('\n');
  const restored = restoreLockedTokens(joined, tokens);
  return restored.ok ? restored.text : cleaned;
}

/** @param {string} inputText @param {string} outputText */
export function isWithinPauseLengthGuardrail(inputText, outputText) {
  const inTrim = String(inputText || '').trim();
  const outTrim = String(outputText || '').trim();
  if (!outTrim) return false;
  if (measureSemanticUnits(outTrim) > measureSemanticUnits(inTrim) + 1) return false;
  const inRaw = measureNonSpaceLength(inTrim);
  return measureNonSpaceLength(outTrim) <= inRaw + Math.max(6, Math.ceil(inRaw * 0.15));
}

/** 将文本切分为用于 LCS 对齐的细粒度词/字序列（英文词整体保留、中文按字、标点/换行独立）。 @param {string} text @returns {string[]} */
function tokenizeForLcs(text) {
  const tokens = [];
  const re = /[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*|\n- |\n|[\u4e00-\u9fff]|[^\sA-Za-z0-9\u4e00-\u9fff\n]+|\s+/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    tokens.push(match[0]);
  }
  return tokens;
}

/**
 * 计算两段 token 数组的 Myers/DP LCS Diff Hunks。
 * @param {string[]} a
 * @param {string[]} b
 * @returns {Array<{ kind: 'equal' | 'delete' | 'insert' | 'replace', oldTokens: string[], newTokens: string[] }>}
 */
function diffTokenHunks(a, b) {
  const m = a.length;
  const n = b.length;
  const width = n + 1;
  const dp = new Uint16Array((m + 1) * width);
  for (let i = m - 1; i >= 0; i -= 1) {
    const rowOff = i * width;
    const nextRowOff = (i + 1) * width;
    for (let j = n - 1; j >= 0; j -= 1) {
      if (a[i].toLowerCase() === b[j].toLowerCase()) {
        dp[rowOff + j] = dp[nextRowOff + j + 1] + 1;
      } else {
        const down = dp[nextRowOff + j];
        const right = dp[rowOff + j + 1];
        dp[rowOff + j] = down >= right ? down : right;
      }
    }
  }
  /** @type {Array<{ kind: 'equal' | 'delete' | 'insert' | 'replace', oldTokens: string[], newTokens: string[] }>} */
  const rawOps = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i].toLowerCase() === b[j].toLowerCase()) {
      rawOps.push({ kind: 'equal', oldTokens: [a[i]], newTokens: [b[j]] });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
      rawOps.push({ kind: 'delete', oldTokens: [a[i]], newTokens: [] });
      i += 1;
    } else {
      rawOps.push({ kind: 'insert', oldTokens: [], newTokens: [b[j]] });
      j += 1;
    }
  }
  while (i < m) { rawOps.push({ kind: 'delete', oldTokens: [a[i]], newTokens: [] }); i += 1; }
  while (j < n) { rawOps.push({ kind: 'insert', oldTokens: [], newTokens: [b[j]] }); j += 1; }

  /** @type {Array<{ kind: 'equal' | 'delete' | 'insert' | 'replace', oldTokens: string[], newTokens: string[] }>} */
  const merged = [];
  for (const op of rawOps) {
    const prev = merged[merged.length - 1];
    if (op.kind === 'equal') {
      if (prev && prev.kind === 'equal') {
        prev.oldTokens.push(...op.oldTokens);
        prev.newTokens.push(...op.newTokens);
      } else {
        merged.push(op);
      }
      continue;
    }
    if (prev && prev.kind !== 'equal') {
      prev.oldTokens.push(...op.oldTokens);
      prev.newTokens.push(...op.newTokens);
      prev.kind = prev.oldTokens.length && prev.newTokens.length
        ? 'replace'
        : (prev.oldTokens.length ? 'delete' : 'insert');
    } else {
      merged.push(op);
    }
  }
  return merged;
}

/** 统计字符串中中文/数字/字母有效实词字符数。 @param {string} str */
function countContentChars(str) {
  return [...String(str || '').replace(/[\s\p{P}\p{S}]+/gu, '')].length;
}

/**
 * LCS 实词防篡改局部回退护栏：
 * - 非改口区间、非热词/同音白名单内出现实词被同长/近长替换或凭空插入（如「圆角调大→圆角边框」），
 *   仅将该非法片段原地回退为原文，同时保留同一句内其他合法的去口水、改口与分条结果；
 * - 无改口信号时若非口水实词被删超 30%，整体回退至输入文本。
 * @param {string} inputText
 * @param {string} candidateText
 * @param {{ hotwords?: string[], allowSelfCorrection?: boolean }} [opts]
 */
export function applyLcsContentGuardrail(inputText, candidateText, { hotwords = [], allowSelfCorrection = false } = {}) {
  const src = String(inputText || '').trim();
  const cand = String(candidateText || '').trim();
  if (!src) return { text: cand, guardrailTriggered: false, revertedHunks: [] };
  if (!cand) return { text: src, guardrailTriggered: true, revertedHunks: [{ original: src, tampered: '' }] };

  const safeHotwords = sanitizePolishHotwords(hotwords);
  const whitelistLower = new Set([
    ...safeHotwords.map(w => w.toLowerCase()),
    ...DEFAULT_HOMOPHONE_RULES.map(r => r.to.toLowerCase()),
  ]);
  const isBulletRestructure = /(?:^|\n)-\s+/.test(cand);
  const inputContentChars = new Set([...src.replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase()]);

  /** @param {string} str */
  const stripPunct = str => str.replace(/[\s\p{P}\p{S}]+/gu, '');

  /** @param {string} oldStr @param {string} newStr */
  const isAllowedReplacement = (oldStr, newStr) => {
    const newCore = stripPunct(newStr);
    const oldCore = stripPunct(oldStr);
    if (!newCore) return true; // 纯标点/列表符/换行或纯删除
    const newLower = newCore.toLowerCase();
    if (whitelistLower.has(newLower)) return true;
    // 支持在热词前后夹带标点/列表符，如「- Orca」
    for (const hw of whitelistLower) {
      if (hw.length >= 2 && newLower === hw) return true;
    }
    // 阿拉伯数字 ↔ 中文数字等价转换
    if (oldCore && NUMERAL_TOKEN_RE.test(oldCore) && NUMERAL_TOKEN_RE.test(newCore)) return true;
    // 中文同音热词匹配
    if (oldCore && isCjkPhoneticMatch(oldCore, newCore) && whitelistLower.has(newLower)) return true;
    // 多要点分条模式下允许纯原句字符子集的主语微调（但禁止替换掉已有非口水实词）
    if (isBulletRestructure && (!oldCore || FILLER_HUNK_RE.test(oldStr))) {
      const allInInput = [...newLower].every(ch => inputContentChars.has(ch));
      if (allInInput && newCore.length <= 4) return true;
    }
    return false;
  };

  const aTokens = tokenizeForLcs(src);
  const bTokens = tokenizeForLcs(cand);
  const hunks = diffTokenHunks(aTokens, bTokens);

  let guardrailTriggered = false;
  /** @type {Array<{ original: string, tampered: string }>} */
  const revertedHunks = [];
  const outParts = [];

  for (const hunk of hunks) {
    if (hunk.kind === 'equal') {
      outParts.push(hunk.newTokens.join(''));
      continue;
    }
    const oldStr = hunk.oldTokens.join('');
    const newStr = hunk.newTokens.join('');
    if (hunk.kind === 'delete') {
      outParts.push('');
      continue;
    }
    if (PURE_PUNCT_OR_LIST_RE.test(newStr)) {
      outParts.push(newStr);
      continue;
    }
    if (isAllowedReplacement(oldStr, newStr)) {
      outParts.push(newStr);
      continue;
    }
    // 非法篡改/凭空插词：局部回退为原实词（若原块含标点/空格一并保留）
    guardrailTriggered = true;
    revertedHunks.push({ original: oldStr, tampered: newStr });
    outParts.push(oldStr);
  }

  let repaired = outParts.join('').replace(/\n{3,}/g, '\n\n').trim();
  if (!repaired) {
    return { text: src, guardrailTriggered: true, revertedHunks };
  }

  // 防过度误删校验：非改口场景下单句删超 30%（分条提炼模式删超 55%）触发整句回退
  const srcWithoutFillers = src
    .replace(FILLER_REPEAT_RE, '')
    .replace(FILLER_WORD_RE, '')
    .replace(FILLER_START_RE, '')
    .replace(INLINE_FILLER_RE, '');
  const expectedContent = countContentChars(srcWithoutFillers);
  const actualContent = countContentChars(repaired);
  const minKeepRatio = isBulletRestructure ? 0.45 : 0.7;
  if (!allowSelfCorrection && expectedContent >= 6 && actualContent < Math.ceil(expectedContent * minKeepRatio)) {
    return {
      text: src,
      guardrailTriggered: true,
      revertedHunks: [...revertedHunks, { original: src, tampered: repaired }],
    };
  }

  return { text: repaired, guardrailTriggered, revertedHunks };
}
