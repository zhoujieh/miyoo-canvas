// @ts-check
/**
 * Pure view-model helpers for the project library dashboard (`ProjectListPage`).
 */

export const PROJECT_STAGES = Object.freeze(['todo', 'in-progress', 'in-review', 'done']);
export const DEFAULT_PROJECT_STAGE = 'in-progress';
const PROJECT_STAGE_SET = new Set(PROJECT_STAGES);

export const PROJECT_KANBAN_COLUMNS = Object.freeze([
  Object.freeze({
    id: 'todo',
    title: '计划中',
    variant: 'neutral',
    tooltip: '计划要做的项目与需求',
    emptyTitle: '暂无计划中项目',
    emptyDescription: '待排期启动的项目可移入此列',
    emptyIcon: 'ListTodo',
  }),
  Object.freeze({
    id: 'in-progress',
    title: '进行中',
    variant: 'accent',
    tooltip: '正在推进中的项目与需求',
    emptyTitle: '暂无进行中项目',
    emptyDescription: '当前正在推进的项目会显示在这里',
    emptyIcon: 'RefreshCw',
  }),
  Object.freeze({
    id: 'in-review',
    title: '验收中',
    variant: 'warning',
    tooltip: '正在验收确认的项目与需求',
    emptyTitle: '暂无验收中项目',
    emptyDescription: '进入体验确认与验收的项目可移入此列',
    emptyIcon: 'ClipboardCheck',
  }),
  Object.freeze({
    id: 'done',
    title: '已完成',
    variant: 'success',
    tooltip: '已完成交付的项目与需求',
    emptyTitle: '暂无已完成项目',
    emptyDescription: '已完成交付的项目会沉淀在这里',
    emptyIcon: 'Check',
  }),
]);

export const PROJECT_SORT_OPTIONS = Object.freeze([
  { value: 'manual', label: '手动排序' },
  { value: 'lastUsed', label: '最近使用' },
  { value: 'boards', label: '画板数' },
  { value: 'title', label: '名称' },
]);

/**
 * Normalize a project's kanban stage, falling back to `'in-progress'` for missing or invalid values.
 * @param {unknown} stage
 */
export function normalizeProjectStage(stage) {
  return typeof stage === 'string' && PROJECT_STAGE_SET.has(stage) ? stage : DEFAULT_PROJECT_STAGE;
}

/** @param {any} value */
function parseTimestamp(value) {
  if (value === null || value === undefined || value === '') return -Infinity;
  const time = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(time) ? time : -Infinity;
}

/** @param {any} project */
function parseBoardCount(project) {
  const n = Number(project?.boardCount);
  return Number.isFinite(n) ? n : 0;
}

/** @param {any} project */
function parseStageOrder(project) {
  return typeof project?.stageOrder === 'number' && Number.isFinite(project.stageOrder)
    ? project.stageOrder
    : null;
}

/**
 * Compare two projects in manual column order (explicit stageOrder asc, then lastUsedAt desc).
 * @param {any} a
 * @param {any} b
 */
function compareManual(a, b) {
  const ao = parseStageOrder(a);
  const bo = parseStageOrder(b);
  if (ao !== null && bo !== null) return ao - bo;
  if (ao !== null) return -1;
  if (bo !== null) return 1;
  const timeDiff = parseTimestamp(b?.lastUsedAt) - parseTimestamp(a?.lastUsedAt);
  if (timeDiff !== 0) return timeDiff;
  return String(a?.title || a?.slug || '').localeCompare(String(b?.title || b?.slug || ''), 'zh-CN');
}

/**
 * Group and sort projects into the 4 kanban columns.
 * @param {any[]} projects
 * @param {{ query?: string, status?: string, sort?: string }} [options]
 * @returns {Record<string, any[]>}
 */
export function groupProjectsByStage(projects, { query = '', status = 'all', sort = 'manual' } = {}) {
  /** @type {Record<string, any[]>} */
  const groups = {
    todo: [],
    'in-progress': [],
    'in-review': [],
    done: [],
  };
  const filtered = filterProjects(projects, { query, status });
  for (const project of filtered) {
    groups[normalizeProjectStage(project.stage)].push(project);
  }
  const comparator = (/** @type {any} */ a, /** @type {any} */ b) => {
    if (sort === 'lastUsed') {
      const diff = parseTimestamp(b?.lastUsedAt) - parseTimestamp(a?.lastUsedAt);
      if (diff !== 0) return diff;
    } else if (sort === 'boards') {
      const diff = parseBoardCount(b) - parseBoardCount(a);
      if (diff !== 0) return diff;
      const timeDiff = parseTimestamp(b?.lastUsedAt) - parseTimestamp(a?.lastUsedAt);
      if (timeDiff !== 0) return timeDiff;
    } else if (sort === 'title') {
      const diff = String(a?.title || a?.slug || '').localeCompare(String(b?.title || b?.slug || ''), 'zh-CN');
      if (diff !== 0) return diff;
    }
    return compareManual(a, b);
  };
  for (const stage of PROJECT_STAGES) {
    groups[stage].sort(comparator);
  }
  return groups;
}

/**
 * Compute updated project list and target column order after moving a card across or within columns.
 * @param {any[]} projects
 * @param {{ slug: string, toStage: string, toIndex?: number }} move
 */
export function moveProjectInBoard(projects, { slug, toStage, toIndex } = { slug: '', toStage: DEFAULT_PROJECT_STAGE }) {
  const stage = normalizeProjectStage(toStage);
  if (!Array.isArray(projects)) {
    return { projects: [], orderedSlugs: [], stage };
  }
  const moving = projects.find(item => item?.slug === slug);
  if (!moving) {
    return { projects: [...projects], orderedSlugs: [], stage };
  }
  const targetItems = projects
    .filter(item => item && item.slug !== slug && normalizeProjectStage(item.stage) === stage)
    .sort(compareManual);

  const rawIndex = typeof toIndex === 'number' && Number.isFinite(toIndex)
    ? Math.floor(toIndex)
    : targetItems.length;
  const insertAt = Math.max(0, Math.min(rawIndex, targetItems.length));
  targetItems.splice(insertAt, 0, { ...moving, stage });

  const orderedSlugs = targetItems.map(item => item.slug);
  const orderBySlug = new Map(orderedSlugs.map((itemSlug, index) => [itemSlug, index]));
  const nextProjects = projects.map(item => {
    if (!item || !orderBySlug.has(item.slug)) return item;
    return {
      ...item,
      stage,
      stageOrder: orderBySlug.get(item.slug),
    };
  });
  return { projects: nextProjects, orderedSlugs, stage };
}

const LEGACY_ITERATION_PAREN_RE = /^([A-Za-z][A-Za-z0-9_-]*\d[A-Za-z0-9_-]*)\s*[（(]([^）)]+)[）)]$/;
const LEGACY_ITERATION_SPACE_RE = /^([A-Za-z][A-Za-z0-9_-]*\d[A-Za-z0-9_-]*)\s+(\S.*)$/;

/**
 * Split a project's title & optional explicit iteration into `{ name, iteration }`.
 * Falls back to splitting legacy combined titles like `shop265（分享相册海报优化）` or `shop265 分享相册海报优化`.
 * @param {unknown} title
 * @param {unknown} [iteration]
 */
export function resolveProjectTitleParts(title, iteration = '') {
  const trimmedTitle = typeof title === 'string' ? title.trim() : '';
  const trimmedIteration = typeof iteration === 'string' ? iteration.trim() : '';
  if (trimmedIteration) {
    return { name: trimmedTitle || trimmedIteration, iteration: trimmedIteration };
  }
  if (!trimmedTitle) return { name: '', iteration: '' };
  const parenMatch = LEGACY_ITERATION_PAREN_RE.exec(trimmedTitle);
  if (parenMatch) return { name: parenMatch[2].trim(), iteration: parenMatch[1].trim() };
  const spaceMatch = LEGACY_ITERATION_SPACE_RE.exec(trimmedTitle);
  if (spaceMatch) return { name: spaceMatch[2].trim(), iteration: spaceMatch[1].trim() };
  return { name: trimmedTitle, iteration: '' };
}

/**
 * Format a project's combined display title (e.g. `shop265（分享相册海报优化）`) for cards, tabs, and tooltips.
 * @param {unknown} title
 * @param {unknown} [iteration]
 */
export function formatProjectDisplayTitle(title, iteration = '') {
  const trimmedTitle = typeof title === 'string' ? title.trim() : '';
  const trimmedIteration = typeof iteration === 'string' ? iteration.trim() : '';
  if (trimmedIteration && trimmedTitle) {
    return trimmedTitle.startsWith(trimmedIteration) ? trimmedTitle : `${trimmedIteration}（${trimmedTitle}）`;
  }
  return trimmedTitle || trimmedIteration;
}

/**
 * Build the navigation URL for a project card, preserving `?scene=` when present.
 * @param {any} project
 * @param {string} [search]
 */
export function buildProjectUrl(project, search = '') {
  const baseUrl = project?.url || (project?.slug ? `/${project.slug}/` : '/');
  if (!search) return baseUrl;
  const params = new URLSearchParams(search);
  return params.has('scene') ? `${baseUrl}${search.startsWith('?') ? search : `?${search}`}` : baseUrl;
}

/**
 * Filter registered projects by search query (title / slug / projectDir) and runtime status.
 * @param {any[]} projects
 * @param {{ query?: string, status?: string }} [options]
 */
export function filterProjects(projects, { query = '', status = 'all' } = {}) {
  if (!Array.isArray(projects)) return [];
  const normalizedQuery = typeof query === 'string' ? query.trim().toLowerCase() : '';
  return projects.filter(project => {
    if (!project) return false;
    if (status === 'loaded' && !project.loaded) return false;
    if (!normalizedQuery) return true;
    const fields = [project.title, project.iteration, project.slug, project.projectDir];
    return fields.some(value => typeof value === 'string' && value.toLowerCase().includes(normalizedQuery));
  });
}

/**
 * Format a project's directory path for concise card display (shortens home prefix to `~/`).
 * @param {unknown} projectDir
 */
export function formatProjectPath(projectDir) {
  if (typeof projectDir !== 'string') return '';
  const trimmed = projectDir.trim();
  if (!trimmed) return '';
  const macHome = /^\/Users\/[^/]+(\/.*)?$/.exec(trimmed);
  if (macHome) return `~${macHome[1] || ''}`;
  const linuxHome = /^\/home\/[^/]+(\/.*)?$/.exec(trimmed);
  if (linuxHome) return `~${linuxHome[1] || ''}`;
  const winHome = /^[A-Za-z]:\\Users\\[^\\]+(\\.*)?$/.exec(trimmed);
  if (winHome) return `~${(winHome[1] || '').replace(/\\/g, '/')}`;
  return trimmed;
}

/**
 * Format a project's `lastUsedAt` timestamp into a concise relative or calendar label.
 * @param {number | string | null | undefined} lastUsedAt
 * @param {number} [now]
 */
export function formatLastUsed(lastUsedAt, now = Date.now()) {
  if (lastUsedAt === null || lastUsedAt === undefined || lastUsedAt === '') return '—';
  const time = typeof lastUsedAt === 'number' ? lastUsedAt : Date.parse(lastUsedAt);
  if (!Number.isFinite(time)) return '—';
  const diffMs = Math.max(0, now - time);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (diffMs < minute) return '刚刚';
  if (diffMs < hour) return `${Math.floor(diffMs / minute)} 分钟前`;
  if (diffMs < day) return `${Math.floor(diffMs / hour)} 小时前`;
  if (diffMs < 30 * day) return `${Math.floor(diffMs / day)} 天前`;
  const date = new Date(time);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const dayOfMonth = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${dayOfMonth}`;
}

/**
 * Compute staggered wireframe device frames and flow connectors for the SVG board cover.
 * Uses a 320x180 (16:9) viewBox so proportions stay crisp across responsive card widths.
 */
export function buildBoardCoverLayout(boardCount = 0, loaded = false) {
  const count = Math.max(0, Number.isFinite(Number(boardCount)) ? Math.floor(Number(boardCount)) : 0);
  if (count === 0) {
    return {
      count: 0,
      loaded: Boolean(loaded),
      frames: [
        { id: 'empty', x: 108, y: 42, w: 104, h: 96, rx: 8, kind: 'placeholder', dashed: true },
      ],
      connectors: [],
    };
  }
  if (count === 1) {
    return {
      count: 1,
      loaded: Boolean(loaded),
      frames: [
        { id: 'primary', x: 86, y: 28, w: 148, h: 124, rx: 8, kind: 'desktop', dashed: false },
      ],
      connectors: [],
    };
  }
  if (count === 2) {
    return {
      count: 2,
      loaded: Boolean(loaded),
      frames: [
        { id: 'primary', x: 46, y: 26, w: 142, h: 112, rx: 8, kind: 'desktop', dashed: false },
        { id: 'secondary', x: 198, y: 44, w: 76, h: 112, rx: 10, kind: 'mobile', dashed: false },
      ],
      connectors: [
        { id: 'c1', d: 'M 188 82 C 193 82, 193 96, 198 96' },
      ],
    };
  }
  return {
    count,
    loaded: Boolean(loaded),
    frames: [
      { id: 'left', x: 26, y: 50, w: 66, h: 102, rx: 10, kind: 'mobile', dashed: false },
      { id: 'center', x: 102, y: 24, w: 130, h: 106, rx: 8, kind: 'desktop', dashed: false },
      { id: 'right', x: 204, y: 66, w: 90, h: 92, rx: 8, kind: 'tablet', dashed: false },
    ],
    connectors: [
      { id: 'c1', d: 'M 92 92 C 97 92, 97 74, 102 74' },
      { id: 'c2', d: 'M 232 94 C 242 94, 242 66, 242 66' },
    ],
  };
}
