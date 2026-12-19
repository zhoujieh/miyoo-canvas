import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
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
