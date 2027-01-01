import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { projectScope as serverProjectScope } from '../packages/server/src/domains/kernel/project.mjs';
import { start as startServer } from '../packages/server/src/server.mjs';
import { pullFeedback } from './pull-feedback.mjs';
import {
  collectPublishFiles,
  findUnpulledIncrements,
  PublishGuardError,
  publishProject,
} from './publish.mjs';

async function withTempDir(run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-publish-test-'));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function seedLocalProject(projectDir) {
  const desc = path.join(projectDir, 'canvas');
  await mkdir(path.join(desc, 'assets'), { recursive: true });
  await mkdir(path.join(desc, 'mocks'), { recursive: true });
  await mkdir(path.join(desc, 'thumbnails'), { recursive: true });

  await writeFile(path.join(desc, 'canvas.json'), JSON.stringify({ schema: SCHEMA_VERSION, title: 'Demo' }, null, 2) + '\n');
  await writeFile(path.join(desc, 'layout.json'), JSON.stringify({ schema: SCHEMA_VERSION, nodes: {} }, null, 2) + '\n');
  await writeFile(path.join(desc, 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    items: [
      { id: 'a-1', scene: 'home', point: { x: 0.2, y: 0.2 }, text: '初始评论', status: 'open' },
    ],
  }, null, 2) + '\n');
  await writeFile(path.join(desc, 'assets', 'logo.svg'), '<svg></svg>\n');
  await writeFile(path.join(desc, 'mocks', 'user.json'), '{"ok":true}\n');
  await writeFile(path.join(desc, 'thumbnails', 'home.png'), 'png-bytes');

  // 严禁推送的本机状态与锁文件（包括混入白名单目录的同名文件）
  await writeFile(path.join(desc, 'profile.json'), '{"secret":"local-cookie"}\n');
  await writeFile(path.join(desc, 'overrides.json'), '{"local":true}\n');
  await writeFile(path.join(desc, 'changes.json'), '{"batches":[]}\n');
  await writeFile(path.join(desc, 'agent-sessions.json'), '{"sessions":[]}\n');
  await writeFile(path.join(desc, 'canvas.json.lock'), 'pid\n');
  await writeFile(path.join(desc, 'assets', 'profile.json'), '{"nested-secret":true}\n');
  await writeFile(path.join(desc, 'mocks', 'temp.tmp'), 'tmp\n');
}

test('findUnpulledIncrements 精确识别远端新增标注与新增追评', () => {
  const localDoc = {
    schema: SCHEMA_VERSION,
    items: [
      { id: 'a-1', 'x-replies': [{ id: 'r-1' }] },
      { id: 'a-local-only' },
    ],
  };
  const remoteSame = {
    schema: SCHEMA_VERSION,
    items: [{ id: 'a-1', 'x-replies': [{ id: 'r-1' }] }],
  };
  assert.equal(findUnpulledIncrements(localDoc, remoteSame).hasUnpulled, false);

  const remoteMore = {
    schema: SCHEMA_VERSION,
    items: [
      { id: 'a-1', 'x-replies': [{ id: 'r-1' }, { id: 'r-2' }] },
      { id: 'a-remote-2' },
    ],
  };
  const diff = findUnpulledIncrements(localDoc, remoteMore);
  assert.equal(diff.hasUnpulled, true);
  assert.deepEqual(diff.missingAnnotationIds, ['a-remote-2']);
  assert.deepEqual(diff.missingReplies, [{ annotationId: 'a-1', replyId: 'r-2' }]);
});

test('publishProject 严格按白名单推送且绝不推送本机状态文件', async () => {
  await withTempDir(async root => {
    const localProject = path.join(root, 'local-proj');
    const localHome = path.join(root, 'local-home');
    const targetProject = path.join(root, 'remote-proj');
    const distDir = path.join(root, 'web-dist');

    await seedLocalProject(localProject);
    await mkdir(localHome, { recursive: true });
    await mkdir(distDir, { recursive: true });
    await writeFile(path.join(distDir, 'index.html'), '<h1>demo</h1>\n');

    const files = await collectPublishFiles(path.join(localProject, 'canvas'));
    assert.deepEqual(files.sort(), [
      'annotations.json',
      'assets/logo.svg',
      'canvas.json',
      'layout.json',
      'mocks/user.json',
      'thumbnails/home.png',
    ]);

    // dry-run 不写入远端目录
    const dry = await publishProject({
      projectDir: localProject,
      target: targetProject,
      homeDir: localHome,
      distDir,
      dryRun: true,
    });
    assert.equal(dry.dryRun, true);
    assert.deepEqual(dry.distFiles, ['index.html']);
    await assert.rejects(() => stat(path.join(targetProject, 'canvas', 'canvas.json')));

    // 正式推送
    const res = await publishProject({
      projectDir: localProject,
      target: targetProject,
      homeDir: localHome,
      distDir,
    });
    assert.equal(res.dryRun, false);
    assert.ok(res.watermarkPath);
    assert.equal(await readFile(path.join(targetProject, 'canvas', 'assets', 'logo.svg'), 'utf8'), '<svg></svg>\n');
    assert.equal(await readFile(path.join(targetProject, 'dist', 'index.html'), 'utf8'), '<h1>demo</h1>\n');

    for (const forbidden of [
      'profile.json',
      'overrides.json',
      'changes.json',
      'agent-sessions.json',
      'canvas.json.lock',
      'assets/profile.json',
      'mocks/temp.tmp',
    ]) {
      await assert.rejects(
        () => stat(path.join(targetProject, 'canvas', forbidden)),
        `严禁推送 ${forbidden}`,
      );
    }
  });
});

test('publishProject 遇远端未拉取标注或追评时硬拒绝，pullFeedback 后可正常推送', async () => {
  await withTempDir(async root => {
    const localProject = path.join(root, 'local-proj');
    const localHome = path.join(root, 'local-home');
    const remoteProject = path.join(root, 'remote-proj');

    await seedLocalProject(localProject);
    await mkdir(localHome, { recursive: true });
    await publishProject({ projectDir: localProject, target: remoteProject, homeDir: localHome });

    // 模拟远端新增了一条标注和一条追评
    await writeFile(path.join(remoteProject, 'canvas', 'annotations.json'), JSON.stringify({
      schema: SCHEMA_VERSION,
      items: [
        {
          id: 'a-1',
          scene: 'home',
          point: { x: 0.2, y: 0.2 },
          text: '初始评论',
          status: 'open',
          'x-replies': [{ id: 'r-cloud-1', text: '云端追评', author: '访客', createdAt: '2026-12-19T02:00:00.000Z' }],
        },
        {
          id: 'a-cloud-2',
          scene: 'home',
          point: { x: 0.7, y: 0.8 },
          text: '云端新评',
          status: 'open',
        },
      ],
    }, null, 2) + '\n');

    // 本地未拉取直接推 -> 必须硬拒绝（包括 dry-run）
    await assert.rejects(
      () => publishProject({ projectDir: localProject, target: remoteProject, homeDir: localHome }),
      error => error instanceof PublishGuardError
        && error.code === 'UNPULLED_REMOTE_FEEDBACK'
        && error.missingAnnotationIds.includes('a-cloud-2')
        && error.missingReplies.some(r => r.replyId === 'r-cloud-1'),
    );
    await assert.rejects(
      () => publishProject({ projectDir: localProject, target: remoteProject, homeDir: localHome, dryRun: true }),
      PublishGuardError,
    );

    // 先 pull-feedback 合并后，再次 publish 正常通过
    await pullFeedback({ projectDir: localProject, remote: remoteProject, homeDir: localHome });
    const afterPull = await publishProject({ projectDir: localProject, target: remoteProject, homeDir: localHome });
    assert.equal(afterPull.forced, false);
    assert.equal(afterPull.guard.hasUnpulled, false);

    // 若远端又有新评论，显式应急开关可强制覆盖
    await writeFile(path.join(remoteProject, 'canvas', 'annotations.json'), JSON.stringify({
      schema: SCHEMA_VERSION,
      items: [{ id: 'a-emergency', scene: 'home', point: { x: 0.1, y: 0.1 }, text: '应急前远端评论' }],
    }, null, 2) + '\n');
    const forced = await publishProject({
      projectDir: localProject,
      target: remoteProject,
      homeDir: localHome,
      forceOverwriteRemote: true,
    });
    assert.equal(forced.forced, true);
  });
});

test('publishProject 拒绝恶意前导 - 与 shell 元字符 SSH 目标参数', async () => {
  await withTempDir(async root => {
    const localProject = path.join(root, 'local-proj');
    await seedLocalProject(localProject);
    for (const badTarget of [
      '-oProxyCommand=id:/srv/demo',
      '-e:/srv/demo',
      'deploy@host;rm -rf /:/srv/demo',
      'deploy@example.com:/srv/demo|id',
      'deploy@example.com:/srv/demo$(id)',
      'deploy@example.com:/srv/demo/../etc',
    ]) {
      await assert.rejects(
        () => publishProject({ projectDir: localProject, target: badTarget, dryRun: true }),
        /禁止|不安全|无效|元字符/,
      );
    }
    await assert.rejects(
      () => publishProject({
        projectDir: localProject,
        target: path.join(root, 'ok-target'),
        distDir: localProject,
        targetDist: '-oProxyCommand=id:/srv/dist',
        dryRun: true,
      }),
      /禁止|不安全|无效|元字符/,
    );
  });
});

test('删评墓碑完整闭环：云端删评留墓碑 -> pull-feedback 移除 -> 再 publish 绝不复活评论', async () => {
  await withTempDir(async root => {
    const localProject = path.join(root, 'local-proj');
    const localHome = path.join(root, 'local-home');
    const remoteProject = path.join(root, 'remote-proj');
    await seedLocalProject(localProject);
    await mkdir(localHome, { recursive: true });

    // 本机与云端均有评论 a-1
    await publishProject({ projectDir: localProject, target: remoteProject, homeDir: localHome });

    // 云端访客删除评论 a-1 并留下墓碑
    await writeFile(path.join(remoteProject, 'canvas', 'annotations.json'), JSON.stringify({
      schema: SCHEMA_VERSION,
      items: [],
      'x-deleted-annotations': [{ id: 'a-1', deletedAt: '2026-12-19T04:00:00.000Z' }],
    }, null, 2) + '\n');

    // 未拉取前直接 publish 会因存在未拉取远端删评墓碑而被拒
    await assert.rejects(
      () => publishProject({ projectDir: localProject, target: remoteProject, homeDir: localHome }),
      PublishGuardError,
    );

    // 本机执行 pull-feedback -> a-1 被移除并保留墓碑
    const pulled = await pullFeedback({ projectDir: localProject, remote: remoteProject, homeDir: localHome });
    assert.equal(pulled.stats.removedItems, 1);
    const localAfterPull = JSON.parse(await readFile(path.join(localProject, 'canvas', 'annotations.json'), 'utf8'));
    assert.deepEqual(localAfterPull.items, []);
    assert.equal(localAfterPull['x-deleted-annotations'][0].id, 'a-1');

    // 再执行 publish -> 云端与本机均不会复活评论 a-1
    await publishProject({ projectDir: localProject, target: remoteProject, homeDir: localHome });
    const remoteAfterPublish = JSON.parse(await readFile(path.join(remoteProject, 'canvas', 'annotations.json'), 'utf8'));
    assert.deepEqual(remoteAfterPublish.items, []);
    assert.equal(remoteAfterPublish['x-deleted-annotations'][0].id, 'a-1');
  });
});

test('publishProject 本地目录与公网服务端 CAS 写入：并发新增评论时拒绝覆盖不丢评，墓碑删除联动清理云端 MP4', async t => {
  await withTempDir(async root => {
    const localProject = path.join(root, 'local-proj');
    const localHome = path.join(root, 'local-home');
    const targetDir = path.join(root, 'local-target');
    await seedLocalProject(localProject);
    await mkdir(localHome, { recursive: true });
    await publishProject({ projectDir: localProject, target: targetDir, homeDir: localHome });

    // 1) 本地目录模式 CAS：推送窗口内并发写入目标 annotations.json -> store 锁 CAS 拒写且新评论不丢
    await assert.rejects(
      () => publishProject({
        projectDir: localProject,
        target: targetDir,
        homeDir: localHome,
        beforeWrite: async () => {
          await writeFile(path.join(targetDir, 'canvas', 'annotations.json'), JSON.stringify({
            schema: SCHEMA_VERSION,
            items: [
              { id: 'a-1', scene: 'home', point: { x: 0.2, y: 0.2 }, text: '初始评论', status: 'open' },
              { id: 'a-race', scene: 'home', point: { x: 0.8, y: 0.8 }, text: '并发新增评论', status: 'open' },
            ],
          }, null, 2) + '\n');
        },
      }),
      error => error instanceof PublishGuardError && error.conflict === true,
    );
    const preserved = JSON.parse(await readFile(path.join(targetDir, 'canvas', 'annotations.json'), 'utf8'));
    assert.ok(preserved.items.some(item => item.id === 'a-race'));

    // 2) 运行中的公网服务端 CAS 同步 + 墓碑联动清理云端 MP4
    const cloudProject = path.join(root, 'cloud-proj');
    const cloudDesc = path.join(cloudProject, 'canvas');
    const cloudHome = path.join(root, 'cloud-home');
    await mkdir(cloudDesc, { recursive: true });
    const vidDel = '11111111-1111-4111-8111-111111111111';
    const vidKeep = '22222222-2222-4222-8222-222222222222';
    const canvasDoc = {
      schema: SCHEMA_VERSION,
      title: 'Cloud Demo',
      scenes: [{ id: 'home', title: 'Home', source: { kind: 'placeholder' } }],
    };
    const initialAnns = {
      schema: SCHEMA_VERSION,
      items: [
        {
          id: 'note-del',
          scene: 'home',
          point: { x: 0.2, y: 0.2 },
          text: '带视频待删评论',
          status: 'open',
          'x-attachments': [{ id: vidDel, kind: 'video', name: 'del.mp4', mime: 'video/mp4' }],
        },
        {
          id: 'note-keep',
          scene: 'home',
          point: { x: 0.6, y: 0.6 },
          text: '带视频保留评论',
          status: 'open',
          'x-attachments': [{ id: vidKeep, kind: 'video', name: 'keep.mp4', mime: 'video/mp4' }],
        },
      ],
    };
    await writeFile(path.join(localProject, 'canvas', 'canvas.json'), JSON.stringify(canvasDoc, null, 2) + '\n');
    await writeFile(path.join(localProject, 'canvas', 'annotations.json'), JSON.stringify(initialAnns, null, 2) + '\n');
    await writeFile(path.join(cloudDesc, 'canvas.json'), JSON.stringify(canvasDoc, null, 2) + '\n');
    await writeFile(path.join(cloudDesc, 'annotations.json'), JSON.stringify(initialAnns, null, 2) + '\n');

    const cloudScope = await serverProjectScope(cloudDesc, undefined);
    const cloudMediaDir = path.join(cloudHome, 'review-media', cloudScope);
    await mkdir(cloudMediaDir, { recursive: true });
    await writeFile(path.join(cloudMediaDir, `${vidDel}.mp4`), Buffer.from('cloud-mp4-del'));
    await writeFile(path.join(cloudMediaDir, `${vidKeep}.mp4`), Buffer.from('cloud-mp4-keep'));

    const app = await startServer({
      port: 0,
      lock: false,
      miyooHome: cloudHome,
      serverMode: 'public-review',
      baseDomain: 'canvas.example.com',
      publicProtocol: 'https',
      cloudConfig: {
        sessionSecret: 'pub-cas-secret-0123456789abcdef',
        syncToken: 'pub-sync-token-0123456789abcdef',
        projects: {
          demo: { projectDir: cloudProject, viewToken: 'v-tok', reviewToken: 'r-tok' },
        },
      },
    });
    t.after(() => app.close());

    // 自定义 http fetch 适配器（向本机回环端口发送 Host: canvas.example.com）
    const httpFetch = (url, init = {}) => new Promise((resolve, reject) => {
      const parsed = new URL(url);
      const req = http.request({
        hostname: '127.0.0.1',
        port: app.port,
        method: init.method || 'GET',
        path: parsed.pathname + parsed.search,
        headers: { Host: 'canvas.example.com', ...(init.headers ?? {}) },
      }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            statusText: res.statusMessage || '',
            json: async () => JSON.parse(text),
            text: async () => text,
          });
        });
      });
      req.on('error', reject);
      if (init.body) req.write(init.body);
      req.end();
    });

    // 本机删除带 MP4 的 note-del 并记录墓碑
    await writeFile(path.join(localProject, 'canvas', 'annotations.json'), JSON.stringify({
      schema: SCHEMA_VERSION,
      items: [initialAnns.items[1]],
      'x-deleted-annotations': [{ id: 'note-del', deletedAt: '2026-12-19T05:00:00.000Z' }],
    }, null, 2) + '\n');

    // 先验证并发新增评论时服务端 CAS 返回 409 拒绝覆盖
    await assert.rejects(
      () => publishProject({
        projectDir: localProject,
        target: cloudProject,
        homeDir: localHome,
        syncUrl: 'https://canvas.example.com/demo',
        syncToken: 'pub-sync-token-0123456789abcdef',
        fetchImpl: httpFetch,
        beforeWrite: async () => {
          await writeFile(path.join(cloudDesc, 'annotations.json'), JSON.stringify({
            schema: SCHEMA_VERSION,
            items: [
              ...initialAnns.items,
              { id: 'note-cloud-race', scene: 'home', point: { x: 0.9, y: 0.9 }, text: '推送期间云端并发新增', status: 'open' },
            ],
          }, null, 2) + '\n');
        },
      }),
      error => error instanceof PublishGuardError && error.conflict === true,
    );
    const cloudAfterRace = JSON.parse(await readFile(path.join(cloudDesc, 'annotations.json'), 'utf8'));
    assert.ok(cloudAfterRace.items.some(i => i.id === 'note-cloud-race'));

    // 先 pull-feedback 合并云端并发新增评论，再执行 publish -> 云端 note-del 消失且对应 MP4 文件被物理删除
    await pullFeedback({ projectDir: localProject, remote: cloudProject, homeDir: localHome });
    await publishProject({
      projectDir: localProject,
      target: cloudProject,
      homeDir: localHome,
      syncUrl: 'https://canvas.example.com/demo',
      syncToken: 'pub-sync-token-0123456789abcdef',
      fetchImpl: httpFetch,
    });
    const cloudFinal = JSON.parse(await readFile(path.join(cloudDesc, 'annotations.json'), 'utf8'));
    assert.equal(cloudFinal.items.some(i => i.id === 'note-del'), false);
    assert.equal(cloudFinal.items.some(i => i.id === 'note-cloud-race'), true);
    assert.equal(cloudFinal.items.some(i => i.id === 'note-keep'), true);
    assert.deepEqual(await readdir(cloudMediaDir), [`${vidKeep}.mp4`]);
  });
});

test('publishProject 严禁推送 cloud-config.json/credentials.json，并在推前扫描拦截未脱敏凭据与非法身份字段', async () => {
  await withTempDir(async root => {
    const localProject = path.join(root, 'local-proj');
    const localHome = path.join(root, 'local-home');
    const targetProject = path.join(root, 'remote-proj');

    await seedLocalProject(localProject);
    await mkdir(localHome, { recursive: true });
    const desc = path.join(localProject, 'canvas');

    // 1) cloud-config.json / credentials.json 无论在根目录还是白名单子目录均被 FORBIDDEN_BASENAMES 排除
    await writeFile(path.join(desc, 'cloud-config.json'), '{"sessionSecret":"top-secret-1234567890"}\n');
    await writeFile(path.join(desc, 'credentials.json'), '{"vip":{"cookies":{"sid":"secret"}}}\n');
    await writeFile(path.join(desc, 'mocks', 'cloud-config.json'), '{"leaked":true}\n');
    await writeFile(path.join(desc, 'assets', 'credentials.json'), '{"leaked":true}\n');

    const collected = await collectPublishFiles(desc);
    assert.equal(collected.some(file => file.includes('cloud-config.json') || file.includes('credentials.json')), false);

    // 2) mocks/*.json 已脱敏 [REDACTED] 头可正常放行
    await writeFile(path.join(desc, 'mocks', 'safe-redacted.json'), JSON.stringify({
      id: 'safe-redacted',
      rules: [{
        id: 'r1',
        match: { method: 'GET', path: '/api/me' },
        mode: 'replace',
        headers: { 'content-type': 'application/json', authorization: '[REDACTED]', cookie: '[REDACTED]' },
        body: { ok: true },
      }],
    }, null, 2));
    const safeDry = await publishProject({ projectDir: localProject, target: targetProject, homeDir: localHome, dryRun: true });
    assert.equal(safeDry.dryRun, true);

    // 3) mocks/*.json 含未脱敏 Authorization / Cookie / Set-Cookie 头 -> PublishGuardError 硬阻断
    await writeFile(path.join(desc, 'mocks', 'leaked-auth.json'), JSON.stringify({
      id: 'leaked-auth',
      rules: [{
        id: 'r1',
        match: { method: 'GET', path: '/api/me' },
        mode: 'replace',
        headers: { Authorization: 'Bearer real-secret-token-999', 'Set-Cookie': 'sid=real-session-cookie; Path=/' },
        body: { ok: true },
      }],
    }, null, 2));
    await assert.rejects(
      () => publishProject({ projectDir: localProject, target: targetProject, homeDir: localHome }),
      error => {
        assert.ok(error instanceof PublishGuardError);
        assert.equal(error.code, 'CREDENTIAL_IN_PUBLISH');
        assert.equal(error.message.includes('real-secret-token-999'), false, '报错不得回显明文凭据');
        assert.equal(error.message.includes('real-session-cookie'), false, '报错不得回显明文 Cookie');
        return true;
      },
    );
    await rm(path.join(desc, 'mocks', 'leaked-auth.json'));

    // 4) canvas.json identities[] 含额外非白名单字段或凭据字段 -> PublishGuardError 硬阻断
    await writeFile(path.join(desc, 'canvas.json'), JSON.stringify({
      schema: SCHEMA_VERSION,
      title: 'Demo',
      identities: [{ id: 'vip', name: 'VIP', extraField: 'not-allowed' }],
    }, null, 2));
    await assert.rejects(
      () => publishProject({ projectDir: localProject, target: targetProject, homeDir: localHome }),
      error => error instanceof PublishGuardError && error.code === 'CREDENTIAL_IN_PUBLISH',
    );

    await writeFile(path.join(desc, 'canvas.json'), JSON.stringify({
      schema: SCHEMA_VERSION,
      title: 'Demo',
      identities: [{ id: 'vip', name: 'VIP', cookies: { sid: 'leaked-sid' } }],
    }, null, 2));
    await assert.rejects(
      () => publishProject({ projectDir: localProject, target: targetProject, homeDir: localHome }),
      error => error instanceof PublishGuardError && error.code === 'CREDENTIAL_IN_PUBLISH',
    );
    // 确认未写入远端目标
    await assert.rejects(() => stat(path.join(targetProject, 'canvas', 'canvas.json')));
  });
});

test('publishProject 同步 frames/ 与三份次级 JSON 并对三份 JSON 执行推前凭据扫描', async () => {
  await withTempDir(async root => {
    const localProject = path.join(root, 'local-proj');
    const localHome = path.join(root, 'local-home');
    const targetProject = path.join(root, 'remote-proj');
    const desc = path.join(localProject, 'canvas');

    await seedLocalProject(localProject);
    await mkdir(localHome, { recursive: true });
    await mkdir(path.join(desc, 'frames'), { recursive: true });
    await writeFile(path.join(desc, 'frames', 'frame-demo-1.html'), '<!doctype html><div>demo</div>\n');
    await writeFile(path.join(desc, 'component-library.json'), JSON.stringify({ schemaVersion: 1, components: [] }, null, 2));
    await writeFile(path.join(desc, 'requirement-board.json'), JSON.stringify({ schemaVersion: 1, items: [] }, null, 2));
    await writeFile(path.join(desc, 'metrics-snapshots.json'), JSON.stringify({ schemaVersion: 1, snapshots: [] }, null, 2));

    const files = await collectPublishFiles(desc);
    assert.ok(files.includes('frames/frame-demo-1.html'));
    assert.ok(files.includes('component-library.json'));
    assert.ok(files.includes('requirement-board.json'));
    assert.ok(files.includes('metrics-snapshots.json'));

    await publishProject({ projectDir: localProject, target: targetProject, homeDir: localHome });
    assert.equal(await readFile(path.join(targetProject, 'canvas', 'frames', 'frame-demo-1.html'), 'utf8'), '<!doctype html><div>demo</div>\n');
    assert.ok(await stat(path.join(targetProject, 'canvas', 'component-library.json')));
    assert.ok(await stat(path.join(targetProject, 'canvas', 'requirement-board.json')));
    assert.ok(await stat(path.join(targetProject, 'canvas', 'metrics-snapshots.json')));

    // 任一新增次级 JSON 含未脱敏凭据均被 PublishGuardError 阻断
    for (const badFile of ['component-library.json', 'requirement-board.json', 'metrics-snapshots.json']) {
      const targetFile = path.join(desc, badFile);
      const original = await readFile(targetFile, 'utf8');
      await writeFile(targetFile, JSON.stringify({ schemaVersion: 1, apiToken: 'sk-live-secret-token-123456' }));
      await assert.rejects(
        () => publishProject({ projectDir: localProject, target: path.join(root, `blocked-${badFile}`), homeDir: localHome }),
        error => error instanceof PublishGuardError && error.code === 'CREDENTIAL_IN_PUBLISH',
        `${badFile} 含凭据应被阻断`,
      );
      await writeFile(targetFile, original);
    }

    // frames/*.html 含明文凭据或本机绝对路径均被 PublishGuardError 硬阻断
    const frameFile = path.join(desc, 'frames', 'frame-demo-1.html');
    const origHtml = await readFile(frameFile, 'utf8');
    await writeFile(frameFile, '<!doctype html><div>Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.aaa.bbb</div>');
    await assert.rejects(
      () => publishProject({ projectDir: localProject, target: path.join(root, 'blocked-frame-cred'), homeDir: localHome }),
      error => error instanceof PublishGuardError && error.code === 'CREDENTIAL_IN_PUBLISH',
      'frames HTML 含凭据应被阻断',
    );
    const fakeHostPath = ['', 'Users', 'alice', 'secret', 'avatar.png'].join('/');
    await writeFile(frameFile, `<!doctype html><img src="${fakeHostPath}">`);
    await assert.rejects(
      () => publishProject({ projectDir: localProject, target: path.join(root, 'blocked-frame-path'), homeDir: localHome }),
      error => error instanceof PublishGuardError && error.code === 'CREDENTIAL_IN_PUBLISH',
      'frames HTML 含本机路径应被阻断',
    );
    await writeFile(frameFile, origHtml);
  });
});
