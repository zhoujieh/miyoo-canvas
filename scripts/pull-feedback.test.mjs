import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import {
  computeLocalProjectScope,
  computeProjectScopeFromPaths,
  mergeAnnotations,
  pullFeedback,
  syncWatermarkPath,
} from './pull-feedback.mjs';

const VIDEO_ID_1 = '11111111-1111-4111-8111-111111111111';
const VIDEO_ID_2 = '22222222-2222-4222-8222-222222222222';

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makeFakeMp4(tag) {
  return Buffer.from(`fake-mp4-payload-${tag}`);
}

async function withTempDir(run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-pull-test-'));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('computeProjectScopeFromPaths 与服务端 projectScope 算法严格一致', async () => {
  await withTempDir(async root => {
    const descDir = path.join(root, 'project', 'canvas');
    const profileDir = path.join(root, 'profile');
    await mkdir(descDir, { recursive: true });
    await mkdir(profileDir, { recursive: true });

    const { realpath } = await import('node:fs/promises');
    const descReal = await realpath(descDir);
    const profileReal = await realpath(profileDir);

    const serverProjectSrc = await readFile(new URL('../packages/server/src/project.mjs', import.meta.url), 'utf8');
    assert.match(
      serverProjectSrc,
      /createHash\('sha256'\)\.update\(JSON\.stringify\(\[await realpath\(descDir\), profileDir && await realpath\(profileDir\)\]\)\)\.digest\('hex'\)/,
    );

    assert.equal(
      computeProjectScopeFromPaths(descReal, profileReal),
      await computeLocalProjectScope(descDir, profileDir),
    );
    assert.equal(
      computeProjectScopeFromPaths(descReal, undefined),
      await computeLocalProjectScope(descDir, undefined),
    );
    assert.equal(
      computeProjectScopeFromPaths(descReal, ''),
      await computeLocalProjectScope(descDir, undefined),
    );
    assert.equal(
      await computeLocalProjectScope(descDir, profileDir),
      sha256(Buffer.from(JSON.stringify([descReal, profileReal]))),
    );
    assert.equal(
      await computeLocalProjectScope(descDir, undefined),
      sha256(Buffer.from(JSON.stringify([descReal, undefined]))),
    );
  });
});

test('mergeAnnotations 按 annotation.id 与 reply.id 幂等并集合并且保留本机状态', () => {
  const localDoc = {
    schema: SCHEMA_VERSION,
    items: [
      {
        id: 'a-local-only',
        scene: 'home',
        point: { x: 0.2, y: 0.3 },
        text: '本机未推送的标注',
        status: 'open',
      },
      {
        id: 'a-shared',
        scene: 'home',
        point: { x: 0.5, y: 0.5 },
        text: '原评论',
        status: 'resolved',
        'x-verified': true,
        'x-replies': [
          { id: 'r-1', text: '本机已有回复', author: '开发者', createdAt: '2026-12-19T00:00:00.000Z' },
        ],
      },
    ],
  };

  const remoteDoc = {
    schema: SCHEMA_VERSION,
    items: [
      {
        id: 'a-shared',
        scene: 'home',
        point: { x: 0.5, y: 0.5 },
        text: '云端旧文本不应覆盖',
        status: 'open',
        'x-verified': false,
        'x-replies': [
          { id: 'r-1', text: '云端重复回复', author: '开发者', createdAt: '2026-12-19T00:00:00.000Z' },
          {
            id: 'r-2',
            text: '云端新增追评',
            author: '评审人',
            'x-reviewer-id': 'anon-reviewer-1',
            createdAt: '2026-12-19T01:00:00.000Z',
          },
        ],
      },
      {
        id: 'a-remote-new',
        scene: 'detail',
        point: { x: 0.8, y: 0.4 },
        text: '云端新增标注',
        status: 'open',
        author: '评审人',
        'x-reviewer-id': 'anon-reviewer-2',
        createdAt: '2026-12-19T02:00:00.000Z',
      },
    ],
  };

  const first = mergeAnnotations(localDoc, remoteDoc);
  assert.equal(first.changed, true);
  assert.equal(first.stats.addedItems, 1);
  assert.equal(first.stats.addedReplies, 1);
  assert.equal(first.stats.keptLocalStatusCount, 1);

  const byId = new Map(first.merged.items.map(item => [item.id, item]));
  assert.equal(byId.size, 3);
  assert.ok(byId.has('a-local-only'));
  assert.equal(byId.get('a-shared').status, 'resolved');
  assert.equal(byId.get('a-shared')['x-verified'], true);
  assert.equal(byId.get('a-shared').text, '原评论');
  assert.deepEqual(byId.get('a-shared')['x-replies'].map(r => r.id), ['r-1', 'r-2']);
  assert.equal(byId.get('a-shared')['x-replies'][1]['x-reviewer-id'], 'anon-reviewer-1');
  assert.equal(byId.get('a-remote-new')['x-reviewer-id'], 'anon-reviewer-2');

  // 重复执行必须完全幂等
  const second = mergeAnnotations(first.merged, remoteDoc);
  assert.equal(second.changed, false);
  assert.equal(second.stats.addedItems, 0);
  assert.equal(second.stats.addedReplies, 0);
  assert.deepEqual(second.merged, first.merged);
});

test('pullFeedback 跨机 projectScope 重映射 MP4、原子落盘、重复幂等且记录同步水位', async () => {
  await withTempDir(async root => {
    const localProject = path.join(root, 'local-machine', 'demo-app');
    const localDesc = path.join(localProject, 'canvas');
    const localProfile = path.join(root, 'local-machine', 'profile');
    const localHome = path.join(root, 'local-machine', 'miyoo-home');

    const remoteProject = path.join(root, 'cloud-server', 'srv-demo');
    const remoteDesc = path.join(remoteProject, 'canvas');
    const remoteHome = path.join(root, 'cloud-server', 'miyoo-home');

    await mkdir(localDesc, { recursive: true });
    await mkdir(localProfile, { recursive: true });
    await mkdir(localHome, { recursive: true });
    await mkdir(remoteDesc, { recursive: true });

    const remoteScope = computeProjectScopeFromPaths('/srv/miyoo/projects/demo-app/canvas', undefined);
    const remoteMediaDir = path.join(remoteHome, 'review-media', remoteScope);
    await mkdir(remoteMediaDir, { recursive: true });

    const mp4Bytes1 = makeFakeMp4('video-1');
    const mp4Bytes2 = makeFakeMp4('video-2');
    await writeFile(path.join(remoteMediaDir, `${VIDEO_ID_1}.mp4`), mp4Bytes1);
    await writeFile(path.join(remoteMediaDir, `${VIDEO_ID_2}.mp4`), mp4Bytes2);

    const localAnnotations = {
      schema: SCHEMA_VERSION,
      items: [
        {
          id: 'a-keep',
          scene: 'home',
          point: { x: 0.1, y: 0.2 },
          text: '本机保留',
          status: 'resolved',
          'x-verified': true,
        },
      ],
    };
    const remoteAnnotations = {
      schema: SCHEMA_VERSION,
      items: [
        {
          id: 'a-keep',
          scene: 'home',
          point: { x: 0.1, y: 0.2 },
          text: '本机保留',
          status: 'open',
          'x-replies': [
            {
              id: 'r-video',
              text: '附视频追评',
              author: '外部评审',
              'x-reviewer-id': 'anon-ext',
              createdAt: '2026-12-19T03:00:00.000Z',
              'x-attachments': [{ id: VIDEO_ID_1, kind: 'video', name: 'demo.mp4', mime: 'video/mp4' }],
            },
          ],
        },
        {
          id: 'a-cloud-video',
          scene: 'detail',
          point: { x: 0.4, y: 0.6 },
          text: '云端视频标注',
          status: 'open',
          author: '外部评审',
          'x-reviewer-id': 'anon-ext',
          createdAt: '2026-12-19T03:05:00.000Z',
          'x-attachments': [{ id: VIDEO_ID_2, kind: 'video', name: 'bug.mp4', mime: 'video/mp4' }],
        },
      ],
    };

    await writeFile(path.join(localDesc, 'annotations.json'), JSON.stringify(localAnnotations, null, 2) + '\n');
    await writeFile(path.join(remoteDesc, 'annotations.json'), JSON.stringify(remoteAnnotations, null, 2) + '\n');

    // 先跑 dry-run 不写入任何文件
    const preview = await pullFeedback({
      projectDir: localProject,
      remote: remoteProject,
      profileDir: localProfile,
      homeDir: localHome,
      remoteHome,
      remoteDescDir: '/srv/miyoo/projects/demo-app/canvas',
      dryRun: true,
    });
    assert.equal(preview.dryRun, true);
    assert.equal(preview.stats.addedItems, 1);
    assert.equal(preview.stats.addedReplies, 1);
    assert.deepEqual(preview.media.copied.sort(), [VIDEO_ID_1, VIDEO_ID_2]);
    const expectedLocalScope = await computeLocalProjectScope(localDesc, localProfile);
    assert.notEqual(expectedLocalScope, remoteScope);
    await assert.rejects(() => stat(path.join(localHome, 'review-media', expectedLocalScope, `${VIDEO_ID_1}.mp4`)));

    // 正式拉取
    const res1 = await pullFeedback({
      projectDir: localProject,
      remote: remoteProject,
      profileDir: localProfile,
      homeDir: localHome,
      remoteHome,
      remoteDescDir: '/srv/miyoo/projects/demo-app/canvas',
    });
    assert.equal(res1.localScope, expectedLocalScope);
    assert.equal(res1.remoteScope, remoteScope);
    assert.equal(res1.stats.addedItems, 1);
    assert.equal(res1.stats.addedReplies, 1);
    assert.deepEqual(res1.media.copied.sort(), [VIDEO_ID_1, VIDEO_ID_2]);

    // 校验跨机重映射后路径与内容哈希完全一致（无 404）
    const copied1 = await readFile(path.join(localHome, 'review-media', expectedLocalScope, `${VIDEO_ID_1}.mp4`));
    const copied2 = await readFile(path.join(localHome, 'review-media', expectedLocalScope, `${VIDEO_ID_2}.mp4`));
    assert.equal(sha256(copied1), sha256(mp4Bytes1));
    assert.equal(sha256(copied2), sha256(mp4Bytes2));

    // 校验水位文件写入 MIYOO_HOME 而非仓库 canvas/ 目录
    assert.equal(res1.watermarkPath, syncWatermarkPath(localHome, expectedLocalScope));
    const watermark = JSON.parse(await readFile(res1.watermarkPath, 'utf8'));
    assert.deepEqual(watermark.knownAnnotationIds, ['a-cloud-video', 'a-keep']);
    assert.deepEqual(watermark.knownReplyIdsByAnnotation['a-keep'], ['r-video']);

    // 校验重复拉取完全幂等，媒体不重复覆盖
    const afterFirstRaw = await readFile(path.join(localDesc, 'annotations.json'), 'utf8');
    const res2 = await pullFeedback({
      projectDir: localProject,
      remote: remoteProject,
      profileDir: localProfile,
      homeDir: localHome,
      remoteHome,
      remoteDescDir: '/srv/miyoo/projects/demo-app/canvas',
    });
    assert.equal(res2.changed, false);
    assert.equal(res2.stats.addedItems, 0);
    assert.equal(res2.stats.addedReplies, 0);
    assert.deepEqual(res2.media.copied, []);
    assert.deepEqual(res2.media.skipped.sort(), [VIDEO_ID_1, VIDEO_ID_2]);
    assert.equal(await readFile(path.join(localDesc, 'annotations.json'), 'utf8'), afterFirstRaw);
  });
});

test('pullFeedback 在本机缺失 annotations.json 时原子创建且自动探测远端 scope', async () => {
  await withTempDir(async root => {
    const localProject = path.join(root, 'local');
    const localDesc = path.join(localProject, 'canvas');
    const localHome = path.join(root, 'local-home');
    const remoteProject = path.join(root, 'remote');
    const remoteDesc = path.join(remoteProject, 'canvas');
    const remoteHome = path.join(root, 'remote-home');
    const unknownScope = 'a'.repeat(64);
    await mkdir(localDesc, { recursive: true });
    await mkdir(localHome, { recursive: true });
    await mkdir(remoteDesc, { recursive: true });
    await mkdir(path.join(remoteHome, 'review-media', unknownScope), { recursive: true });

    const bytes = makeFakeMp4('autodiscover');
    await writeFile(path.join(remoteHome, 'review-media', unknownScope, `${VIDEO_ID_1}.mp4`), bytes);
    await writeFile(path.join(remoteDesc, 'annotations.json'), JSON.stringify({
      schema: SCHEMA_VERSION,
      items: [
        {
          id: 'a-new',
          scene: 'home',
          point: { x: 0.3, y: 0.3 },
          text: '自动发现媒体',
          'x-attachments': [{ id: VIDEO_ID_1, kind: 'video', name: 'auto.mp4', mime: 'video/mp4' }],
        },
      ],
    }, null, 2) + '\n');

    const res = await pullFeedback({
      projectDir: localProject,
      remote: remoteProject,
      homeDir: localHome,
      remoteHome,
    });
    assert.equal(res.remoteScope, unknownScope);
    assert.deepEqual(res.media.copied, [VIDEO_ID_1]);
    const localDoc = JSON.parse(await readFile(path.join(localDesc, 'annotations.json'), 'utf8'));
    assert.equal(localDoc.items.length, 1);
    assert.equal(localDoc.items[0].id, 'a-new');
  });
});

test('pullFeedback 遇到同 UUID 但不同内容哈希的媒体时拒绝静默覆盖', async () => {
  await withTempDir(async root => {
    const localProject = path.join(root, 'local');
    const localDesc = path.join(localProject, 'canvas');
    const localHome = path.join(root, 'local-home');
    const remoteProject = path.join(root, 'remote');
    const remoteDesc = path.join(remoteProject, 'canvas');
    const remoteHome = path.join(root, 'remote-home');
    await mkdir(localDesc, { recursive: true });
    await mkdir(localHome, { recursive: true });
    await mkdir(remoteDesc, { recursive: true });

    const localScope = await computeLocalProjectScope(localDesc, undefined);
    const remoteScope = 'b'.repeat(64);
    await mkdir(path.join(localHome, 'review-media', localScope), { recursive: true });
    await mkdir(path.join(remoteHome, 'review-media', remoteScope), { recursive: true });
    await writeFile(path.join(localHome, 'review-media', localScope, `${VIDEO_ID_1}.mp4`), makeFakeMp4('local'));
    await writeFile(path.join(remoteHome, 'review-media', remoteScope, `${VIDEO_ID_1}.mp4`), makeFakeMp4('remote-different'));
    await writeFile(path.join(remoteDesc, 'annotations.json'), JSON.stringify({
      schema: SCHEMA_VERSION,
      items: [{
        id: 'a-conflict',
        scene: 'home',
        point: { x: 0.5, y: 0.5 },
        text: '冲突视频',
        'x-attachments': [{ id: VIDEO_ID_1, kind: 'video', name: 'x.mp4', mime: 'video/mp4' }],
      }],
    }, null, 2) + '\n');

    await assert.rejects(
      () => pullFeedback({
        projectDir: localProject,
        remote: remoteProject,
        homeDir: localHome,
        remoteHome,
        remoteScope,
      }),
      /不同内容/,
    );
  });
});
