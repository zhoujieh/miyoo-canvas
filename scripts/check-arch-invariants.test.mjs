// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkArchInvariants,
  checkPublishableStaticParity,
  checkSafeOutboundAndWsOrigin,
  checkSingleWriteEntry,
} from './check-arch-invariants.mjs';
import { PUBLISHABLE_CANVAS_MANIFEST, WHITELIST_DIRS, WHITELIST_FILES } from './publish.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

test('[门禁] 仓库当前代码通过 G1/G2/G3 全部架构不变量检查，且 publish 导出单一清单常量', () => {
  assert.deepEqual(PUBLISHABLE_CANVAS_MANIFEST.dirs, WHITELIST_DIRS);
  assert.deepEqual(PUBLISHABLE_CANVAS_MANIFEST.files, WHITELIST_FILES);
  assert.ok(WHITELIST_DIRS.includes('frames'));
  assert.ok(WHITELIST_FILES.includes('component-library.json'));
  assert.ok(WHITELIST_FILES.includes('requirement-board.json'));
  assert.ok(WHITELIST_FILES.includes('metrics-snapshots.json'));

  const result = checkArchInvariants(REPO_ROOT);
  assert.equal(result.ok, true, result.errors.join('\n'));
});

test('[G1 反向拦截] 在统一写盘模块白名单外直接 writeFile/rename/atomicWriteFile 写 canvas.json 或 layout.json 必须红灯', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'miyoo-inv-g1-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'packages/server/src'), { recursive: true });
  await mkdir(path.join(root, 'packages/mcp/src'), { recursive: true });

  await writeFile(path.join(root, 'packages/server/src/bad-writer.mjs'), `
    import { writeFile, rename, copyFile } from 'node:fs/promises';
    import path from 'node:path';
    export async function bad(descDir) {
      const canvasPath = path.join(descDir, 'canvas.json');
      await writeFile(canvasPath, '{}');
      await rename('/tmp/a', path.join(descDir, 'layout.json'));
      await copyFile('/tmp/src', canvasPath);
      await atomicWriteJson(path.join(descDir, 'layout.json'), {});
    }
  `);
  await writeFile(path.join(root, 'packages/mcp/src/bad-mcp.mjs'), `
    export async function badMcp(descDir, project) {
      await atomicWriteFile(\`\${descDir}/canvas.json\`, '{}');
      const file = await projectFiles(project);
      await writeFile(await file('canvas'), '{}');
      const layoutDocPath = await file('layout');
      await atomicWriteJson(layoutDocPath, {});
    }
  `);

  const errors = checkSingleWriteEntry(root);
  assert.equal(errors.length, 7, errors.join('\n'));
  assert.ok(errors.every(e => e.startsWith('[G1]')));
});

test('[G1 反向拦截] 直接写入 requirement-board/metrics-snapshots/component-library(.local).json 必须红灯', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'miyoo-inv-g1-sec-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'packages/server/src'), { recursive: true });
  await writeFile(path.join(root, 'packages/server/src/bad-secondary.mjs'), `
    import { writeFile, rename } from 'node:fs/promises';
    import path from 'node:path';
    export async function bad(descDir, profileDir) {
      const { boardFile, metricsFile } = resolveBoardFiles(descDir);
      await writeFile(boardFile, '{}');
      await atomicWriteJson(metricsFile, {});
      await writeFile(path.join(descDir, 'component-library.json'), '{}');
      await rename('/tmp/x', localMountFilePath(profileDir));
      await writeFile(path.join(profileDir, 'component-library.local.json'), '{}');
    }
  `);
  const errors = checkSingleWriteEntry(root);
  assert.equal(errors.length, 5, errors.join('\n'));
  assert.ok(errors.every(e => e.startsWith('[G1]')));
});

test('[G2 反向拦截] frame-static-service 新增托管目录忘了加入 publish.mjs 白名单必须红灯', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'miyoo-inv-g2-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'scripts'), { recursive: true });
  await mkdir(path.join(root, 'packages/server/src/domains/surfaces/frames'), { recursive: true });

  await writeFile(path.join(root, 'scripts/publish.mjs'), `
    export const WHITELIST_FILES = Object.freeze(['canvas.json', 'layout.json']);
    export const WHITELIST_DIRS = Object.freeze(['assets', 'frames']);
  `);
  await writeFile(path.join(root, 'packages/server/src/domains/surfaces/frames/frame-static-service.mjs'), `
    export function parseAllowedFrameStaticPath(segments) {
      if (segments[0] === 'frames') return { relativePath: \`frames/\${segments[1]}\` };
      if (segments[0] === 'fonts') return { relativePath: \`fonts/\${segments[1]}\` };
      return null;
    }
  `);

  const errors = checkPublishableStaticParity(root);
  assert.ok(errors.some(e => e.includes('[G2]') && e.includes('"fonts"')), errors.join('\n'));
});

test('[G3 反向拦截] 白名单外裸 fetch 与缺少同源守卫的 proxyUpgrade 必须红灯', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'miyoo-inv-g3-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'packages/server/src/domains/security-public'), { recursive: true });

  await writeFile(path.join(root, 'packages/server/src/rogue-fetch.mjs'), `
    export async function download(url) {
      return await fetch(url);
    }
  `);
  await writeFile(path.join(root, 'packages/server/src/domains/security-public/public-ws-upgrade.mjs'), `
    export async function handleWsUpgradeRequest({ request, socket, head, resolved, routing, proxyUpgrade, network }) {
      if (!network.isPublicReview) {
        return proxyUpgrade(request, socket, head, resolved.service, routing?.policy, null);
      }
      return proxyUpgrade(request, socket, head, resolved.service, routing?.policy, null);
    }
  `);

  const errors = checkSafeOutboundAndWsOrigin(root);
  assert.ok(errors.some(e => e.includes('[G3]') && e.includes('rogue-fetch.mjs')), errors.join('\n'));
  assert.equal(errors.filter(e => e.includes('public-ws-upgrade.mjs')).length, 2, errors.join('\n'));
});

test('[G3 反向拦截] 兄弟 if(!isPublicReview) 块内的守卫不得算作公网分支守卫，删掉 acquirePublicProxyUpgrade 必须红灯', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'miyoo-inv-g3-sibling-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'packages/server/src/domains/security-public'), { recursive: true });

  await writeFile(path.join(root, 'packages/server/src/domains/security-public/public-ws-upgrade.mjs'), `
    export async function handleWsUpgradeRequest({ request, socket, head, resolved, routing, proxyUpgrade, network }) {
      try {
        if (!network.isPublicReview) {
          if (!verifyLocalProxyUpgradeOrigin({ request, socket, expectedOrigin: resolved.service.proxyOrigin })) return;
          return proxyUpgrade(request, socket, head, resolved.service, routing?.policy, null);
        }
        // 故意删掉公网分支的 acquirePublicProxyUpgrade：前面兄弟 if 里的守卫绝不可冒充公网守卫
        proxyUpgrade(request, socket, head, resolved.service, routing?.policy, null);
      } catch {
        socket.destroy();
      }
    }
  `);

  const errors = checkSafeOutboundAndWsOrigin(root);
  assert.equal(errors.length, 1, errors.join('\n'));
  assert.ok(errors[0].includes('[G3]') && errors[0].includes('public-ws-upgrade.mjs'));
});
