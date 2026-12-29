// @ts-check
import { sanitizeHttpUrl } from '@miyoo/schema/requirement-board';

export const REQUIREMENT_BOARD_PANE_KIND = 'requirement-board';
export const REQUIREMENT_BOARD_TITLE = '需求看板';
export const REQUIREMENT_BOARD_STORAGE_PREFIX = 'miyoo-requirement-board-hidden-v1:';

/** @type {Readonly<Record<string, { label: string, tone: string }>>} */
export const STAGE_LABELS = Object.freeze({
  draft: { label: '草稿', tone: 'neutral' },
  review: { label: '评审中', tone: 'info' },
  dev: { label: '开发中', tone: 'warning' },
  launched: { label: '已上线', tone: 'success' },
  retro: { label: '复盘中', tone: 'info' },
});

/** @type {Readonly<Record<string, { label: string, tone: string }>>} */
export const SCOPE_STATUS_LABELS = Object.freeze({
  planned: { label: '待排期', tone: 'neutral' },
  'in-progress': { label: '进行中', tone: 'info' },
  done: { label: '已完成', tone: 'success' },
  deferred: { label: '暂缓', tone: 'warning' },
});

/** @type {Readonly<Record<string, { label: string, tone: string }>>} */
export const TRACKING_STATUS_LABELS = Object.freeze({
  ready: { label: '已就绪', tone: 'success' },
  pending: { label: '待埋点', tone: 'warning' },
  legacy: { label: '旧口径', tone: 'neutral' },
});

/** @type {Readonly<Record<string, { label: string, tone: string }>>} */
export const KPI_STATUS_LABELS = Object.freeze({
  achieved: { label: '已达成', tone: 'success' },
  'on-track': { label: '符合预期', tone: 'info' },
  'at-risk': { label: '需关注', tone: 'danger' },
  baseline: { label: '基线', tone: 'neutral' },
});

/** @type {Readonly<Record<string, string>>} */
export const REFERENCE_KIND_LABELS = Object.freeze({
  prd: 'PRD',
  design: '设计稿',
  analytics: '数据分析',
  other: '参考资料',
});

/**
 * 将语义 tone 映射为 StatusDot 的 variant。
 * @param {string | undefined} tone
 */
export function toDotVariant(tone) {
  if (tone === 'info') return 'accent';
  if (tone === 'danger') return 'error';
  if (tone === 'success' || tone === 'warning') return tone;
  return 'neutral';
}

export const REQUIREMENT_BOARD_PROMPTS = Object.freeze({
  syncDoc: '请读取当前项目相关的需求文档与代码上下文，通过 miyoo_upsert_requirement_board 工具同步需求看板：优先使用 overview.markdown 自由编排正文（参考范本：背景与目标 / 核心改动 / 关键流程与边界 / 验收重点，但不写死固定框架，按项目实际灵活组织），可按需保留 scopeItems 关联画布 sceneId/boardId 快捷定位以及埋点与资料链接。',
  syncMetrics: '请根据当前项目可用数据源或已有分析结果，通过 miyoo_upsert_metrics_snapshot 工具写入或更新最新一期指标快照（含核心 KPI 与可选 priority 优先级排序及适用图表），不要覆盖需求文档内容。',
  generateOverview: '请从当前项目需求文档出发生成初版需求看板概览，优先用 overview.markdown 自由编排（可参考：背景与目标 / 核心改动 / 关键流程与边界 / 验收重点，不写死固定框架），并调用 miyoo_upsert_requirement_board 写入画布。',
  fetchMetrics: '请拉取或整理本迭代核心指标与适用图表（可设置 KPI priority 数字越小越靠前），并调用 miyoo_upsert_metrics_snapshot 写入指标快照。',
});

/** @param {string} [projectSlug] */
export function hiddenStorageKey(projectSlug = 'default') {
  return `${REQUIREMENT_BOARD_STORAGE_PREFIX}${projectSlug || 'default'}`;
}

/** @param {Storage | null | undefined} storage @param {string} [projectSlug] */
export function readRequirementBoardHidden(storage, projectSlug = 'default') {
  try {
    return storage?.getItem?.(hiddenStorageKey(projectSlug)) === 'true';
  } catch {
    return false;
  }
}

/** @param {Storage | null | undefined} storage @param {string} [projectSlug] @param {boolean} [hidden] */
export function writeRequirementBoardHidden(storage, projectSlug = 'default', hidden = false) {
  try {
    if (hidden) storage?.setItem?.(hiddenStorageKey(projectSlug), 'true');
    else storage?.removeItem?.(hiddenStorageKey(projectSlug));
  } catch {
    // 忽略本机存储不可写场景
  }
}

/** @param {any} board @param {any} metrics */
export function hasRequirementBoardContent(board, metrics) {
  const hasBoard = Boolean(board && typeof board === 'object' && board.title);
  const hasSnapshots = Array.isArray(metrics?.snapshots) && metrics.snapshots.length > 0;
  return hasBoard || hasSnapshots;
}

/** @param {{ isPublicReview?: boolean, hidden?: boolean, hasContent?: boolean }} [options] */
export function shouldShowRequirementBoardEntry({
  isPublicReview = false,
  hidden = false,
  hasContent = false,
} = {}) {
  if (isPublicReview) return hasContent;
  return !hidden;
}

/** @param {any} board @param {any} metrics */
export function resolveRequirementBoardTabs(board, metrics) {
  const hasMetrics = Array.isArray(metrics?.snapshots) && metrics.snapshots.length > 0;
  const hasTracking = Array.isArray(board?.tracking) && board.tracking.length > 0;
  const hasReferences = Array.isArray(board?.references) && board.references.length > 0;
  const tabs = [{ id: 'overview', label: '概览', icon: 'FileText' }];
  if (hasMetrics) tabs.push({ id: 'metrics', label: '数据看板', icon: 'BarChart3' });
  if (hasTracking || hasReferences) tabs.push({ id: 'tracking', label: '埋点与资料', icon: 'Link2' });
  return tabs;
}

/** @param {string} requestedId @param {Array<{ id: string }>} tabs */
export function resolveActiveBoardTab(requestedId, tabs) {
  if (tabs.some(tab => tab.id === requestedId)) return requestedId;
  return tabs[0]?.id ?? 'overview';
}

/** @param {unknown} iso */
export function formatShortTime(iso) {
  if (typeof iso !== 'string' || !iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const date = new Date(ts);
  const pad = (/** @type {number} */ n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** @param {unknown} value @param {string} [unit] */
export function formatKpiValue(value, unit = '') {
  if (value === undefined || value === null || value === '') return '—';
  return `${value}${unit || ''}`;
}

/**
 * 按可选 priority 升序稳定排列 KPI；缺省 priority 排在已指定优先级项之后并保留原始写入顺序。
 * @param {any[]} [kpis]
 */
export function sortKpisByPriority(kpis = []) {
  if (!Array.isArray(kpis)) return [];
  return kpis
    .map((item, index) => ({
      item,
      index,
      priority: typeof item?.priority === 'number' && Number.isFinite(item.priority)
        ? item.priority
        : Number.POSITIVE_INFINITY,
    }))
    .sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : a.index - b.index))
    .map(entry => entry.item);
}

/** @param {any[]} [tracking] */
export function groupTrackingByStatus(tracking = []) {
  const order = ['ready', 'pending', 'legacy'];
  /** @type {Map<string, any[]>} */
  const buckets = new Map(order.map(status => [status, []]));
  for (const item of Array.isArray(tracking) ? tracking : []) {
    const key = order.includes(item?.status) ? item.status : 'pending';
    buckets.get(key)?.push(item);
  }
  return order
    .filter(status => (buckets.get(status)?.length ?? 0) > 0)
    .map(status => ({
      status,
      label: TRACKING_STATUS_LABELS[status]?.label ?? status,
      tone: TRACKING_STATUS_LABELS[status]?.tone ?? 'neutral',
      items: buckets.get(status) ?? [],
    }));
}

/** @param {unknown} raw */
export function safeReferenceUrl(raw) {
  return sanitizeHttpUrl(raw);
}

/** @param {any} board @param {string} [fallbackTitle] */
export function draftFromBoard(board, fallbackTitle = '') {
  const overview = board?.overview ?? {};
  return {
    title: board?.title ?? fallbackTitle ?? '',
    iteration: board?.iteration ?? '',
    stage: board?.stage ?? 'draft',
    markdown: overview.markdown ?? '',
    summary: overview.summary ?? '',
    background: overview.background ?? '',
    scopeItems: Array.isArray(overview.scopeItems)
      ? overview.scopeItems.map((/** @type {any} */ item) => ({
          id: item.id,
          title: item.title ?? '',
          summary: item.summary ?? '',
          status: item.status ?? 'planned',
          ...(item.detail ? { detail: item.detail } : {}),
          ...(item.linkedSceneId ? { linkedSceneId: item.linkedSceneId } : {}),
          ...(item.linkedBoardId ? { linkedBoardId: item.linkedBoardId } : {}),
        }))
      : [],
  };
}

/** @param {any} draft @param {any} [existingBoard] */
export function buildBoardSavePayload(draft, existingBoard = null) {
  const baseOverview = existingBoard?.overview ?? {};
  const scopeItems = (Array.isArray(draft?.scopeItems) ? draft.scopeItems : [])
    .map((/** @type {any} */ item, /** @type {number} */ idx) => ({
      id: item.id || `scope-${idx + 1}`,
      title: String(item.title ?? '').trim(),
      ...(String(item.summary ?? '').trim() ? { summary: String(item.summary).trim() } : {}),
      ...(item.detail ? { detail: item.detail } : {}),
      ...(item.status ? { status: item.status } : {}),
      ...(item.linkedSceneId ? { linkedSceneId: item.linkedSceneId } : {}),
      ...(item.linkedBoardId ? { linkedBoardId: item.linkedBoardId } : {}),
    }))
    .filter((/** @type {any} */ item) => item.title);
  const nextOverview = {
    ...baseOverview,
    summary: String(draft?.summary ?? '').trim(),
    background: String(draft?.background ?? '').trim(),
    goals: Array.isArray(baseOverview.goals) ? baseOverview.goals : [],
    scopeItems,
  };
  const nextMarkdown = String(draft?.markdown ?? '').trim();
  if (nextMarkdown) nextOverview.markdown = nextMarkdown;
  else if ('markdown' in nextOverview) delete nextOverview.markdown;

  return {
    title: String(draft?.title ?? '').trim(),
    ...(String(draft?.iteration ?? '').trim() ? { iteration: String(draft.iteration).trim() } : {}),
    ...(draft?.stage ? { stage: draft.stage } : {}),
    overview: nextOverview,
    tracking: Array.isArray(existingBoard?.tracking) ? existingBoard.tracking : [],
    references: Array.isArray(existingBoard?.references) ? existingBoard.references : [],
  };
}
