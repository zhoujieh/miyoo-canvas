import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, access, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { lockFilePath } from '../src/domains/kernel/project-location.mjs';
import { start } from '../src/server.mjs';

test('app.close() 在存在活跃 HTTP 长连接时 1500ms 内完成关服并释放端口与锁文件', async () => {
  const miyooHome = await mkdtemp(path.join(tmpdir(), 'miyoo-shutdown-test-'));
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = miyooHome;
  let app;
  let clientReq;
  try {
    app = await start({ port: 0, lock: true });
    const lockPath = lockFilePath(app.port, miyooHome);
    await access(lockPath);

    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    await new Promise((resolve, reject) => {
      clientReq = http.request(
        {
          hostname: '127.0.0.1',
          port: app.port,
          path: '/api/health',
          method: 'GET',
          headers: { Connection: 'keep-alive' },
          agent,
        },
        res => {
          res.resume();
          res.once('end', resolve);
        },
      );
      clientReq.once('error', reject);
      clientReq.end();
    });

    const startedAt = Date.now();
    await app.close();
    const elapsedMs = Date.now() - startedAt;

    assert.ok(elapsedMs < 1500, `关服耗时过长: ${elapsedMs}ms`);
    assert.equal(app.server.listening, false, '监听端口应已释放');
    await assert.rejects(() => access(lockPath), '锁文件应已被清理');
    agent.destroy();
  } finally {
    clientReq?.destroy();
    if (app?.server.listening) await app.close().catch(() => {});
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(miyooHome, { recursive: true, force: true });
  }
});
