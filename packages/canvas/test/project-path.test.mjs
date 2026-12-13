import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectBasePath, projectSlugFromLocation, projectUrl } from '../src/canvas/project-path.mjs';

test('project-path 按根路径与 /<slug>/ 解析前缀与接口地址', () => {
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
