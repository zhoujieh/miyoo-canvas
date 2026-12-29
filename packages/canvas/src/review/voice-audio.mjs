// @ts-check
export const VOICE_MAX_DURATION_MS = 5 * 60 * 1000;
export const VOICE_WARN_DURATION_MS = 4 * 60 * 1000 + 30 * 1000;
export const VOICE_MAX_BYTES = 10 * 1024 * 1024;
export const VOICE_MIN_DURATION_MS = 1000;
export const VOICE_CONFIRM_CANCEL_MS = 3000;
export const VOICE_AUDIO_BITRATE = 48_000;
export const VOICE_WAVE_BARS = 10;

const RECORDER_MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/mp4;codecs=mp4a.40.2',
];

export function normalizeBaseAudioMime(/** @type {any} */ raw) {
  if (typeof raw !== 'string') return '';
  const base = raw.split(';', 1)[0].trim().toLowerCase();
  if (base === 'audio/webm' || base === 'audio/mp4' || base === 'audio/wav' || base === 'audio/mpeg') {
    return base;
  }
  return '';
}

export function audioExtForMime(/** @type {any} */ raw) {
  const base = normalizeBaseAudioMime(raw);
  if (base === 'audio/mp4') return 'm4a';
  if (base === 'audio/wav') return 'wav';
  if (base === 'audio/mpeg') return 'mp3';
  return 'webm';
}

export function isVoiceRecordingSupported(win = typeof window !== 'undefined' ? window : null) {
  return Boolean(
    win?.navigator?.mediaDevices?.getUserMedia
    && typeof win?.MediaRecorder === 'function',
  );
}

export function pickRecorderMimeType(mediaRecorderClass = typeof MediaRecorder !== 'undefined' ? MediaRecorder : null) {
  if (!mediaRecorderClass || typeof mediaRecorderClass.isTypeSupported !== 'function') {
    return 'audio/webm';
  }
  for (const candidate of RECORDER_MIME_CANDIDATES) {
    if (mediaRecorderClass.isTypeSupported(candidate)) return candidate;
  }
  return '';
}

export function isOpenAiCompatibleVoiceUrl(/** @type {any} */ apiBaseUrl, model = '') {
  const raw = String(apiBaseUrl || '').trim().toLowerCase();
  if (!raw) return false;
  if (raw.includes('/chat/completions')) return true;
  if (raw.includes('generativelanguage.googleapis.com') || raw.includes('/models/') || raw.includes(':generatecontent')) {
    return false;
  }
  const normalizedModel = String(model || '').trim().toLowerCase();
  if (normalizedModel.startsWith('gemini')) return false;
  return true;
}

/**
 * 将单声道浮点采样数组编码为标准 16-bit PCM RIFF/WAVE Uint8Array。
 */
export function encodeMonoPcm16Wav(/** @type {any} */ samples, sampleRate = 16000) {
  const length = samples.length;
  const dataBytes = length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeAscii = (/** @type {any} */ offset, /** @type {any} */ text) => {
    for (let i = 0; i < text.length; i += 1) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] || 0));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }
  return new Uint8Array(buffer);
}

/**
 * 使用 WebAudio OfflineAudioContext 将浏览器录制的 WebM/MP4 音频解码并重采样为 16kHz 单声道 Float32Array PCM。
 */
export async function decodeAudioBlobToPcm16k(/** @type {any} */ blob, targetSampleRate = 16000) {
  const AudioCtx = typeof AudioContext !== 'undefined' ? AudioContext : /** @type {any} */ (globalThis).webkitAudioContext;
  const OfflineCtx = typeof OfflineAudioContext !== 'undefined' ? OfflineAudioContext : /** @type {any} */ (globalThis).webkitOfflineAudioContext;
  if (!AudioCtx || !OfflineCtx) {
    throw new Error('当前浏览器不支持音频重采样');
  }
  const arrayBuffer = await blob.arrayBuffer();
  const decodeCtx = new AudioCtx();
  let decoded;
  try {
    decoded = await decodeCtx.decodeAudioData(arrayBuffer.slice(0));
  } finally {
    await decodeCtx.close().catch((/** @type {unknown} */ err) => { console.debug?.("[voice-audio] close", err); });
  }
  const frameCount = Math.max(1, Math.ceil(decoded.duration * targetSampleRate));
  const offline = new OfflineCtx(1, frameCount, targetSampleRate);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start(0);
  const rendered = await offline.startRendering();
  return new Float32Array(rendered.getChannelData(0));
}

/**
 * 使用 WebAudio OfflineAudioContext 将浏览器录制的 WebM/MP4 音频轻量重采样为 16kHz 单声道 16-bit WAV，
 * 供 OpenAI Chat Completions `input_audio` 兼容端点使用（回听附件仍保留原始小体积 WebM/M4A）。
 */
export async function transcodeAudioBlobToWav(/** @type {any} */ blob, targetSampleRate = 16000) {
  const pcm = await decodeAudioBlobToPcm16k(blob, targetSampleRate);
  const wavBytes = encodeMonoPcm16Wav(pcm, targetSampleRate);
  return new Blob([wavBytes], { type: 'audio/wav' });
}

/**
 * 启动麦克风采集：MediaRecorder 与 AnalyserNode（禁连 destination）共用同一条 MediaStream，
 * 结束或取消时幂等释放全部音轨与 AudioContext。
 */
export async function startVoiceCapture(/** @type {any} */ {
  onLevels,
  onBytesRecorded,
  onTrackEnded,
  onError,
} = {}) {
  if (!isVoiceRecordingSupported()) {
    throw new Error('当前浏览器不支持语音录制');
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const preferredMime = pickRecorderMimeType();
  const options = {
    audioBitsPerSecond: VOICE_AUDIO_BITRATE,
    ...(preferredMime ? { mimeType: preferredMime } : {}),
  };
  /** @type {any} */
  let recorder;
  try {
    recorder = new MediaRecorder(stream, options);
  } catch (error) {
    for (const track of stream.getTracks()) track.stop();
    throw error;
  }

  const chunks = /** @type {any[]} */ ([]);
  let totalBytes = 0;
  let disposed = false;
  let rafId = /** @type {any} */ (null);
  let audioCtx = /** @type {any} */ (null);

  // AnalyserNode 仅用于实时声波可视化，绝不连接 audioCtx.destination（防啸叫与回声）
  const AudioCtx = typeof AudioContext !== 'undefined' ? AudioContext : /** @type {any} */ (globalThis).webkitAudioContext;
  if (AudioCtx && typeof onLevels === 'function') {
    try {
      audioCtx = new AudioCtx();
      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 64;
      analyser.smoothingTimeConstant = 0.72;
      source.connect(analyser);
      const freqData = new Uint8Array(analyser.frequencyBinCount);
      const step = () => {
        if (disposed) return;
        analyser.getByteFrequencyData(freqData);
        const levels = [];
        const bucketSize = Math.max(1, Math.floor(freqData.length / VOICE_WAVE_BARS));
        for (let i = 0; i < VOICE_WAVE_BARS; i += 1) {
          let sum = 0;
          for (let j = 0; j < bucketSize; j += 1) {
            sum += freqData[i * bucketSize + j] || 0;
          }
          const avg = sum / (bucketSize * 255);
          levels.push(Math.max(0.18, Math.min(1, avg * 1.45 + 0.16)));
        }
        onLevels(levels);
        rafId = requestAnimationFrame(step);
      };
      rafId = requestAnimationFrame(step);
    } catch {
      // 音频分析上下文初始化失败不阻断录音主链路。
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    for (const track of stream.getTracks()) {
      track.removeEventListener?.('ended', handleTrackEnded);
      track.stop();
    }
    if (audioCtx) {
      const ctx = audioCtx;
      audioCtx = null;
      void ctx.close().catch((/** @type {unknown} */ err) => { console.debug?.("[voice-audio] close", err); });
    }
  }

  const handleTrackEnded = () => {
    if (disposed) return;
    onTrackEnded?.();
  };
  for (const track of stream.getAudioTracks()) {
    track.addEventListener?.('ended', handleTrackEnded);
  }

  recorder.ondataavailable = (/** @type {any} */ event) => {
    if (event.data && event.data.size > 0) {
      chunks.push(event.data);
      totalBytes += event.data.size;
      onBytesRecorded?.(totalBytes);
    }
  };
  recorder.onerror = (/** @type {any} */ event) => {
    onError?.(event?.error || new Error('录音设备发生异常'));
  };

  const resolvedMime = normalizeBaseAudioMime(recorder.mimeType || preferredMime) || 'audio/webm';
  recorder.start(250);

  function stop() {
    return new Promise(resolve => {
      if (recorder.state === 'inactive') {
        const blob = new Blob(chunks, { type: resolvedMime });
        dispose();
        resolve({ blob, mime: resolvedMime });
        return;
      }
      recorder.onstop = () => {
        const blob = new Blob(chunks, { type: resolvedMime });
        dispose();
        resolve({ blob, mime: resolvedMime });
      };
      try {
        recorder.stop();
      } catch {
        const blob = new Blob(chunks, { type: resolvedMime });
        dispose();
        resolve({ blob, mime: resolvedMime });
      }
    });
  }

  function cancel() {
    recorder.onstop = null;
    if (recorder.state !== 'inactive') {
      try { recorder.stop(); } catch { /* 已停止忽略 */ }
    }
    chunks.length = 0;
    dispose();
  }

  return {
    mimeType: resolvedMime,
    stop,
    cancel,
    dispose,
  };
}
