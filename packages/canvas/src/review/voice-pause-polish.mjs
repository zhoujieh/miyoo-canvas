// @ts-check

export const VOICE_PAUSE_POLISH_MS = 750;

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
 * 创建 750ms 停顿按段定稿 + 分层纠偏防抖控制器：
 * - 当提供 `finalizeSegmentFn`（本地流式 + Pass-2）时，停顿 750ms 触发服务端按段 Pass-2 高清定稿，
 *   直写 `finalText` 并清空灰字，随后按 Tier-1/2/3 执行纠偏；
 * - 无 `finalizeSegmentFn`（浏览器听写降级）时，同步轻量整理后异步精修；
 * - 手改或重新开录通过 `editVersion` 作废过期在途回包。
 */
export function createPausePolishController(/** @type {any} */ {
  delayMs = VOICE_PAUSE_POLISH_MS,
  finalizeSegmentFn = null,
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

  function clearPendingTimer() {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  }

  function invalidate() {
    editVersion += 1;
    pendingClause = '';
    clearPendingTimer();
    onPolishingChange?.(false);
  }

  function runAsyncPolish(/** @type {string} */ baseText, /** @type {string} */ segmentId, /** @type {number} */ capturedVersion) {
    if (typeof polishFn !== 'function' || !baseText) return;
    const ctx = getContext() || {};
    onPolishingChange?.(true);
    void Promise.resolve(polishFn({ mode: 'pause', text: baseText, hotwords: ctx.hotwords || [], lockedSegments: ctx.lockedSegments || [], segmentId }))
      .then(res => {
        if (capturedVersion !== editVersion || res?.source === 'bypass') return;
        const refinedText = typeof res?.text === 'string' && res.text.trim() ? res.text.trim() : '';
        if (refinedText && refinedText !== baseText) {
          onRefine?.(refinedText, { version: capturedVersion, source: res?.source || 'polish', tier: res?.tier || 'tier1', segmentId, previousText: baseText, rawText: baseText });
        }
      })
      .catch((/** @type {unknown} */ err) => { console.debug?.('[voice-pause-polish] refine failed', err); })
      .finally(() => { if (capturedVersion === editVersion) onPolishingChange?.(false); });
  }

  function schedule(/** @type {any} */ clause) {
    const trimmed = typeof clause === 'string' ? clause.trim() : '';
    clearPendingTimer();
    pendingClause = trimmed;
    if (!trimmed) return;
    const capturedVersion = editVersion;
    timer = setTimer(() => {
      timer = null;
      const targetClause = pendingClause;
      pendingClause = '';
      if (!targetClause || capturedVersion !== editVersion) return;
      const segmentId = `seg-${++segmentSeq}`;
      if (typeof finalizeSegmentFn === 'function') {
        onPolishingChange?.(true);
        void Promise.resolve(finalizeSegmentFn({ segmentId, draftClause: targetClause }))
          .then(res => {
            if (capturedVersion !== editVersion) return;
            const pass2Text = typeof res?.text === 'string' ? res.text.trim() : '';
            if (res?.empty && !pass2Text) { onFinalize?.('', { version: capturedVersion, source: res?.pass2 ? 'pass2' : 'stream', segmentId, empty: true }); return; }
            const committed = pass2Text || deterministicPausePolishClient(targetClause) || targetClause;
            onFinalize?.(committed, { version: capturedVersion, source: res?.pass2 ? 'pass2' : 'stream', segmentId, rawText: committed, originalClause: targetClause });
            runAsyncPolish(committed, segmentId, capturedVersion);
          })
          .catch((/** @type {unknown} */ err) => {
            console.debug?.('[voice-pause-polish] finalizeSegment failed', err);
            if (capturedVersion !== editVersion) return;
            const immediateText = deterministicPausePolishClient(targetClause) || targetClause;
            onFinalize?.(immediateText, { version: capturedVersion, source: 'deterministic', segmentId, rawText: immediateText, originalClause: targetClause });
            runAsyncPolish(immediateText, segmentId, capturedVersion);
          })
          .finally(() => { if (capturedVersion === editVersion && typeof polishFn !== 'function') onPolishingChange?.(false); });
        return;
      }
      const immediateText = deterministicPausePolishClient(targetClause) || targetClause;
      onFinalize?.(immediateText, { version: capturedVersion, source: 'deterministic', segmentId, rawText: immediateText, originalClause: targetClause });
      runAsyncPolish(immediateText, segmentId, capturedVersion);
    }, delayMs);
  }

  function consumePending() {
    clearPendingTimer();
    const clause = pendingClause;
    pendingClause = '';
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
