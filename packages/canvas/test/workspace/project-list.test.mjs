import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  PROJECT_KANBAN_COLUMNS,
  PROJECT_SORT_OPTIONS,
  PROJECT_STAGES,
  buildBoardCoverLayout,
  buildProjectUrl,
  filterProjects,
  formatLastUsed,
  formatProjectDisplayTitle,
  formatProjectPath,
  groupProjectsByStage,
  moveProjectInBoard,
  normalizeProjectStage,
  resolveProjectTitleParts,
} from '../../src/workspace/project-list-model.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

const sampleProjects = [
  {
    slug: 'demo-shop',
    title: 'Demo Shop',
    projectDir: '/workspace/examples/demo-shop',
    loaded: true,
    boardCount: 4,
    lastUsedAt: '2026-12-15T09:50:00Z',
    stage: 'in-progress',
    stageOrder: 1,
    url: '/demo-shop/',
  },
  {
    slug: 'billing-portal',
    title: '结算中心',
    projectDir: '/workspace/apps/billing',
    loaded: false,
    boardCount: 1,
    lastUsedAt: '2026-12-10T09:50:00Z',
    stage: 'todo',
    stageOrder: 0,
    url: '/billing-portal/',
  },
  {
    slug: 'alpha-app',
    title: 'Alpha App',
    projectDir: '/workspace/apps/alpha-app',
    loaded: true,
    boardCount: 8,
    lastUsedAt: '2026-12-12T09:50:00Z',
    stage: 'in-progress',
    stageOrder: 0,
    url: '/alpha-app/',
  },
  {
    slug: 'empty-app',
    title: 'Empty App',
    projectDir: '/workspace/apps/empty-app',
    loaded: false,
    boardCount: 0,
    lastUsedAt: null,
    url: '/empty-app/',
  },
  {
    slug: 'review-app',
    title: 'Review App',
    projectDir: '/workspace/apps/review-app',
    loaded: false,
    boardCount: 3,
    lastUsedAt: '2026-12-14T09:50:00Z',
    stage: 'in-review',
    stageOrder: 0,
    url: '/review-app/',
  },
  {
    slug: 'done-app',
    title: 'Done App',
    projectDir: '/workspace/apps/done-app',
    loaded: false,
    boardCount: 5,
    lastUsedAt: '2026-12-09T09:50:00Z',
    stage: 'done',
    stageOrder: 0,
    url: '/done-app/',
  },
];

test('PROJECT_KANBAN_COLUMNS 固定 4 列排期口径且文案不含句末中文句号', () => {
  assert.deepEqual([...PROJECT_STAGES], ['todo', 'in-progress', 'in-review', 'done']);
  assert.deepEqual(PROJECT_KANBAN_COLUMNS.map(c => c.id), ['todo', 'in-progress', 'in-review', 'done']);
  assert.deepEqual(PROJECT_KANBAN_COLUMNS.map(c => c.title), ['计划中', '进行中', '验收中', '已完成']);
  assert.deepEqual(PROJECT_KANBAN_COLUMNS.map(c => c.variant), ['neutral', 'accent', 'warning', 'success']);
  assert.deepEqual(PROJECT_KANBAN_COLUMNS.map(c => c.tooltip), [
    '计划要做的项目与需求',
    '正在推进中的项目与需求',
    '正在验收确认的项目与需求',
    '已完成交付的项目与需求',
  ]);
  assert.deepEqual(PROJECT_SORT_OPTIONS.map(o => o.value), ['manual', 'lastUsed', 'boards', 'title']);
  for (const col of PROJECT_KANBAN_COLUMNS) {
    assert.doesNotMatch(col.tooltip, /。$/);
    assert.doesNotMatch(col.emptyTitle, /。$/);
    assert.doesNotMatch(col.emptyDescription, /。$/);
  }
});

test('normalizeProjectStage 对缺失与非法阶段回退 in-progress', () => {
  assert.equal(normalizeProjectStage('todo'), 'todo');
  assert.equal(normalizeProjectStage('in-progress'), 'in-progress');
  assert.equal(normalizeProjectStage('in-review'), 'in-review');
  assert.equal(normalizeProjectStage('done'), 'done');
  assert.equal(normalizeProjectStage(undefined), 'in-progress');
  assert.equal(normalizeProjectStage(null), 'in-progress');
  assert.equal(normalizeProjectStage('archived'), 'in-progress');
  assert.equal(normalizeProjectStage(123), 'in-progress');
});

test('groupProjectsByStage 支持 4 列分组、默认回退、搜索筛选与 4 种排序', () => {
  const manual = groupProjectsByStage(sampleProjects, { query: '', status: 'all', sort: 'manual' });
  assert.deepEqual(manual.todo.map(p => p.slug), ['billing-portal']);
  assert.deepEqual(manual['in-progress'].map(p => p.slug), ['alpha-app', 'demo-shop', 'empty-app']);
  assert.deepEqual(manual['in-review'].map(p => p.slug), ['review-app']);
  assert.deepEqual(manual.done.map(p => p.slug), ['done-app']);

  const byLastUsed = groupProjectsByStage(sampleProjects, { sort: 'lastUsed' });
  assert.deepEqual(byLastUsed['in-progress'].map(p => p.slug), ['demo-shop', 'alpha-app', 'empty-app']);

  const byBoards = groupProjectsByStage(sampleProjects, { sort: 'boards' });
  assert.deepEqual(byBoards['in-progress'].map(p => p.slug), ['alpha-app', 'demo-shop', 'empty-app']);

  const byTitle = groupProjectsByStage(sampleProjects, { sort: 'title' });
  assert.deepEqual(byTitle['in-progress'].map(p => p.slug), ['alpha-app', 'demo-shop', 'empty-app']);

  const loadedOnly = groupProjectsByStage(sampleProjects, { status: 'loaded', sort: 'manual' });
  assert.deepEqual(loadedOnly.todo, []);
  assert.deepEqual(loadedOnly['in-progress'].map(p => p.slug), ['alpha-app', 'demo-shop']);
  assert.deepEqual(loadedOnly['in-review'], []);
  assert.deepEqual(loadedOnly.done, []);

  const searched = groupProjectsByStage(sampleProjects, { query: '结算', status: 'all' });
  assert.deepEqual(searched.todo.map(p => p.slug), ['billing-portal']);
  assert.deepEqual(searched['in-progress'], []);
});

test('moveProjectInBoard 正确计算跨列与列内移动及 orderedSlugs', () => {
  const cross = moveProjectInBoard(sampleProjects, {
    slug: 'billing-portal',
    toStage: 'in-progress',
    toIndex: 1,
  });
  assert.equal(cross.stage, 'in-progress');
  assert.deepEqual(cross.orderedSlugs, ['alpha-app', 'billing-portal', 'demo-shop', 'empty-app']);
  const movedBilling = cross.projects.find(p => p.slug === 'billing-portal');
  assert.equal(movedBilling.stage, 'in-progress');
  assert.equal(movedBilling.stageOrder, 1);

  const intra = moveProjectInBoard(sampleProjects, {
    slug: 'empty-app',
    toStage: 'in-progress',
    toIndex: 0,
  });
  assert.deepEqual(intra.orderedSlugs, ['empty-app', 'alpha-app', 'demo-shop']);
  assert.equal(intra.projects.find(p => p.slug === 'empty-app').stageOrder, 0);
  assert.equal(intra.projects.find(p => p.slug === 'alpha-app').stageOrder, 1);
  assert.equal(intra.projects.find(p => p.slug === 'demo-shop').stageOrder, 2);

  const fallback = moveProjectInBoard(sampleProjects, {
    slug: 'review-app',
    toStage: 'invalid-stage',
  });
  assert.equal(fallback.stage, 'in-progress');
  assert.equal(fallback.orderedSlugs.at(-1), 'review-app');

  const unchanged = moveProjectInBoard(sampleProjects, {
    slug: 'missing-slug',
    toStage: 'done',
  });
  assert.deepEqual(unchanged.orderedSlugs, []);
  assert.equal(unchanged.projects.length, sampleProjects.length);
});

test('filterProjects 按名称、slug、目录路径即时过滤并支持运行状态筛选', () => {
  assert.equal(filterProjects(sampleProjects, { query: '', status: 'all' }).length, 6);
  assert.deepEqual(
    filterProjects(sampleProjects, { query: '', status: 'loaded' }).map(p => p.slug),
    ['demo-shop', 'alpha-app'],
  );
  assert.deepEqual(
    filterProjects(sampleProjects, { query: '结算', status: 'all' }).map(p => p.slug),
    ['billing-portal'],
  );
  assert.deepEqual(
    filterProjects(sampleProjects, { query: 'DEMO-SHOP', status: 'all' }).map(p => p.slug),
    ['demo-shop'],
  );
  assert.deepEqual(
    filterProjects(sampleProjects, { query: 'apps/empty', status: 'all' }).map(p => p.slug),
    ['empty-app'],
  );
  assert.deepEqual(
    filterProjects(sampleProjects, { query: 'billing', status: 'loaded' }),
    [],
  );
  assert.deepEqual(filterProjects(null, { query: 'demo', status: 'all' }), []);
});

test('buildProjectUrl 透传 ?scene= 参数并忽略无关查询串', () => {
  const project = { slug: 'demo-shop', url: '/demo-shop/' };
  assert.equal(buildProjectUrl(project, ''), '/demo-shop/');
  assert.equal(buildProjectUrl(project, '?foo=bar'), '/demo-shop/');
  assert.equal(buildProjectUrl(project, '?scene=checkout'), '/demo-shop/?scene=checkout');
  assert.equal(buildProjectUrl(project, 'scene=checkout&board=home'), '/demo-shop/?scene=checkout&board=home');
  assert.equal(buildProjectUrl({ slug: 'fallback' }, '?scene=s1'), '/fallback/?scene=s1');
});

test('formatLastUsed 格式化相对时间、日期与缺省值', () => {
  const now = Date.parse('2026-12-15T10:00:00Z');
  assert.equal(formatLastUsed(null, now), '—');
  assert.equal(formatLastUsed('', now), '—');
  assert.equal(formatLastUsed('invalid-date', now), '—');
  assert.equal(formatLastUsed('2026-12-15T09:59:30Z', now), '刚刚');
  assert.equal(formatLastUsed('2026-12-15T09:45:00Z', now), '15 分钟前');
  assert.equal(formatLastUsed('2026-12-15T07:00:00Z', now), '3 小时前');
  assert.equal(formatLastUsed('2026-12-12T10:00:00Z', now), '3 天前');
  assert.match(formatLastUsed('2026-10-01T10:00:00Z', now), /^\d{4}-\d{2}-\d{2}$/);
});

test('buildBoardCoverLayout 根据画板数量生成错落设备框与连接线', () => {
  const empty = buildBoardCoverLayout(0, false);
  assert.equal(empty.frames.length, 1);
  assert.equal(empty.frames[0].dashed, true);
  assert.equal(empty.connectors.length, 0);

  const single = buildBoardCoverLayout(1, true);
  assert.equal(single.frames.length, 1);
  assert.equal(single.frames[0].kind, 'desktop');
  assert.equal(single.loaded, true);

  const duo = buildBoardCoverLayout(2, false);
  assert.equal(duo.frames.length, 2);
  assert.equal(duo.connectors.length, 1);

  const multi = buildBoardCoverLayout(5, true);
  assert.equal(multi.frames.length, 3);
  assert.equal(multi.connectors.length, 2);
});

test('ProjectBoardCover 渲染纯前端矢量 SVG 并自动适配主题令牌', async () => {
  const { ProjectBoardCover } = await loadBundledModule('src/ui/icons.jsx', { shimReactDom: true });

  const emptySvg = renderToStaticMarkup(React.createElement(ProjectBoardCover, { boardCount: 0, loaded: false }));
  assert.match(emptySvg, /<svg[^>]+viewBox="0 0 320 180"/);
  assert.match(emptySvg, /data-cover-frame="placeholder"/);
  assert.match(emptySvg, /var\(--colors-canvas\)/);
  assert.match(emptySvg, /var\(--colors-surface\)/);
  assert.doesNotMatch(emptySvg, /\/api\/board-snapshot/);

  const loadedSvg = renderToStaticMarkup(React.createElement(ProjectBoardCover, { boardCount: 4, loaded: true }));
  assert.match(loadedSvg, /data-loaded="true"/);
  assert.match(loadedSvg, /data-cover-frame="mobile"/);
  assert.match(loadedSvg, /data-cover-frame="desktop"/);
  assert.match(loadedSvg, /data-cover-frame="tablet"/);
  assert.match(loadedSvg, /var\(--colors-success\)/);
});

test('ProjectListPage 组件可正常加载并渲染初始状态，顶栏标题为我的项目看板', async () => {
  const { ProjectBoardToolbar, ProjectListPage, PROJECT_BOARD_TITLE } = await loadBundledModule('src/workspace/project-list.jsx', { shimReactDom: true });
  assert.equal(PROJECT_BOARD_TITLE, '我的项目看板');
  const loadingHtml = renderToStaticMarkup(React.createElement(ProjectListPage));
  assert.match(loadingHtml, /正在读取/);

  const toolbarHtml = renderToStaticMarkup(React.createElement(ProjectBoardToolbar, {
    totalCount: 4,
    filters: { query: '', status: 'all', sort: 'manual' },
    onUpdateFilters: () => {},
  }));
  assert.match(toolbarHtml, /我的项目看板/);
  assert.match(toolbarHtml, />4</);
  assert.match(toolbarHtml, /placeholder="搜索项目"/);
  assert.match(toolbarHtml, /ui-input ui-search-input ui-search-input-pill ui-search-pill/);
  assert.match(toolbarHtml, /aria-label="排序方式"/);
  assert.doesNotMatch(toolbarHtml, /运行中/);
  assert.match(toolbarHtml, /data-testid="workspace-theme-toggle"/);

  const drawerToolbarHtml = renderToStaticMarkup(React.createElement(ProjectBoardToolbar, {
    totalCount: 4,
    filters: { query: '', status: 'all', sort: 'manual' },
    onUpdateFilters: () => {},
    inDrawer: true,
    onClose: () => {},
  }));
  assert.match(drawerToolbarHtml, /我的项目看板/);
  assert.match(drawerToolbarHtml, /placeholder="搜索项目"/);
  assert.match(drawerToolbarHtml, /aria-label="排序方式"/);
  assert.doesNotMatch(drawerToolbarHtml, /运行中/);
  assert.match(drawerToolbarHtml, /aria-label="关闭项目看板"/);
  assert.doesNotMatch(drawerToolbarHtml, /data-testid="workspace-theme-toggle"/);
});

test('ProjectCardBody 精简为标题、更多菜单与最近使用，去掉画板数徽标、运行态徽标与目录路径', async () => {
  const { ProjectCardBody } = await loadBundledModule('src/workspace/project-kanban-parts.jsx', { shimReactDom: true });
  const html = renderToStaticMarkup(React.createElement(ProjectCardBody, {
    project: {
      slug: 'demo-shop',
      title: '微购商城',
      projectDir: '/workspace/examples/demo-shop',
      loaded: true,
      boardCount: 4,
      lastUsedAt: null,
    },
    stage: 'in-progress',
    onOpen: () => {},
    onMove: () => {},
  }));
  assert.match(html, /微购商城/);
  assert.match(html, /暂无使用记录/);
  assert.match(html, /aria-label="微购商城操作"/);
  assert.doesNotMatch(html, /个画板/);
  assert.doesNotMatch(html, /运行中/);
  assert.doesNotMatch(html, /未运行/);
  assert.doesNotMatch(html, /\/workspace\/examples\/demo-shop/);

  const withIterHtml = renderToStaticMarkup(React.createElement(ProjectCardBody, {
    project: {
      slug: 'share-poster',
      title: '分享相册海报优化',
      iteration: 'shop265',
      boardCount: 2,
      lastUsedAt: null,
    },
    stage: 'in-progress',
    onOpen: () => {},
    onMove: () => {},
  }));
  assert.match(withIterHtml, /shop265（分享相册海报优化）/);
});

test('resolveProjectTitleParts 与 formatProjectDisplayTitle 支持显式双字段、老数据拆分与拼接去重', () => {
  assert.deepEqual(resolveProjectTitleParts('分享相册海报优化', 'shop265'), { name: '分享相册海报优化', iteration: 'shop265' });
  assert.deepEqual(resolveProjectTitleParts('', 'shop265'), { name: 'shop265', iteration: 'shop265' });
  assert.deepEqual(resolveProjectTitleParts('shop265（分享相册海报优化）'), { name: '分享相册海报优化', iteration: 'shop265' });
  assert.deepEqual(resolveProjectTitleParts('shop265 (分享相册海报优化)'), { name: '分享相册海报优化', iteration: 'shop265' });
  assert.deepEqual(resolveProjectTitleParts('proj_12 需求优化'), { name: '需求优化', iteration: 'proj_12' });
  assert.deepEqual(resolveProjectTitleParts('微柚相册'), { name: '微柚相册', iteration: '' });

  assert.equal(formatProjectDisplayTitle('分享相册海报优化', 'shop265'), 'shop265（分享相册海报优化）');
  assert.equal(formatProjectDisplayTitle('shop265（分享相册海报优化）', 'shop265'), 'shop265（分享相册海报优化）');
  assert.equal(formatProjectDisplayTitle('微柚相册', ''), '微柚相册');

  const hitByIter = filterProjects([
    { slug: 'share-poster', title: '分享相册海报优化', iteration: 'shop265', projectDir: '/tmp/a' },
    { slug: 'other', title: '订单中心', iteration: 'order101', projectDir: '/tmp/b' },
  ], { query: 'SHOP265', status: 'all' });
  assert.deepEqual(hitByIter.map(item => item.slug), ['share-poster']);
});

test('resolveStableDropIndex 在卡片中点交界处应用滞回防抖', async () => {
  const { resolveStableDropIndex } = await loadBundledModule('src/workspace/use-project-kanban-drag.jsx', { shimReactDom: true });
  const midpoints = [100, 260, 420];
  assert.equal(resolveStableDropIndex(95, midpoints, null), 0);
  assert.equal(resolveStableDropIndex(105, midpoints, null), 1);
  assert.equal(resolveStableDropIndex(112, midpoints, 0), 0);
  assert.equal(resolveStableDropIndex(118, midpoints, 0), 1);
  assert.equal(resolveStableDropIndex(88, midpoints, 1), 1);
  assert.equal(resolveStableDropIndex(82, midpoints, 1), 0);
  assert.equal(resolveStableDropIndex(300, [], null), 0);
});

test('computeDragTiltDeg 按水平速度计算动态倾角并限幅在 ±3.5deg', async () => {
  const { computeDragTiltDeg } = await loadBundledModule('src/workspace/use-project-kanban-drag.jsx', { shimReactDom: true });
  assert.equal(computeDragTiltDeg(0), 0);
  assert.equal(computeDragTiltDeg(Number.NaN), 0);
  assert.ok(computeDragTiltDeg(600) > 1);
  assert.ok(computeDragTiltDeg(-600) < -1);
  assert.ok(computeDragTiltDeg(100_000) <= 3.5);
  assert.ok(computeDragTiltDeg(-100_000) >= -3.5);
});

test('[业务] #130Y：formatProjectPath 精简宿主目录前缀', () => {
  const sampleMacPath = ['', 'Users', 'alice', 'code', 'demo-shop'].join('/');
  const sampleLinuxPath = ['', 'home', 'dev', 'apps', 'mall'].join('/');
  assert.equal(formatProjectPath(sampleMacPath), '~/code/demo-shop');
  assert.equal(formatProjectPath(sampleLinuxPath), '~/apps/mall');
  assert.equal(formatProjectPath('/workspace/apps/mall'), '/workspace/apps/mall');
  assert.equal(formatProjectPath(''), '');
});
