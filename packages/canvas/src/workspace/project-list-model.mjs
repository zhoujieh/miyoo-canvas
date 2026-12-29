// @ts-check
/**
 * Pure view-model helpers for the project library dashboard (`ProjectListPage`).
 */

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
    const fields = [project.title, project.slug, project.projectDir];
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
