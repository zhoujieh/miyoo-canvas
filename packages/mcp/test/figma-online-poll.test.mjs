// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { handleFigmaTool } from '../src/tools/figma.mjs';

/** @param {number} port @param {string} miyooHome */
const serverLockPath = (port, miyooHome) => path.join(miyooHome, 'runtime', `server.${port}.lock`);

/**
 * @param {string} projectDir
 * @param {(pollCount: number) => { status: string, createdSceneIds?: string[], createdBoardIds?: string[], warnings?: string[], message?: string, error?: string }} nextJobState
 */
async function startMockFigmaServer(projectDir, nextJobState) {
  let pollCount = 0;
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/api/projects') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ projects: [{ slug: 'demo-fig', projectDir }] }));
        return;
      }
      if (req.url === '/demo-fig/api/figma/inspect' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          mode: 'file',
          fileKey: 'OnlineKey1234',
          fileName: 'Online Demo',
          targetNodeIds: [],
          pages: [{ id: '0:1', name: 'Main', frameCount: 1, sectionCount: 0 }],
        }));
        return;
      }
      if (req.url === '/demo-fig/api/figma/import' && req.method === 'POST') {
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, jobId: 'figjob-online-1' }));
        return;
      }
      if (req.url === '/demo-fig/api/figma/import/figjob-online-1' && req.method === 'GET') {
        pollCount += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, job: { jobId: 'figjob-online-1', ...nextJobState(pollCount) } }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'not found' }));
    });
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const port = /** @type {import('node:net').AddressInfo} */ (srv.address()).port;
  return {
    port,
    origin: new URL(`http://127.0.0.1:${port}`),
    getPollCount: () => pollCount,
    close: () => new Promise(resolve => srv.close(resolve)),
  };
}

test('[回归] miyoo_import_figma 在线轮询正确解包 { ok, job } 并在 completed / cancelled 终态及时退出', async t => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'miyoo-mcp-figma-poll-'));
  const projectDir = path.join(base, 'proj');
  const miyooHome = path.join(base, 'miyoo-home');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(path.join(miyooHome, 'runtime'), { recursive: true, mode: 0o700 });
  await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    groups: [],
    scenes: [],
    links: [],
  }));
  t.after(() => rm(base, { recursive: true, force: true }));

  // 1) running -> completed：正确解包 pollRes.data.job，立即完成不死循环
  const okSrv = await startMockFigmaServer(projectDir, count => (
    count < 2
      ? { status: 'running', message: '正在编译…' }
      : {
          status: 'completed',
          createdSceneIds: ['scene-fig-1'],
          createdBoardIds: ['board-fig-1'],
          warnings: [],
          message: '已成功导入 1 个 Frame',
        }
  ));
  t.after(() => okSrv.close());
  await writeFile(serverLockPath(okSrv.port, miyooHome), JSON.stringify({ pid: process.pid, port: okSrv.port, token: 'tok-ok' }), { mode: 0o600 });

  const completed = await handleFigmaTool('miyoo_import_figma', {
    url: 'https://www.figma.com/design/OnlineKey1234/Online-Demo',
  }, /** @type {any} */ ({
    project: projectDir,
    origin: okSrv.origin,
    miyooHomeDir: miyooHome,
    figmaPollIntervalMs: 10,
    figmaImportTimeoutMs: 2000,
    runSerializedWrite: (/** @type {() => Promise<unknown>} */ fn) => fn(),
  }));
  assert.equal(completed.ok, true);
  assert.equal(completed.via, 'server');
  assert.deepEqual(completed.createdSceneIds, ['scene-fig-1']);
  assert.deepEqual(completed.createdBoardIds, ['board-fig-1']);
  assert.equal(okSrv.getPollCount(), 2);

  // 2) cancelled 终态：立即抛出取消异常而不等到超时
  const cancelSrv = await startMockFigmaServer(projectDir, () => ({
    status: 'cancelled',
    error: '项目已卸载，Figma 导入任务已取消',
    message: 'Figma 导入任务已取消',
  }));
  t.after(() => cancelSrv.close());
  await writeFile(serverLockPath(cancelSrv.port, miyooHome), JSON.stringify({ pid: process.pid, port: cancelSrv.port, token: 'tok-cancel' }), { mode: 0o600 });

  await assert.rejects(
    () => handleFigmaTool('miyoo_import_figma', {
      url: 'https://www.figma.com/design/OnlineKey1234/Online-Demo',
    }, /** @type {any} */ ({
      project: projectDir,
      origin: cancelSrv.origin,
      miyooHomeDir: miyooHome,
      figmaPollIntervalMs: 10,
      figmaImportTimeoutMs: 2000,
      runSerializedWrite: (/** @type {() => Promise<unknown>} */ fn) => fn(),
    })),
    /已取消/,
  );
  assert.equal(cancelSrv.getPollCount(), 1);
});
