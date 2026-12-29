// @ts-check

export const VOICE_PAUSE_POLISH_MS = 900;

/**
 * 前端轻量确定性停顿整理（零延迟同步执行：去明显口头禅/口吃、规整多余标点与空格）。
 */
export function deterministicPausePolishClient(rawText = '') {
  const original = typeof rawText === 'string' ? rawText.trim() : '';
  if (!original) return '';
  const out = original
    .replace(/(?:这个这个|那个那个|就是就是|然后然后|我想我想|就是说就是说)/g, '')
    .replace(/([\u4e00-\u9fff])\1{2,}/g, '$1')
    .replace(/(我|你|他|她|它|把|被|让|给|在|是|的|就|也|都|这|那)\1+/g, '$1')
    .replace(/(?:^|(?<=[，。！？、,.;:!?\s]))(?:嗯+|呃+|额+|啊+|哦+|噢+|哎呀|就是说|怎么说呢|那个|然后呢)(?=[，。！？、,.;:!?\s]|$)/g, '')
    .replace(/^(?:[，、,\s]*(?:嗯+|呃+|额+|啊+|哦+|噢+|那个|就是说|怎么说呢|然后呢))+/, '')
    .replace(/(?:嗯+|呃+)(?=[，。、,\s]?)/g, '')
    .replace(/\s*([，。！？；：、])\s*/g, '$1')
    .replace(/([，,、]){2,}/g, '，')
    .replace(/([。！？]){2,}/g, '$1')
    .replace(/^[，、；：,.;:\s]+/, '')
    .replace(/[，、,\s]+$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return out || original;
}

/**
 * 仅在对应已定稿段指纹仍严格匹配且未触碰 `lockedSegments` 时原地替换为异步顺句文本。
 * @param {string} [baseText]
 * @param {{ start: number, end: number, text: string } | null} [segment]
 * @param {string} [refinedText]
 * @param {any} [lockedSegments]
 */
export function replaceFinalizedSegmentInText(baseText = '', segment = null, refinedText = '', lockedSegments = []) {
  const base = typeof baseText === 'string' ? baseText : '';
  const next = typeof refinedText === 'string' ? refinedText.trim() : '';
  if (!segment || !next || !segment.text || segment.text === next) {
    return { changed: false, text: base, deltaOffset: 0, matchEnd: -1 };
  }
  const locked = Array.isArray(lockedSegments) ? lockedSegments : [];
  if (locked.some(seg => typeof seg === 'string' && seg && (seg.includes(segment.text) || segment.text.includes(seg)))) {
    return { changed: false, text: base, deltaOffset: 0, matchEnd: -1 };
  }
  const { start, end, text: expected } = segment;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > base.length || base.slice(start, end) !== expected) {
    return { changed: false, text: base, deltaOffset: 0, matchEnd: -1 };
  }
  const updated = `${base.slice(0, start)}${next}${base.slice(end)}`;
  return { changed: true, text: updated, deltaOffset: next.length - expected.length, matchEnd: end };
}

/**
 * 创建 0.9s 停顿顺句防抖控制器：
 * - 停顿到达时同步立即执行轻量确定性整理并回调 `onFinalize` 转正深色，零卡顿；
 * - 后台异步调用 `polishFn` 精修，通过 `editVersion` 与段指纹回调 `onRefine` 原地替换；手改打断后静默丢弃过期回包。
 */
export function createPausePolishController(/** @type {any} */ {
  delayMs = VOICE_PAUSE_POLISH_MS,
  polishFn = null,
  getContext = () => ({}),
  onPolishingChange = null,
  onFinalize = null,
  onRefine = null,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  let timer = /** @type {any} */ (null);
  let editVersion = 0;
  let segmentSeq = 0;
  let pendingClause = '';
  let pendingRawSnapshot = '';

  function clearPendingTimer() {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  }

  function invalidate() {
    editVersion += 1;
    pendingClause = '';
    pendingRawSnapshot = '';
    clearPendingTimer();
    onPolishingChange?.(false);
  }

  function schedule(/** @type {any} */ clause, rawSnapshot = '') {
    const trimmed = typeof clause === 'string' ? clause.trim() : '';
    clearPendingTimer();
    pendingClause = trimmed;
    pendingRawSnapshot = typeof rawSnapshot === 'string' ? rawSnapshot.trim() : '';
    if (!trimmed) return;
    const capturedVersion = editVersion;
    timer = setTimer(() => {
      timer = null;
      const targetClause = pendingClause;
      const capturedRaw = pendingRawSnapshot;
      pendingClause = '';
      pendingRawSnapshot = '';
      if (!targetClause || capturedVersion !== editVersion) return;
      const segmentId = `seg-${++segmentSeq}`;
      const immediateText = deterministicPausePolishClient(targetClause) || targetClause;
      onFinalize?.(immediateText, {
        version: capturedVersion,
        source: 'deterministic',
        rawSnapshot: capturedRaw,
        segmentId,
        originalClause: targetClause,
      });
      if (typeof polishFn !== 'function') return;
      const ctx = getContext() || {};
      onPolishingChange?.(true);
      void Promise.resolve(polishFn({
        mode: 'pause',
        text: targetClause,
        hotwords: ctx.hotwords || [],
        lockedSegments: ctx.lockedSegments || [],
        segmentId,
        rawSnapshot: capturedRaw,
      }))
        .then(res => {
          if (capturedVersion !== editVersion || res?.source === 'bypass') return;
          const refinedText = typeof res?.text === 'string' && res.text.trim() ? res.text.trim() : '';
          if (refinedText && refinedText !== immediateText) {
            onRefine?.(refinedText, {
              version: capturedVersion,
              source: res?.source || 'polish',
              rawSnapshot: capturedRaw,
              segmentId,
              previousText: immediateText,
              originalClause: targetClause,
            });
          }
        })
        .catch((/** @type {unknown} */ err) => {
          console.debug?.('[voice-pause-polish] refine failed', err);
        })
        .finally(() => {
          if (capturedVersion === editVersion) onPolishingChange?.(false);
        });
    }, delayMs);
  }

  function consumePending() {
    clearPendingTimer();
    const clause = pendingClause;
    pendingClause = '';
    pendingRawSnapshot = '';
    return clause;
  }

  return {
    schedule,
    invalidate,
    consumePending,
    getVersion: () => editVersion,
    hasPending: () => Boolean(timer !== null || pendingClause),
  };
}
