import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  buildBoardCoverLayout,
  buildProjectUrl,
  filterProjects,
  formatLastUsed,
  formatProjectPath,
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
    url: '/demo-shop/',
  },
  {
    slug: 'billing-portal',
    title: '结算中心',
    projectDir: '/workspace/apps/billing',
    loaded: false,
    boardCount: 1,
    lastUsedAt: '2026-12-10T09:50:00Z',
    url: '/billing-portal/',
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
];

test('filterProjects 按名称、slug、目录路径即时过滤并支持运行状态筛选', () => {
  assert.equal(filterProjects(sampleProjects, { query: '', status: 'all' }).length, 3);
  assert.deepEqual(
    filterProjects(sampleProjects, { query: '', status: 'loaded' }).map(p => p.slug),
    ['demo-shop'],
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

test('ProjectListPage 组件可正常加载并渲染初始状态', async () => {
  const { ProjectListPage } = await loadBundledModule('src/workspace/project-list.jsx', { shimReactDom: true });
  const html = renderToStaticMarkup(React.createElement(ProjectListPage));
  assert.match(html, /正在读取/);
});

test('[业务] #130Y：formatProjectPath 精简宿主目录前缀', () => {
  const sampleMacPath = ['', 'Users', 'alice', 'code', 'demo-shop'].join('/');
  const sampleLinuxPath = ['', 'home', 'dev', 'apps', 'mall'].join('/');
  assert.equal(formatProjectPath(sampleMacPath), '~/code/demo-shop');
  assert.equal(formatProjectPath(sampleLinuxPath), '~/apps/mall');
  assert.equal(formatProjectPath('/workspace/apps/mall'), '/workspace/apps/mall');
  assert.equal(formatProjectPath(''), '');
});
