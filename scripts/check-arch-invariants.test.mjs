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
    import { writeFile, rename } from 'node:fs/promises';
    import path from 'node:path';
    export async function bad(descDir) {
      const canvasPath = path.join(descDir, 'canvas.json');
      await writeFile(canvasPath, '{}');
      await rename('/tmp/a', path.join(descDir, 'layout.json'));
    }
  `);
  await writeFile(path.join(root, 'packages/mcp/src/bad-mcp.mjs'), `
    export async function badMcp(descDir) {
      await atomicWriteFile(\`\${descDir}/canvas.json\`, '{}');
    }
  `);

  const errors = checkSingleWriteEntry(root);
  assert.equal(errors.length, 3, errors.join('\n'));
  assert.ok(errors.every(e => e.startsWith('[G1]')));
});

test('[G2 反向拦截] frame-static-service 新增托管目录忘了加入 publish.mjs 白名单必须红灯', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'miyoo-inv-g2-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'scripts'), { recursive: true });
  await mkdir(path.join(root, 'packages/server/src/frames'), { recursive: true });

  await writeFile(path.join(root, 'scripts/publish.mjs'), `
    export const WHITELIST_FILES = Object.freeze(['canvas.json', 'layout.json']);
    export const WHITELIST_DIRS = Object.freeze(['assets', 'frames']);
  `);
  await writeFile(path.join(root, 'packages/server/src/frames/frame-static-service.mjs'), `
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
  await mkdir(path.join(root, 'packages/server/src'), { recursive: true });

  await writeFile(path.join(root, 'packages/server/src/rogue-fetch.mjs'), `
    export async function download(url) {
      return await fetch(url);
    }
  `);
  await writeFile(path.join(root, 'packages/server/src/public-ws-upgrade.mjs'), `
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
