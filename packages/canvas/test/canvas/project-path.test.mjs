import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  projectBasePath,
  projectSlugFromLocation,
  projectUrl,
  readPageToken,
  withPageTokenHeaders,
} from '../../src/canvas/project-path.mjs';

test('[业务] project-path 按根路径与 /<slug>/ 解析前缀与接口地址', () => {
  assert.equal(projectSlugFromLocation('/'), null);
  assert.equal(projectSlugFromLocation('/shop265/'), 'shop265');
  assert.equal(projectSlugFromLocation('/shop265'), 'shop265');
  assert.equal(projectSlugFromLocation('/wego-album/?scene=home'), 'wego-album');

  assert.equal(projectBasePath('/'), '');
  assert.equal(projectBasePath('/shop265/'), '/shop265');

  assert.equal(projectUrl('/api/canvas', '/shop265/'), '/shop265/api/canvas');
  assert.equal(projectUrl('assets/logo.png', '/shop265/'), '/shop265/assets/logo.png');
  assert.equal(projectUrl('/api/projects', '/'), '/api/projects');
});

test('[鉴权] readPageToken 与 withPageTokenHeaders 从 meta 标签提取并注入 X-Miyoo-Page-Token', () => {
  const docWithToken = {
    querySelector: selector => (selector === 'meta[name="miyoo-page-token"]'
      ? { getAttribute: name => (name === 'content' ? 'abc123token' : null) }
      : null),
  };
  const emptyDoc = { querySelector: () => null };

  assert.equal(readPageToken(docWithToken), 'abc123token');
  assert.equal(readPageToken(emptyDoc), '');
  assert.equal(readPageToken(null), '');

  assert.deepEqual(
    withPageTokenHeaders({ 'Content-Type': 'application/json' }, docWithToken),
    { 'Content-Type': 'application/json', 'X-Miyoo-Page-Token': 'abc123token' },
  );
  assert.deepEqual(
    withPageTokenHeaders({ 'Content-Type': 'application/json' }, emptyDoc),
    { 'Content-Type': 'application/json' },
  );
});
