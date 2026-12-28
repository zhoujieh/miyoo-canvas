// @ts-check
/**
 * 语音声纹竖条纯数据模型（供 MiyooAvatar 5 条声纹与 VoiceMicIcon 4 条声纹共用）。
 * 严格遵循纯函数、零副作用、异常值兜底与 prefers-reduced-motion 静态降级。
 */

export const VOICE_SILENCE_THRESHOLD = 0.24;
export const VOICE_HIGH_THRESHOLD = 0.58;

export const VOICE_BAR_WEIGHTS = /** @type {Record<string, any>} */ (Object.freeze({
  4: Object.freeze([0.58, 1.0, 0.92, 0.56]),
  5: Object.freeze([0.46, 0.78, 1.0, 0.78, 0.46]),
}));

export const VOICE_READY_RATIOS = /** @type {Record<string, any>} */ (Object.freeze({
  4: Object.freeze([0.38, 0.76, 0.62, 0.34]),
  5: Object.freeze([0.26, 0.49, 0.64, 0.44, 0.24]),
}));

export const VOICE_READY_OPACITIES = /** @type {Record<string, any>} */ (Object.freeze({
  4: Object.freeze([1, 1, 1, 1]),
  5: Object.freeze([1, 1, 1, 1, 1]),
}));

export const VOICE_BAR_TRANSITIONS = Object.freeze({
  morphIn: Object.freeze({ type: 'spring', stiffness: 400, damping: 26, mass: 0.62 }),
  level: Object.freeze({ type: 'spring', stiffness: 440, damping: 28, mass: 0.48 }),
  reduced: Object.freeze({ duration: 0 }),
});

function clampUnit(/** @type {any} */ value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.min(1, num));
}

function round2(/** @type {any} */ value) {
  return Math.round(value * 100) / 100;
}

/**
 * 归一化音频电平数组：空值或非数组统一返回空数组，异常元素收敛到 [0, 1]。
 */
export function normalizeVoiceLevels(/** @type {any} */ levels) {
  if (!Array.isArray(levels) || levels.length === 0) return [];
  const out = new Array(levels.length);
  for (let i = 0; i < levels.length; i += 1) {
    out[i] = clampUnit(levels[i]);
  }
  return out;
}

/**
 * 将实时音频电平数组分类为静音等待 / 轻声说话 / 正常或高音量三档能量态。
 */
export function classifyVoiceEnergy(/** @type {any} */ levels) {
  const normalized = normalizeVoiceLevels(levels);
  if (normalized.length === 0) {
    return { mode: 'silent', peak: 0, avg: 0, energy: 0, isSilent: true, isHigh: false };
  }
  let peak = 0;
  let sum = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    const val = normalized[i];
    if (val > peak) peak = val;
    sum += val;
  }
  const avg = sum / normalized.length;
  const isSilent = peak <= VOICE_SILENCE_THRESHOLD;
  const isHigh = !isSilent && peak >= VOICE_HIGH_THRESHOLD;
  const mode = isSilent ? 'silent' : (isHigh ? 'loud' : 'soft');
  const rawEnergy = isSilent ? 0 : (peak - VOICE_SILENCE_THRESHOLD) / (1 - VOICE_SILENCE_THRESHOLD);
  const energy = Math.max(0, Math.min(1, rawEnergy));
  return {
    mode,
    peak: round2(peak),
    avg: round2(avg),
    energy: round2(energy),
    isSilent,
    isHigh,
  };
}

function getBandWeight(/** @type {any} */ barCount, /** @type {any} */ index) {
  const preset = VOICE_BAR_WEIGHTS[barCount];
  if (preset && index < preset.length) return preset[index];
  const mid = (barCount - 1) / 2;
  const dist = mid > 0 ? Math.abs(index - mid) / mid : 0;
  return round2(1 - dist * 0.52);
}

function getReadyRatio(/** @type {any} */ barCount, /** @type {any} */ index) {
  const preset = VOICE_READY_RATIOS[barCount];
  if (preset && index < preset.length) return preset[index];
  return getBandWeight(barCount, index) * 0.78;
}

function getReadyOpacity(/** @type {any} */ barCount, /** @type {any} */ index) {
  const preset = VOICE_READY_OPACITIES[barCount];
  if (preset && index < preset.length) return preset[index];
  return index === Math.floor(barCount / 2) ? 1 : 0.72;
}

function sampleBandLevel(/** @type {any} */ normalized, /** @type {any} */ barCount, /** @type {any} */ index, /** @type {any} */ fallbackPeak) {
  if (normalized.length === 0) return fallbackPeak;
  const start = Math.floor((index * normalized.length) / barCount);
  const end = Math.max(start + 1, Math.floor(((index + 1) * normalized.length) / barCount));
  let maxVal = 0;
  for (let i = start; i < end && i < normalized.length; i += 1) {
    if (normalized[i] > maxVal) maxVal = normalized[i];
  }
  return maxVal * 0.45 + fallbackPeak * 0.55;
}

function isBarAccented(/** @type {any} */ { barCount, index, mode }) {
  if (mode === 'ready') {
    return index === Math.floor(barCount / 2);
  }
  if (mode === 'loud') {
    if (barCount === 5) return index >= 1 && index <= 3;
    if (barCount === 4) return index >= 1 && index <= 2;
    const mid = (barCount - 1) / 2;
    return Math.abs(index - mid) <= 1;
  }
  return false;
}

/**
 * 计算声纹竖条的几何高度、语义高亮与减敏静态参数。
 *
 * @param {object} [options]
 * @param {number} [options.barCount=5] 竖条数量（MiyooAvatar 为 5，VoiceMicIcon 为 4）
 * @param {'ready'|'recording'} [options.mode='recording'] 渲染形态
 * @param {number[]|null} [options.levels=null] 实时音频电平数组
 * @param {number} [options.minHeight=26] 静音圆点/极短胶囊高度（建议等于 barWidth）
 * @param {number} [options.maxHeight=164] 最高音量竖条高度
 * @param {number} [options.barWidth=26] 竖条宽度
 * @param {boolean} [options.reduced=false] 是否开启 prefers-reduced-motion 减敏降级
 */
export function computeVoiceBars(/** @type {any} */ {
  barCount = 5,
  mode = 'recording',
  levels = null,
  minHeight = 26,
  maxHeight = 164,
  barWidth = 26,
  reduced = false,
} = {}) {
  const safeCount = Math.max(1, Math.floor(Number(barCount) || 5));
  const safeMin = Math.max(1, Number(minHeight) || 1);
  const safeMax = Math.max(safeMin, Number(maxHeight) || safeMin);
  const safeWidth = Math.max(1, Number(barWidth) || 1);
  const span = safeMax - safeMin;
  const isStatic = Boolean(reduced);

  if (mode === 'ready') {
    const bars = Array.from({ length: safeCount }, (_, index) => {
      const ratio = getReadyRatio(safeCount, index);
      const height = round2(safeMin + span * ratio);
      const accent = isBarAccented({ barCount: safeCount, index, mode: 'ready' });
      const breatheMin = isStatic ? height : round2(Math.max(safeMin, height * 0.88));
      const breatheMax = isStatic ? height : round2(Math.min(safeMax, height * 1.12));
      return {
        index,
        width: safeWidth,
        height,
        breatheMin,
        breatheMax,
        accent,
        tone: accent ? 'accent' : 'ink',
        opacity: accent ? 1 : getReadyOpacity(safeCount, index),
        delay: round2(index * 0.18),
      };
    });
    return {
      mode: 'ready',
      energy: 0,
      peak: 0,
      isSilent: false,
      isHigh: false,
      isStatic,
      bars,
    };
  }

  const normalized = normalizeVoiceLevels(levels);
  const energyInfo = classifyVoiceEnergy(normalized);
  const bars = Array.from({ length: safeCount }, (_, index) => {
    const weight = getBandWeight(safeCount, index);
    let height = safeMin;
    let opacity = 0.72;
    let breatheMin = safeMin;
    let breatheMax = safeMin;

    if (energyInfo.isSilent) {
      if (isStatic) {
        height = round2(safeMin + span * getReadyRatio(safeCount, index) * 0.52);
        opacity = 1;
        breatheMin = height;
        breatheMax = height;
      } else {
        height = safeMin;
        opacity = 1;
        breatheMin = safeMin;
        breatheMax = round2(safeMin + Math.max(1.2, span * 0.08));
      }
    } else {
      const sampled = sampleBandLevel(normalized, safeCount, index, energyInfo.peak);
      const localEnergy = Math.max(0, Math.min(1, (sampled - VOICE_SILENCE_THRESHOLD) / (1 - VOICE_SILENCE_THRESHOLD)));
      const weighted = localEnergy * weight;
      const ratio = energyInfo.isHigh
        ? Math.min(1, 0.34 + weighted * 0.72)
        : Math.min(0.68, 0.2 + weighted * 0.54);
      height = round2(safeMin + span * ratio);
      breatheMin = height;
      breatheMax = height;
      opacity = 1;
    }

    const accent = isBarAccented({ barCount: safeCount, index, mode: energyInfo.mode });
    return {
      index,
      width: safeWidth,
      height,
      breatheMin,
      breatheMax,
      accent,
      tone: accent ? 'accent' : 'ink',
      opacity: accent ? 1 : opacity,
      delay: round2(index * 0.14),
    };
  });

  return {
    mode: energyInfo.mode,
    energy: energyInfo.energy,
    peak: energyInfo.peak,
    isSilent: energyInfo.isSilent,
    isHigh: energyInfo.isHigh,
    isStatic,
    bars,
  };
}
