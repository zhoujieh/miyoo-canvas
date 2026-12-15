import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareDenseDemo } from '../../../scripts/demo.mjs';
import { prepareDemoProject, shopDir } from '../../../scripts/demo-project.mjs';
import { startDemoFixtures } from '../../../examples/demo-shop/serve.mjs';
import { projectIdFor } from '../../server/project-location.mjs';
import { start } from '../../server/server.mjs';
import { waitFor, withBrowser } from './cdp.mjs';

const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-demo-profile-')));
const denseDir = fileURLToPath(new URL('../../../examples/dense-v0/', import.meta.url));
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));
const oldHome = process.env.MIYOO_HOME;
const shots = process.env.MIYOO_E2E_SHOT_DIR;
const html = await readFile(path.join(denseDir, 'inspect.html'));
const upstream = http.createServer((req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end(html));
let fixtures, sends = 0;
const hostAdapter = { name: 'orca', async send() { sends++; throw new Error('禁止投递'); } };

async function request(url, options = {}) {
  const { host, port, pathname, search } = new URL(url);
  const response = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname + search, ...options,
      headers: { Host: host, ...options.headers } }, resolve);
    req.on('error', reject);
    req.end(options.body);
  });
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  return { status: response.statusCode, text: Buffer.concat(chunks).toString() };
}

try {
  process.env.MIYOO_HOME = path.join(root, 'home');
  if (shots) await mkdir(shots, { recursive: true });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  fixtures = await startDemoFixtures({ webPort: 0, rawPort: 0, previewAPort: 0, previewBPort: 0 });
  const alias = path.join(root, 'alias');
  await mkdir(path.join(root, 'real'));
  await symlink(path.join(root, 'real'), alias, 'dir');
  const ids = new Set();
  for (const dense of [false, true]) {
    const name = dense ? 'dense' : 'shop';
    const expectedNotes = (await Promise.all((dense ? [denseDir] : [shopDir])
      .map(dir => readJson(path.join(dir, 'canvas/annotations.json'))))).flatMap(doc => doc.items);
    const count = expectedNotes.filter(item => item.status === 'open').length;
    const create = async demoRoot => {
      const projectDir = path.join(demoRoot, 'project');
      const profileDir = path.join(demoRoot, 'profile');
      await (dense ? prepareDenseDemo : prepareDemoProject)({
        demoRoot, projectDir, profileDir,
        upstreamOrigin: 'http://127.0.0.1:' + upstream.address().port,
        webOrigin: fixtures.webOrigin, rawOrigin: fixtures.rawOrigin,
      });
      const config = await readJson(path.join(profileDir, 'profile.json'));
      assert.equal(config.id, projectIdFor(await realpath(projectDir)));
      assert.deepEqual(config.services.map(s => s.id), dense ? ['design'] : ['demo-web', 'demo-raw']);
      assert.deepEqual((await readJson(path.join(projectDir, 'canvas/annotations.json'))).items, expectedNotes);
      return { config, project: projectDir, profile: profileDir };
    };
    const first = await create(path.join(alias, name));
    const { config, project, profile } = await create(path.join(root, 'real', name));
    assert.equal(config.id, first.config.id);
    const other = await create(path.join(root, 'other', name));
    assert.notEqual(config.id, other.config.id);
    ids.add(config.id);
    const app = await start({ port: 0, project, profile, hostAdapter });
    try {
      const canvas = await request(app.origin + '/' + app.slug + '/api/canvas');
      assert.equal(canvas.status, 200);
      const { canvas: doc, runtime } = JSON.parse(canvas.text);
      assert.equal(doc.scenes.length, dense ? 14 : 30);
      for (const service of runtime.services) {
        const scene = doc.scenes.find(entry => entry.source?.service === service.id);
        const target = new URL(scene.source.path, service.proxyOrigin);
        assert.equal(target.host, `${service.id}.${app.slug}.${new URL(app.origin).host}`);
        const page = await request(target);
        assert.equal(page.status, 200);
        assert.match(page.text, /__miyoo\/bridge\.js/);
      }
      const changes = await request(app.origin + '/' + app.slug + '/api/changes');
      assert.equal(changes.status, 200);
      assert.equal(JSON.parse(changes.text).summary.remaining, count);
      await withBrowser(path.join(root, 'chrome-' + name), async b => {
        await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
        const trigger = '[data-testid="change-sheet-trigger"]';
        if (count === 0) {
          await b.wait('[data-board]');
          assert.equal(await b.query(`${trigger}[data-count="0"][data-single-icon="true"]`), true, '无待办时合体胶囊常驻并显示正圆占位');
          assert.equal(await b.query(`${trigger} .change-sheet-trigger-count`), false, '无待办时不显示修改数量');
          return;
        }
        await waitFor(async () => await b.text(trigger) === count + ' 项修改', '左下修改数量');
        await b.click(trigger);
        await b.wait('#unified-change-sheet-popover');
        if (shots) await b.shot(path.join(shots, name + '-profile.png'));
      });
      console.log('实测', name, doc.scenes.length, '画板，原评论', expectedNotes.length, '条，待办', count, '项，同路径重建、别名、异路径、代理与入口通过');
    } finally { await app.close(); }

    const wrong = await start({ port: 0, project, profile: other.profile, hostAdapter });
    try {
      for (const [endpoint, options] of [['', {}], ['/notify', {
        method: 'POST', headers: { Origin: wrong.origin, 'Content-Type': 'application/json' }, body: '{}',
      }]]) {
        const result = await request(wrong.origin + '/' + wrong.slug + '/api/changes' + endpoint, options);
        assert.equal(result.status, 403);
        assert.equal(JSON.parse(result.text).code, 'PROJECT_MISMATCH');
      }
    } finally { await wrong.close(); }
  }
  assert.equal(ids.size, 2);
  assert.equal(sends, 0);
  console.log('实测两类演示错配读和通知均为 403 PROJECT_MISMATCH，替身宿主调用 0 次');
} finally {
  if (oldHome === undefined) delete process.env.MIYOO_HOME;
  else process.env.MIYOO_HOME = oldHome;
  await fixtures?.close();
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
  await rm(root, { recursive: true, force: true });
}
