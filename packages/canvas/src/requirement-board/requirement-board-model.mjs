// @ts-check
import { sanitizeHttpUrl } from '@miyoo/schema/requirement-board';
import { WORKSPACE_PANE_IDS, buildPaneThreadKey } from '@miyoo/schema/surface-model';

export const REQUIREMENT_BOARD_PANE_KIND = WORKSPACE_PANE_IDS.REQUIREMENT_BOARD;
export const REQUIREMENT_BOARD_TITLE = '需求看板';
export const REQUIREMENT_BOARD_THREAD_KEY = buildPaneThreadKey(WORKSPACE_PANE_IDS.REQUIREMENT_BOARD);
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
  generateOverview: '请从当前项目需求文档出发生成精简版需求看板概览，并调用 miyoo_upsert_requirement_board 写入画布。严格遵守以下 5 条写作规范：1）4 要素必填分工：overview.background（背景）1–2 句讲清为什么做（≤ 20 字/条）；overview.currentState（现状）1–2 句讲清目前卡点或当前版本现状（≤ 20 字/条）；overview.goals（目标）2–3 条动词开头、可核验的产出结果（≤ 20 字/条）；overview.progress（当前进度）1–2 句讲清正在做什么、做到哪一步、还差什么（≤ 20 字/条）；overview.markdown 为可选精简补充，仅放「## 核心改动（3–4 条）」与「## 边界与不做（1–2 条）」；overview.scopeItems 只给精简短标题（≤ 12 字）与定位字段（linkedSceneId/linkedBoardId），不写与正文重复的长副标题。2）极简控字：整篇概览精简克制，每条要点 ≤ 1 句（尽量 ≤ 20 字，侧栏 1 行扫完不折行），不复述 PRD 流水账、不写像素值/字段名/细节交互说明。3）排版硬禁令：overview.markdown 只允许 ## 二级标题与一级短要点（或 2–3 列简表），严禁多层嵌套缩进列表、严禁超过 2 行的长段落、单个章节不超过 5 条。4）不重复：background/currentState/goals/progress 已写的内容，不要在 markdown 中重复再写一遍。5）标点风格：短句与条目末尾不加中文句号',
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
