// @ts-check

/**
 * 语音听写/顺句与评审媒体（`review/`）领域 API 路径单一真源。
 */
export const VOICE_API = Object.freeze({
  streamStatus: '/api/voice/stream/status',
  streamPrepare: '/api/voice/stream/prepare',
  streamSession: '/api/voice/stream/session',
  polishStatus: '/api/voice/polish/status',
  polishPrepare: '/api/voice/polish/prepare',
  polish: '/api/voice/polish',
  summarize: '/api/voice/summarize',
  sttBrowserStatus: '/api/voice/stt-browser/status',
  sttBrowserDownload: '/api/voice/stt-browser/download',
  sttBrowserCancel: '/api/voice/stt-browser/cancel',
  sttBrowserCache: '/api/voice/stt-browser/cache',
  sttBrowserAssetBase: '/api/voice/stt-browser/asset/',
});

/**
 * 组装批注媒体上传/读取路径（`/api/annotations/media?id=...`）。
 * @param {string} id
 * @returns {string}
 */
export function buildAnnotationMediaPath(id) {
  return `/api/annotations/media?id=${encodeURIComponent(id)}`;
}
