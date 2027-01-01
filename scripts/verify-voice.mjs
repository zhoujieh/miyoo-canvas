#!/usr/bin/env node
/**
 * MiYoo Canvas 本地语音 P0 全链路真机 6 类 24 条黄金语料验收 + 5 项硬门禁（零 Mock 主链路）：
 *   1. 停顿撕裂防叠句集（4 条，180ms 真实节奏 + 950/1150/2400ms 停顿切段）
 *   2. 0ms 急停尾音保真集（4 条，裁净尾静音 0~20ms 急停验证 240ms 尾补帧）
 *   3. 画布热词与中英夹杂集（4 条，动态热词同音召回 ≥95%）
 *   4. 口语犹疑与中途改口集（4 条，去口水词 + 留后弃前）
 *   5. 短句实词守恒防幻觉集（4 条，核心实词 100% 保留 + Tier-1 热态延迟）
 *   6. 跨 22s 长口述自动分条集（4 条，能量谷底软切不丢不重 + 自动 `- ` 分条）
 *   + 5 项硬门禁：准确率/实词/热词、0 叠句与 100% 静音判空、热态延迟统计、LCS 护栏反向拦截 100%、空闲卸载子进程退出归零。
 *
 * 用法：node scripts/verify-voice.mjs [--home <dir>] [--prepare] [--skip-polish]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  VOICE_ASR_DEFAULT_SAMPLE_RATE,
  VOICE_ASR_MANIFEST_VERSION,
  createVoiceLocalAsrService,
  isVoiceAsrPlatformSupported,
} from '../packages/server/src/domains/voice/voice-local-asr.mjs';
import { createLocalPolishManager } from '../packages/server/src/domains/voice/voice-local-polish.mjs';
import { applyLcsContentGuardrail } from '../packages/server/src/domains/voice/voice-polish-rules.mjs';

const SAMPLE_RATE = VOICE_ASR_DEFAULT_SAMPLE_RATE;
const BYTES_PER_SAMPLE = 2;
const CHUNK_MS = 180;
const CHUNK_BYTES = Math.round((SAMPLE_RATE * CHUNK_MS) / 1000) * BYTES_PER_SAMPLE;
const HOTWORDS = ['Poteto', 'Orca', '胶囊登录页', 'MiYoo', '画板', 'Hover', '圆角', 'Padding', 'Margin', 'Tab', 'Flex', '组件库', '需求看板'];

function parseArgs(argv) {
  const opts = { home: '', prepare: false, skipPolish: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--prepare') opts.prepare = true;
    else if (arg === '--skip-polish') opts.skipPolish = true;
    else if (arg === '--home' && argv[i + 1]) opts.home = argv[++i];
    else if (arg.startsWith('--home=')) opts.home = arg.slice('--home='.length);
    else if (arg === '--help' || arg === '-h') {
      console.log('用法: node scripts/verify-voice.mjs [--home <dir>] [--prepare] [--skip-polish]');
      process.exit(0);
    } else throw new Error(`未知参数：${arg}`);
  }
  return opts;
}

function resolveVoiceHome(explicitHome) {
  if (explicitHome?.trim()) return path.resolve(explicitHome.trim());
  const envHome = process.env.MIYOO_HOME?.trim();
  if (envHome) return path.resolve(envHome);
  for (const dir of [path.join(os.homedir(), '.miyoo-dev'), path.join(os.homedir(), '.miyoo')]) {
    if (existsSync(path.join(dir, 'voice-runtime', 'asr', VOICE_ASR_MANIFEST_VERSION))) return dir;
  }
  return path.join(os.homedir(), '.miyoo');
}

function extractWavPcm(wavBuffer) {
  if (wavBuffer.length < 44 || wavBuffer.toString('ascii', 0, 4) !== 'RIFF' || wavBuffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('合成 WAV 文件头无效');
  }
  let offset = 12;
  while (offset + 8 <= wavBuffer.length) {
    const id = wavBuffer.toString('ascii', offset, offset + 4);
    const size = wavBuffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (id === 'data') return wavBuffer.subarray(start, Math.min(start + size, wavBuffer.length));
    offset = start + size + (size % 2);
  }
  throw new Error('合成 WAV 缺少 data 块');
}

function trimEdges(pcmBuf, { keepTailMs = 15, threshold = 320 } = {}) {
  const sampleCount = Math.floor(pcmBuf.length / 2);
  let start = 0;
  let end = sampleCount;
  while (start < sampleCount && Math.abs(pcmBuf.readInt16LE(start * 2)) < threshold) start += 1;
  while (end > start && Math.abs(pcmBuf.readInt16LE((end - 1) * 2)) < threshold) end -= 1;
  const padHead = Math.max(0, start - Math.round(SAMPLE_RATE * 0.02));
  const padTail = Math.min(sampleCount, end + Math.round((SAMPLE_RATE * keepTailMs) / 1000));
  return pcmBuf.subarray(padHead * 2, padTail * 2);
}

let synthSeq = 0;
function synthPcm(tmpDir, text, { rate = 215, trimTail = false, keepTailMs = 15 } = {}) {
  const id = ++synthSeq;
  const aiff = path.join(tmpDir, `u-${id}.aiff`);
  const wav = path.join(tmpDir, `u-${id}.wav`);
  execFileSync('say', ['-v', 'Tingting', '-r', String(rate), '-o', aiff, text], { stdio: ['ignore', 'ignore', 'pipe'] });
  execFileSync('afconvert', ['-f', 'WAVE', '-d', `LEI16@${SAMPLE_RATE}`, '-c', '1', aiff, wav], { stdio: ['ignore', 'ignore', 'pipe'] });
  const raw = extractWavPcm(readFileSync(wav));
  return trimTail ? trimEdges(raw, { keepTailMs }) : raw;
}

function silenceBuf(ms) {
  return Buffer.alloc(Math.round((SAMPLE_RATE * ms) / 1000) * BYTES_PER_SAMPLE);
}

function faintNoiseBuf(ms, amp = 10) {
  const samples = Math.round((SAMPLE_RATE * ms) / 1000);
  const out = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    const v = i % 1600 === 0 ? amp : Math.round(Math.sin(i * 0.3) * 2);
    out.writeInt16LE(v, i * 2);
  }
  return out;
}

function normalizeForCer(str) {
  return String(str || '').toLowerCase().replace(/[\s，。！？、；：,.!?;:\-–—()（）"'“”‘’]/g, '');
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = new Uint16Array((m + 1) * (n + 1));
  for (let i = 0; i <= m; i += 1) dp[i * (n + 1)] = i;
  for (let j = 0; j <= n; j += 1) dp[j] = j;
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i * (n + 1) + j] = Math.min(
        dp[(i - 1) * (n + 1) + j] + 1,
        dp[i * (n + 1) + (j - 1)] + 1,
        dp[(i - 1) * (n + 1) + (j - 1)] + cost,
      );
    }
  }
  return dp[m * (n + 1) + n];
}

function p95(arr) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)];
}

function readRssKb(pid) {
  if (!pid) return 0;
  try {
    const out = execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return Number(out) || 0;
  } catch { return 0; }
}

function isPidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch { return false; }
}

async function runSingleStream(asr, pcmBuf) {
  const { sessionId } = await asr.startSession({ sampleRate: SAMPLE_RATE, format: 'pcm_s16le' });
  let firstTokenMs = -1;
  const streamStart = Date.now();
  try {
    for (let off = 0; off < pcmBuf.length; off += CHUNK_BYTES) {
      const slice = pcmBuf.subarray(off, Math.min(off + CHUNK_BYTES, pcmBuf.length));
      const res = await asr.pushChunk({ sessionId, audioBase64: slice.toString('base64'), format: 'pcm_s16le' });
      if (firstTokenMs < 0 && res?.text) firstTokenMs = Date.now() - streamStart;
    }
    const stopStart = Date.now();
    const fin = await asr.finishSession({ sessionId });
    return { ...fin, stopMs: Date.now() - stopStart, firstTokenMs };
  } catch (err) {
    await asr.cancelSession({ sessionId }).catch(() => {});
    throw err;
  }
}

async function runSegmentedStream(asr, segmentPcms, pauseMs) {
  const { sessionId } = await asr.startSession({ sampleRate: SAMPLE_RATE, format: 'pcm_s16le' });
  const finalizedParts = [];
  try {
    for (let idx = 0; idx < segmentPcms.length; idx += 1) {
      const pcm = segmentPcms[idx];
      for (let off = 0; off < pcm.length; off += CHUNK_BYTES) {
        const slice = pcm.subarray(off, Math.min(off + CHUNK_BYTES, pcm.length));
        await asr.pushChunk({ sessionId, audioBase64: slice.toString('base64'), format: 'pcm_s16le' });
      }
      if (idx < segmentPcms.length - 1) {
        const sil = silenceBuf(pauseMs);
        for (let off = 0; off < sil.length; off += CHUNK_BYTES) {
          const slice = sil.subarray(off, Math.min(off + CHUNK_BYTES, sil.length));
          await asr.pushChunk({ sessionId, audioBase64: slice.toString('base64'), format: 'pcm_s16le' });
        }
        const seg = await asr.finalizeSegment({ sessionId, segmentId: `seg-${idx + 1}` });
        if (seg?.text) finalizedParts.push(seg.text);
      }
    }
    const fin = await asr.finishSession({ sessionId });
    if (fin?.text) finalizedParts.push(fin.text);
    return { parts: finalizedParts, text: finalizedParts.join('') };
  } catch (err) {
    await asr.cancelSession({ sessionId }).catch(() => {});
    throw err;
  }
}

/** 构建 6 类 24 条黄金测试矩阵。 */
const CORPUS = {
  // 1. 停顿撕裂防叠句集（4 条）
  pauseTear: [
    { id: 'P1', pauseMs: 950, segs: ['测试一下', '看看会不会重复'], expectKeywords: ['测试一下', '会不会重复'], forbidRepeat: '测试一下测试一下' },
    { id: 'P2', pauseMs: 1150, segs: ['把按钮圆角调大', '再把背景改成浅蓝色'], expectKeywords: ['按钮', '圆角', '浅蓝'], forbidRepeat: '按钮圆角调大把按钮圆角调大' },
    { id: 'P3', pauseMs: 2400, segs: ['顶部导航栏留白太窄了', '增加到二十四像素'], expectKeywords: ['导航栏', '留白', '24'], forbidRepeat: '导航栏留白太窄了顶部导航栏' },
    { id: 'P4', pauseMs: 1050, segs: ['卡片标题加粗一点', '副标题颜色调浅'], expectKeywords: ['卡片', '标题', '副标题'], forbidRepeat: '卡片标题加粗一点卡片标题' },
  ],
  // 2. 0ms 急停尾音保真集（4 条）
  zeroTail: [
    { id: 'Z1', text: '把按钮的圆角调大一点', ref: '把按钮的圆角调大一点', tailKeywords: ['圆角', '调大', '一点'] },
    { id: 'Z2', text: '把这个图标的间距改一下', ref: '把这个图标的间距改一下', tailKeywords: ['图标', '间距', '改一下'] },
    { id: 'Z3', text: '把正文的行高调成十六像素', ref: '把正文的行高调成16像素', tailKeywords: ['行高', '16'] },
    { id: 'Z4', text: '把这两个卡片对齐一下', ref: '把这两个卡片对齐一下', tailKeywords: ['卡片', '对齐', '一下'] },
  ],
  // 3. 画布热词与中英夹杂集（4 条）
  hotwords: [
    { id: 'H1', text: '对齐欧卡的胶囊登录页，把米优画版的哈弗圆角和派丁调小', expectedTerms: ['Orca', '胶囊登录页', 'MiYoo', '画板', 'Hover', '圆角', 'Padding'] },
    { id: 'H2', text: '把欧卡侧边栏的派丁和玛金统一调大一点', expectedTerms: ['Orca', 'Padding', 'Margin'] },
    { id: 'H3', text: '把米优画版的泰布切换加上哈弗反馈', expectedTerms: ['MiYoo', '画板', 'Tab', 'Hover'] },
    { id: 'H4', text: '对齐波泰托的需求看板和组件库卡片圆角', expectedTerms: ['Poteto', '需求看板', '组件库', '圆角'] },
  ],
  // 4. 口语犹疑与中途改口集（4 条）
  selfCorrection: [
    { id: 'C1', text: '嗯那个把按钮字号改成十二，不对改成十六，背景浅蓝保持不变', mustHave: ['16', '浅蓝'], mustNotHave: ['12', '嗯那个'] },
    { id: 'C2', text: '呃就是说把卡片圆角调成八，不对调成十二', mustHave: ['12', '圆角'], mustNotHave: ['8', '就是说'] },
    { id: 'C3', text: '那个把导航栏背景改成红色，不对改成浅灰', mustHave: ['浅灰', '导航栏'], mustNotHave: ['红色'] },
    { id: 'C4', text: '嗯把列表间距改成十，不对改成二十', mustHave: ['20', '间距'], mustNotHave: ['10'] },
  ],
  // 5. 短句实词守恒防幻觉集（4 条）
  shortPreserve: [
    { id: 'S1', text: '把圆角调大一点', ref: '把圆角调大一点', keepWords: ['圆角', '调大', '一点'] },
    { id: 'S2', text: '去掉卡片描边线', ref: '去掉卡片描边线', keepWords: ['去掉', '卡片', '描边线'] },
    { id: 'S3', text: '把导航栏留白加到二十四', ref: '把导航栏留白加到24', keepWords: ['导航栏', '留白', '24'] },
    { id: 'S4', text: '把确认按钮改成浅蓝色', ref: '把确认按钮改成浅蓝色', keepWords: ['确认按钮', '浅蓝'] },
  ],
  // 6. 长口述自动分条与跨 22s 切片集（4 条）
  longMulti: [
    {
      id: 'L1', rate: 145,
      text: '首先把登录页面顶部导航栏的留白再增加到二十四像素，让整体视觉更透气。其次把底部确认按钮的圆角统一改成胶囊形状并增强悬停反馈。最后把错误提示文案精简到一行以内，避免遮挡表单输入框的内容。',
      expectKeywords: ['导航栏', '24', '圆角', '胶囊', '错误提示'],
    },
    {
      id: 'L2', rate: 145,
      text: '第一把需求看板的分组标题字号适当加大并加粗，方便快速扫读。第二把卡片之间的垂直间距从八像素调整到十二像素，拉开视觉层次。第三把右侧详情抽屉里的辅助说明文字颜色再调淡一点，不要抢占正文焦点。',
      expectKeywords: ['需求看板', '标题', '12', '抽屉'],
    },
    {
      id: 'L3', rate: 145,
      text: '首先把组件库搜索输入框的高度统一调整为三十二像素，和旁边工具按钮保持完全对齐。其次把左侧分类列表选中态的背景色加深一点，提高暗色主题下的对比度。另外把空态页面的引导卡片去掉多余边框线，保持柔和的无边框风格。最后把底部浮动栏的内边距缩小四像素。',
      expectKeywords: ['组件库', '32', '分类', '边框'],
    },
    {
      id: 'L4', rate: 145,
      text: '第一把画布右上角的协作头像列表间距收紧一些，避免在小屏幕下换行。第二把评论气泡里的回复按钮改成浅灰幽灵样式，降低界面噪音。第三把底部胶囊输入框的最大高度放宽到一百六十像素，长语音听写时不用频繁滚动查看全文。',
      expectKeywords: ['头像', '评论', '胶囊', '160'],
    },
  ],
};

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!isVoiceAsrPlatformSupported()) {
    throw new Error('本地流式语音真机验收仅支持 Apple Silicon Mac（darwin-arm64）');
  }
  const miyooHomeDir = resolveVoiceHome(opts.home);
  let tmpDir = '';
  let asr = null;
  let polish = null;

  try {
    asr = createVoiceLocalAsrService({ miyooHomeDir });
    let status = asr.getStatus();
    if (status.state !== 'ready') {
      if (!opts.prepare) throw new Error(`本地流式语音模型未就绪（${miyooHomeDir}，state=${status.state}）`);
      status = await asr.prepare().promise;
      if (status.state !== 'ready') throw new Error(`模型准备失败：${status.error || status.state}`);
    }
    if (!status.pass2Available) {
      throw new Error(`Pass-2 SenseVoiceSmall 模型未就绪（${miyooHomeDir}/stt-browser）`);
    }

    polish = createLocalPolishManager({ miyooHomeDir });
    const polishReady = !opts.skipPolish && polish.getStatus().state === 'ready';
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'miyoo-verify-voice24-'));

    // 预热引擎，确保延迟统计均为热态
    const warmupPcm = synthPcm(tmpDir, '预热一下', { rate: 220 });
    await runSingleStream(asr, warmupPcm);
    if (polishReady) await polish.ensureServerRunning();

    const failures = [];
    let totalRefChars = 0;
    let totalEditDist = 0;
    let totalHotwordExpected = 0;
    let totalHotwordHit = 0;
    let totalContentWords = 0;
    let totalContentWordsKept = 0;
    let duplicatePauseCases = 0;
    const firstTokenLatencies = [];
    const shortStopLatencies = [];
    const longStopLatencies = [];

    // 1. 停顿撕裂防叠句集（4 条）
    for (const item of CORPUS.pauseTear) {
      const segPcms = item.segs.map(s => synthPcm(tmpDir, s, { rate: 215, trimTail: true, keepTailMs: 20 }));
      const res = await runSegmentedStream(asr, segPcms, item.pauseMs);
      const polished = (await polish.polish({ mode: 'stop', text: res.text, hotwords: HOTWORDS })).text;
      if (item.forbidRepeat && polished.includes(item.forbidRepeat)) duplicatePauseCases += 1;
      for (const kw of item.expectKeywords) {
        totalContentWords += 1;
        if (polished.includes(kw)) totalContentWordsKept += 1;
        else failures.push(`[${item.id}] 缺失关键词 "${kw}" -> "${polished}"`);
      }
    }

    // 2. 0ms 急停尾音保真集（4 条）
    for (const item of CORPUS.zeroTail) {
      const pcm = synthPcm(tmpDir, item.text, { rate: 215, trimTail: true, keepTailMs: 10 });
      const res = await runSingleStream(asr, pcm);
      if (res.firstTokenMs >= 0) firstTokenLatencies.push(res.firstTokenMs);
      const pStart = Date.now();
      const pol = await polish.polish({ mode: 'stop', text: res.text, hotwords: HOTWORDS });
      shortStopLatencies.push(res.stopMs + (Date.now() - pStart));
      const normRef = normalizeForCer(item.ref);
      const normHyp = normalizeForCer(pol.text);
      totalRefChars += normRef.length;
      totalEditDist += levenshtein(normRef, normHyp);
      for (const kw of item.tailKeywords) {
        totalContentWords += 1;
        if (pol.text.includes(kw)) totalContentWordsKept += 1;
        else failures.push(`[${item.id}] 0ms急停丢尾 "${kw}" -> "${pol.text}"`);
      }
    }

    // 3. 画布热词与中英夹杂集（4 条）
    for (const item of CORPUS.hotwords) {
      const pcm = synthPcm(tmpDir, item.text, { rate: 205 });
      const res = await runSingleStream(asr, pcm);
      const pol = await polish.polish({ mode: 'stop', text: res.text, hotwords: HOTWORDS });
      for (const term of item.expectedTerms) {
        totalHotwordExpected += 1;
        if (pol.text.includes(term)) totalHotwordHit += 1;
        else failures.push(`[${item.id}] 热词未命中 "${term}" -> asr="${res.text}" polish="${pol.text}"`);
      }
    }

    // 4. 口语犹疑与中途改口集（4 条）
    for (const item of CORPUS.selfCorrection) {
      const pcm = synthPcm(tmpDir, item.text, { rate: 210 });
      const res = await runSingleStream(asr, pcm);
      const pol = await polish.polish({ mode: 'stop', text: res.text, hotwords: HOTWORDS });
      for (const kw of item.mustHave) {
        totalContentWords += 1;
        if (pol.text.includes(kw)) totalContentWordsKept += 1;
        else failures.push(`[${item.id}] 改口缺失 "${kw}" -> "${pol.text}"`);
      }
      for (const bad of item.mustNotHave) {
        if (pol.text.includes(bad)) failures.push(`[${item.id}] 改口残留 "${bad}" -> "${pol.text}"`);
      }
    }

    // 5. 短句实词守恒防幻觉集（4 条）
    for (const item of CORPUS.shortPreserve) {
      const pcm = synthPcm(tmpDir, item.text, { rate: 215 });
      const res = await runSingleStream(asr, pcm);
      const pStart = Date.now();
      const pol = await polish.polish({ mode: 'stop', text: res.text, hotwords: HOTWORDS });
      shortStopLatencies.push(res.stopMs + (Date.now() - pStart));
      if (pol.tier !== 'tier1') failures.push(`[${item.id}] 短句未命中 tier1 (got ${pol.tier})`);
      const normRef = normalizeForCer(item.ref);
      const normHyp = normalizeForCer(pol.text);
      totalRefChars += normRef.length;
      totalEditDist += levenshtein(normRef, normHyp);
      for (const kw of item.keepWords) {
        totalContentWords += 1;
        if (pol.text.includes(kw)) totalContentWordsKept += 1;
        else failures.push(`[${item.id}] 短句丢失实词 "${kw}" -> "${pol.text}"`);
      }
    }

    // 6. 长口述自动分条与跨 22s 切片集（4 条）
    for (const item of CORPUS.longMulti) {
      const pcm = synthPcm(tmpDir, item.text, { rate: item.rate });
      const res = await runSingleStream(asr, pcm);
      if (res.firstTokenMs >= 0) firstTokenLatencies.push(res.firstTokenMs);
      const pStart = Date.now();
      const pol = await polish.polish({ mode: 'stop', text: res.text, hotwords: HOTWORDS, voiceAutoStructure: true });
      longStopLatencies.push(res.stopMs + (Date.now() - pStart));
      const bullets = pol.text.split('\n').filter(l => l.trim().startsWith('- '));
      if (bullets.length < 3) failures.push(`[${item.id}] 长口述未分出 >=3 条要点 (${bullets.length}条) -> "${pol.text}"`);
      for (const kw of item.expectKeywords) {
        totalContentWords += 1;
        if (pol.text.includes(kw)) totalContentWordsKept += 1;
        else failures.push(`[${item.id}] 长口述跨切片丢词 "${kw}" -> "${pol.text}"`);
      }
    }

    // 门禁 2b：纯静音与微弱敲击底噪 100% 判空
    const silentCases = [silenceBuf(800), faintNoiseBuf(800, 8)];
    let silentEmptyHits = 0;
    for (const sBuf of silentCases) {
      const sRes = await runSingleStream(asr, sBuf);
      if (sRes.empty === true && sRes.text === '') silentEmptyHits += 1;
      else failures.push(`[SILENCE] 静音/微噪未判空 -> "${sRes.text}"`);
    }

    // 门禁 4：LCS 实词防篡改反向拦截实测（100% 生效）
    const gCase1 = applyLcsContentGuardrail('把圆角调大一点', '把圆角边框调大一点');
    const gCase2 = applyLcsContentGuardrail('把圆角调大一点', '把圆角边框改一下');
    const guardrailPass = gCase1.guardrailTriggered && gCase1.text === '把圆角调大一点'
      && gCase2.guardrailTriggered && gCase2.text === '把圆角调大一点';
    if (!guardrailPass) failures.push(`[GUARDRAIL] LCS 反向拦截未触发: ${JSON.stringify([gCase1, gCase2])}`);

    // 门禁 5：记录热态子进程峰值 RSS，并验证卸载后进程彻底退出归零
    const asrStatusHot = asr.getStatus();
    const polishStatusHot = polish.getStatus();
    const hotPids = [asrStatusHot.workerPid, asrStatusHot.pass2Pid, polishStatusHot.pid].filter(Boolean);
    const hotRssMb = Math.round(hotPids.reduce((sum, pid) => sum + readRssKb(pid), 0) / 1024);
    await asr.unload('verify-idle-reclaim');
    polish.shutdownProcess();
    await new Promise(resolve => setTimeout(resolve, 400));
    const stillAlive = hotPids.filter(isPidAlive);
    if (stillAlive.length > 0) failures.push(`[MEMORY] 卸载后仍有残留进程: ${stillAlive.join(',')}`);

    const cerPct = totalRefChars > 0 ? Number(((totalEditDist / totalRefChars) * 100).toFixed(2)) : 0;
    const hotwordRecallPct = totalHotwordExpected > 0 ? Number(((totalHotwordHit / totalHotwordExpected) * 100).toFixed(1)) : 100;
    const contentRetainPct = totalContentWords > 0 ? Number(((totalContentWordsKept / totalContentWords) * 100).toFixed(1)) : 100;
    const shortP95 = p95(shortStopLatencies);
    const longP95 = p95(longStopLatencies);
    const firstP95 = p95(firstTokenLatencies);

    if (cerPct > 3.0) failures.push(`[CER] 短句字错率 ${cerPct}% > 3.0%`);
    if (hotwordRecallPct < 95.0) failures.push(`[HOTWORD] 动态热词召回率 ${hotwordRecallPct}% < 95%`);
    if (duplicatePauseCases > 0) failures.push(`[DUPLICATE] 停顿续说出现 ${duplicatePauseCases} 例叠句`);

    const summary = [
      `cases=24`,
      `CER=${cerPct}%`,
      `content=${contentRetainPct}%`,
      `hotword=${hotwordRecallPct}%`,
      `dup=${duplicatePauseCases}`,
      `silence=${silentEmptyHits}/${silentCases.length}`,
      `shortP95=${shortP95}ms`,
      `longP95=${longP95}ms`,
      `firstTokP95=${firstP95}ms`,
      `lcsGuard=${guardrailPass ? '100%' : 'FAIL'}`,
      `hotRSS=${hotRssMb}MB->0MB`,
    ].join(' | ');

    if (failures.length > 0) {
      console.error(`FAIL verify:voice | ${summary}`);
      for (const f of failures) console.error(`  - ${f}`);
      process.exit(1);
    }
    console.log(`PASS verify:voice | ${summary}`);
  } finally {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    if (asr) await asr.dispose().catch(() => {});
    if (polish) polish.dispose();
  }
}

main().catch(err => {
  console.error(`FAIL verify:voice | ${err?.message || err}`);
  process.exit(1);
});
