// @ts-check
/**
 * 纯 JS SenseVoiceSmall 声学前端特征提取与 CTC 解码模块：
 * - 严格对齐 Kaldi / FunASR / sherpa-onnx SenseVoiceSmall 参数：
 *   16kHz 单声道输入 -> 幅度还原 (×32768) -> 80-bin Kaldi Fbank (Hamming / 25ms / 10ms / preemph 0.97)
 *   -> LFR(m=7, n=6) -> CMVN (560 维 neg_mean / inv_stddev) -> CTC 贪心解码与元标签清理。
 */

export const SENSEVOICE_SAMPLE_RATE = 16000;
export const SENSEVOICE_FRAME_LENGTH = 400; // 25ms @ 16kHz
export const SENSEVOICE_FRAME_SHIFT = 160; // 10ms @ 16kHz
export const SENSEVOICE_FFT_SIZE = 512;
export const SENSEVOICE_NUM_MEL_BINS = 80;
export const SENSEVOICE_LFR_M = 7;
export const SENSEVOICE_LFR_N = 6;
export const SENSEVOICE_FEAT_DIM = SENSEVOICE_NUM_MEL_BINS * SENSEVOICE_LFR_M; // 560

export const SENSEVOICE_LANG_IDS = Object.freeze({
  auto: 0,
  zh: 3,
  en: 4,
  yue: 7,
  ja: 11,
  ko: 12,
  nospeech: 13,
});

export const SENSEVOICE_TEXT_NORM_WITH_ITN = 14;

const PREEMPH_COEFF = 0.97;
const LOW_FREQ_HZ = 20;
const HIGH_FREQ_HZ = 8000;
const ENERGY_FLOOR = 1.1920929e-7; // FLT_EPSILON
const PCM_SCALE = 32768.0;

let cachedHammingWindow = /** @type {any} */ (null);
let cachedMelBank = /** @type {any} */ (null);
let cachedFftTables = /** @type {any} */ (null);

function hzToMel(/** @type {any} */ hz) {
  return 1127.0 * Math.log(1.0 + hz / 700.0);
}

function getHammingWindow() {
  if (cachedHammingWindow) return cachedHammingWindow;
  const win = new Float32Array(SENSEVOICE_FRAME_LENGTH);
  const denom = SENSEVOICE_FRAME_LENGTH - 1;
  for (let i = 0; i < SENSEVOICE_FRAME_LENGTH; i += 1) {
    win[i] = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / denom);
  }
  cachedHammingWindow = win;
  return win;
}

function getFftTables() {
  if (cachedFftTables) return cachedFftTables;
  const n = SENSEVOICE_FFT_SIZE;
  const bitRev = new Uint16Array(n);
  const bits = Math.log2(n);
  for (let i = 0; i < n; i += 1) {
    let x = i;
    let r = 0;
    for (let b = 0; b < bits; b += 1) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    bitRev[i] = r;
  }
  const cosTable = new Float32Array(n / 2);
  const sinTable = new Float32Array(n / 2);
  for (let i = 0; i < n / 2; i += 1) {
    const angle = (-2 * Math.PI * i) / n;
    cosTable[i] = Math.cos(angle);
    sinTable[i] = Math.sin(angle);
  }
  cachedFftTables = { bitRev, cosTable, sinTable };
  return cachedFftTables;
}

/**
 * 原地 512 点 Radix-2 Cooley-Tukey FFT。
 */
function fft512(/** @type {any} */ re, /** @type {any} */ im) {
  const n = SENSEVOICE_FFT_SIZE;
  const { bitRev, cosTable, sinTable } = getFftTables();
  for (let i = 0; i < n; i += 1) {
    const j = bitRev[i];
    if (j > i) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let i = 0; i < n; i += size) {
      for (let j = 0; j < half; j += 1) {
        const idx = j * step;
        const wr = cosTable[idx];
        const wi = sinTable[idx];
        const k = i + j;
        const l = k + half;
        const tr = wr * re[l] - wi * im[l];
        const ti = wr * im[l] + wi * re[l];
        re[l] = re[k] - tr;
        im[l] = im[k] - ti;
        re[k] += tr;
        im[k] += ti;
      }
    }
  }
}

/**
 * 预计算 Kaldi HTK Mel 三角滤波器组（稀疏存储每个 bin 的起止 FFT 下标与权重）。
 */
function getKaldiMelBank() {
  if (cachedMelBank) return cachedMelBank;
  const numBins = SENSEVOICE_NUM_MEL_BINS;
  const numFftBins = SENSEVOICE_FFT_SIZE / 2;
  const fftBinWidth = SENSEVOICE_SAMPLE_RATE / SENSEVOICE_FFT_SIZE;
  const melLow = hzToMel(LOW_FREQ_HZ);
  const melHigh = hzToMel(HIGH_FREQ_HZ);
  const melDelta = (melHigh - melLow) / (numBins + 1);

  const bins = new Array(numBins);
  for (let b = 0; b < numBins; b += 1) {
    const leftMel = melLow + b * melDelta;
    const centerMel = melLow + (b + 1) * melDelta;
    const rightMel = melLow + (b + 2) * melDelta;
    let firstIdx = -1;
    const weights = [];
    for (let k = 0; k < numFftBins; k += 1) {
      const mel = hzToMel(fftBinWidth * k);
      if (mel > leftMel && mel < rightMel) {
        const w = mel <= centerMel
          ? (mel - leftMel) / (centerMel - leftMel)
          : (rightMel - mel) / (rightMel - centerMel);
        if (firstIdx === -1) firstIdx = k;
        weights.push(w);
      }
    }
    bins[b] = {
      offset: firstIdx === -1 ? 0 : firstIdx,
      weights: Float32Array.from(weights),
    };
  }
  cachedMelBank = bins;
  return bins;
}

/**
 * 解析 Kaldi / FunASR `am.mvn` 文件中的 560 维 negMean 与 invStddev。
 */
export function parseSenseVoiceCmvn(/** @type {any} */ amMvnText) {
  if (typeof amMvnText !== 'string' || !amMvnText.trim()) {
    throw new Error('am.mvn 内容为空');
  }
  const matches = [...amMvnText.matchAll(/<LearnRateCoef>\s+\d+\s+\[([^\]]+)\]/g)];
  if (matches.length < 2) {
    throw new Error('am.mvn 缺少有效的 AddShift/Rescale 系数');
  }
  const parseVec = (/** @type {any} */ raw) => raw.trim().split(/\s+/).map(Number);
  const shiftVals = parseVec(matches[0][1]);
  const scaleVals = parseVec(matches[1][1]);
  if (shiftVals.length !== SENSEVOICE_FEAT_DIM || scaleVals.length !== SENSEVOICE_FEAT_DIM) {
    throw new Error(`am.mvn 维度不匹配：期望 ${SENSEVOICE_FEAT_DIM}，实际 ${shiftVals.length}/${scaleVals.length}`);
  }
  const negMean = new Float32Array(SENSEVOICE_FEAT_DIM);
  const invStddev = new Float32Array(SENSEVOICE_FEAT_DIM);
  for (let i = 0; i < SENSEVOICE_FEAT_DIM; i += 1) {
    if (!Number.isFinite(shiftVals[i]) || !Number.isFinite(scaleVals[i])) {
      throw new Error('am.mvn 包含非法数值');
    }
    negMean[i] = shiftVals[i];
    invStddev[i] = scaleVals[i];
  }
  return { negMean, invStddev };
}

/**
 * 解析 sherpa-onnx `tokens.txt`（每行 `<token> <id>`）。
 */
export function parseSenseVoiceTokens(/** @type {any} */ tokensText) {
  if (typeof tokensText !== 'string' || !tokensText.trim()) {
    throw new Error('tokens.txt 内容为空');
  }
  const tokens = [];
  const lines = tokensText.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const sepIdx = line.lastIndexOf(' ');
    if (sepIdx <= 0) continue;
    const token = line.slice(0, sepIdx);
    const id = Number.parseInt(line.slice(sepIdx + 1), 10);
    if (Number.isInteger(id) && id >= 0) {
      tokens[id] = token;
    }
  }
  if (tokens.length === 0) {
    throw new Error('tokens.txt 未解析出有效词表');
  }
  return tokens;
}

/**
 * 计算 80 维 Kaldi Fbank 特征（snipEdges=true, removeDcOffset=true, preemph=0.97, Hamming 窗）。
 */
export function computeKaldiFbank80(/** @type {any} */ pcm16k) {
  if (!pcm16k || pcm16k.length < SENSEVOICE_FRAME_LENGTH) {
    return { data: new Float32Array(0), numFrames: 0 };
  }
  const numFrames = 1 + Math.floor((pcm16k.length - SENSEVOICE_FRAME_LENGTH) / SENSEVOICE_FRAME_SHIFT);
  const out = new Float32Array(numFrames * SENSEVOICE_NUM_MEL_BINS);
  const window = getHammingWindow();
  const melBank = getKaldiMelBank();
  const frameBuf = new Float32Array(SENSEVOICE_FRAME_LENGTH);
  const re = new Float32Array(SENSEVOICE_FFT_SIZE);
  const im = new Float32Array(SENSEVOICE_FFT_SIZE);
  const power = new Float32Array(SENSEVOICE_FFT_SIZE / 2 + 1);

  for (let f = 0; f < numFrames; f += 1) {
    const start = f * SENSEVOICE_FRAME_SHIFT;
    let sum = 0;
    for (let i = 0; i < SENSEVOICE_FRAME_LENGTH; i += 1) {
      const sample = pcm16k[start + i] * PCM_SCALE;
      frameBuf[i] = sample;
      sum += sample;
    }
    const mean = sum / SENSEVOICE_FRAME_LENGTH;
    for (let i = 0; i < SENSEVOICE_FRAME_LENGTH; i += 1) {
      frameBuf[i] -= mean;
    }
    for (let i = SENSEVOICE_FRAME_LENGTH - 1; i > 0; i -= 1) {
      frameBuf[i] -= PREEMPH_COEFF * frameBuf[i - 1];
    }
    frameBuf[0] -= PREEMPH_COEFF * frameBuf[0];

    re.fill(0);
    im.fill(0);
    for (let i = 0; i < SENSEVOICE_FRAME_LENGTH; i += 1) {
      re[i] = frameBuf[i] * window[i];
    }
    fft512(re, im);

    for (let k = 0; k <= SENSEVOICE_FFT_SIZE / 2; k += 1) {
      power[k] = re[k] * re[k] + im[k] * im[k];
    }

    const rowOffset = f * SENSEVOICE_NUM_MEL_BINS;
    for (let b = 0; b < SENSEVOICE_NUM_MEL_BINS; b += 1) {
      const { offset, weights } = melBank[b];
      let energy = 0;
      for (let w = 0; w < weights.length; w += 1) {
        energy += power[offset + w] * weights[w];
      }
      out[rowOffset + b] = Math.log(energy > ENERGY_FLOOR ? energy : ENERGY_FLOOR);
    }
  }
  return { data: out, numFrames };
}

/**
 * SenseVoice LFR(m=7, n=6) 拼帧：对齐 sherpa-onnx OfflineSenseVoiceModel::ApplyLFR，
 * 以步长 n 拼接连续 m 帧（不足 m 帧时末帧补齐）。
 */
export function applyLfr(/** @type {any} */ fbankData, /** @type {any} */ numFrames, m = SENSEVOICE_LFR_M, n = SENSEVOICE_LFR_N) {
  if (numFrames <= 0) {
    return { data: new Float32Array(0), numFrames: 0 };
  }
  const dim = SENSEVOICE_NUM_MEL_BINS;
  const outFrames = numFrames < m ? 1 : Math.floor((numFrames - m) / n) + 1;
  const outDim = dim * m;
  const out = new Float32Array(outFrames * outDim);

  for (let i = 0; i < outFrames; i += 1) {
    const start = i * n;
    const outRow = i * outDim;
    for (let k = 0; k < m; k += 1) {
      const srcIdx = Math.min(start + k, numFrames - 1);
      const srcOffset = srcIdx * dim;
      out.set(fbankData.subarray(srcOffset, srcOffset + dim), outRow + k * dim);
    }
  }
  return { data: out, numFrames: outFrames };
}

/**
 * 原地应用 560 维 CMVN：`(feat + negMean) * invStddev`。
 */
export function applyCmvn(/** @type {any} */ lfrData, /** @type {any} */ numFrames, /** @type {any} */ cmvn) {
  const { negMean, invStddev } = cmvn;
  for (let f = 0; f < numFrames; f += 1) {
    const base = f * SENSEVOICE_FEAT_DIM;
    for (let j = 0; j < SENSEVOICE_FEAT_DIM; j += 1) {
      lfrData[base + j] = (lfrData[base + j] + negMean[j]) * invStddev[j];
    }
  }
  return lfrData;
}

/**
 * 端到端特征提取：16kHz PCM -> Fbank(80) -> LFR(7,6) -> CMVN(560)。
 */
export function extractSenseVoiceFeatures(/** @type {any} */ pcm16k, /** @type {any} */ cmvn) {
  const fbank = computeKaldiFbank80(pcm16k);
  if (fbank.numFrames === 0) {
    return { features: new Float32Array(0), numFrames: 0 };
  }
  const lfr = applyLfr(fbank.data, fbank.numFrames);
  applyCmvn(lfr.data, lfr.numFrames, cmvn);
  return { features: lfr.data, numFrames: lfr.numFrames };
}

/**
 * 长音频分段：单段超过 25 秒时在末尾 3 秒窗口内寻能量最低的 100ms 静音谷底切分，防止内存膨胀。
 */
export function splitAudioForSenseVoice(/** @type {any} */ pcm16k, /** @type {any} */ { maxChunkSec = 25, searchWindowSec = 3 } = {}) {
  if (!pcm16k || pcm16k.length === 0) return [];
  const maxSamples = Math.max(SENSEVOICE_SAMPLE_RATE, Math.round(maxChunkSec * SENSEVOICE_SAMPLE_RATE));
  if (pcm16k.length <= maxSamples) return [pcm16k];

  const searchSamples = Math.min(Math.round(searchWindowSec * SENSEVOICE_SAMPLE_RATE), Math.floor(maxSamples / 2));
  const winSize = Math.round(0.1 * SENSEVOICE_SAMPLE_RATE); // 100ms
  const chunks = [];
  let offset = 0;

  while (offset < pcm16k.length) {
    const remaining = pcm16k.length - offset;
    if (remaining <= maxSamples) {
      chunks.push(pcm16k.subarray(offset));
      break;
    }
    const hardEnd = offset + maxSamples;
    const searchStart = Math.max(offset + winSize, hardEnd - searchSamples);
    let bestCut = hardEnd;
    let bestEnergy = Infinity;

    for (let pos = searchStart; pos + winSize <= hardEnd; pos += winSize) {
      let energy = 0;
      for (let i = 0; i < winSize; i += 1) {
        const v = pcm16k[pos + i];
        energy += v * v;
      }
      if (energy < bestEnergy) {
        bestEnergy = energy;
        bestCut = pos + Math.floor(winSize / 2);
      }
    }
    chunks.push(pcm16k.subarray(offset, bestCut));
    offset = bestCut;
  }
  return chunks;
}

const META_TAG_RE = /<\|[^|<>]*\|>/g;
const CJK_CHAR_CLASS = '[\\u4e00-\\u9fff\\u3400-\\u4dbf\\u3000-\\u303f\\uff00-\\uffef]';
const CJK_BETWEEN_SPACE_RE = new RegExp(`(${CJK_CHAR_CLASS})\\s+(?=${CJK_CHAR_CLASS})`, 'g');

/**
 * 清理 SenseVoice 输出中的元标签与 SentencePiece 空格符号。
 */
export function cleanSenseVoiceText(/** @type {any} */ rawText) {
  if (typeof rawText !== 'string' || !rawText) return '';
  return rawText
    .replace(META_TAG_RE, '')
    .replace(/\u2581/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(CJK_BETWEEN_SPACE_RE, '$1')
    .trim();
}

/**
 * SenseVoice CTC 贪心解码：跳过前 4 个查询位（语言/情感/事件/ITN），逐帧 argmax 去重去 blank(0) 并清理文本。
 */
export function decodeSenseVoiceLogits(/** @type {any} */ logits, /** @type {any} */ numSteps, /** @type {any} */ vocabSize, /** @type {any} */ tokens, /** @type {any} */ { skipPrefix = 4, blankId = 0 } = {}) {
  if (!logits || numSteps <= skipPrefix || vocabSize <= 0) return '';
  const pieces = [];
  let prevId = -1;
  for (let t = skipPrefix; t < numSteps; t += 1) {
    const base = t * vocabSize;
    let bestId = 0;
    let bestVal = logits[base];
    for (let v = 1; v < vocabSize; v += 1) {
      const val = logits[base + v];
      if (val > bestVal) {
        bestVal = val;
        bestId = v;
      }
    }
    if (bestId !== prevId) {
      if (bestId !== blankId) {
        const tok = tokens[bestId];
        if (typeof tok === 'string' && tok) {
          pieces.push(tok);
        }
      }
      prevId = bestId;
    }
  }
  return cleanSenseVoiceText(pieces.join(''));
}

/**
 * 将前端传入的语言标识映射为 SenseVoice language ID。
 */
export function resolveSenseVoiceLangId(/** @type {any} */ language) {
  if (typeof language === 'number' && Number.isInteger(language)) return language;
  const key = typeof language === 'string' ? language.trim().toLowerCase() : '';
  if (!key || key === 'auto') return SENSEVOICE_LANG_IDS.auto;
  if (key === 'zh' || key === 'zh-cn' || key === 'chinese') return SENSEVOICE_LANG_IDS.zh;
  if (key === 'en' || key === 'en-us' || key === 'english') return SENSEVOICE_LANG_IDS.en;
  if (key === 'yue' || key === 'cantonese') return SENSEVOICE_LANG_IDS.yue;
  if (key === 'ja' || key === 'japanese') return SENSEVOICE_LANG_IDS.ja;
  if (key === 'ko' || key === 'korean') return SENSEVOICE_LANG_IDS.ko;
  return SENSEVOICE_LANG_IDS.auto;
}
