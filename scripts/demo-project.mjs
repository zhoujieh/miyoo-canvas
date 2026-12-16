import { projectIdFor } from '../packages/server/src/project-location.mjs';
import { access, cp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const shopDir = fileURLToPath(new URL('../examples/demo-shop/', import.meta.url));
export const FIXTURE_MARKER = 'demo-fixtures.json';
export const DEFAULT_FIXTURE_PORTS = { web: 4173, raw: 4174 };
const loopback = '127.0.0.1';

/**
 * 将演示静态页面目录复制到 demoRoot/fixtures，确保演示与写回只操作副本。
 */
export async function prepareDemoFixtures({ demoRoot, sourceDir = shopDir }) {
  const fixturesSource = path.join(sourceDir, 'fixtures');
  const fixturesTarget = path.join(demoRoot, 'fixtures');
  await rm(fixturesTarget, { recursive: true, force: true });
  try {
    await access(fixturesSource);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  await mkdir(demoRoot, { recursive: true });
  await cp(fixturesSource, fixturesTarget, { recursive: true });
  return fixturesTarget;
}

/**
 * 解析或补齐演示副本的静态页面目录，绝不直接对外服务仓库内的 examples/ 源文件。
 */
export async function resolveDemoFixturesDir({ profileDir, projectDir, sourceDir = shopDir }) {
  const baseDir = profileDir
    ? path.dirname(path.resolve(profileDir))
    : (projectDir ? path.dirname(path.resolve(projectDir)) : null);
  if (!baseDir) {
    throw new Error('缺少演示副本目录，无法定位独立的静态页面副本');
  }
  const copyDir = path.join(baseDir, 'fixtures');
  const exists = await access(copyDir).then(() => true, () => false);
  if (exists) return copyDir;
  const prepared = await prepareDemoFixtures({ demoRoot: baseDir, sourceDir });
  if (!prepared) {
    throw new Error(`演示源目录缺少 fixtures：${sourceDir}`);
  }
  return prepared;
}

/**
 * 在 demoRoot 下生成演示项目（project/canvas）、静态页面副本（fixtures/）与本机配置（profile/）。
 * profile.id 必须由项目真实路径生成，保证修改单接口与项目一致。
 */
export async function prepareDemoProject({
  demoRoot,
  projectDir,
  profileDir,
  webOrigin = `http://${loopback}:${DEFAULT_FIXTURE_PORTS.web}`,
  rawOrigin = `http://${loopback}:${DEFAULT_FIXTURE_PORTS.raw}`,
  sourceDir = shopDir,
  cleanDemoRoot = true,
  copyFixtures = true,
}) {
  const canvasSource = path.join(sourceDir, 'canvas');
  const canvas = JSON.parse(await readFile(path.join(canvasSource, 'canvas.json'), 'utf8'));

  if (cleanDemoRoot) {
    await rm(demoRoot, { recursive: true, force: true });
  } else {
    await Promise.all([
      rm(projectDir, { recursive: true, force: true }),
      rm(profileDir, { recursive: true, force: true }),
    ]);
  }
  await mkdir(profileDir, { recursive: true });
  await cp(canvasSource, path.join(projectDir, 'canvas'), { recursive: true });
  const fixturesDir = copyFixtures
    ? await prepareDemoFixtures({ demoRoot, sourceDir })
    : path.join(demoRoot, 'fixtures');

  const profile = {
    schema: 'miyoo/0',
    id: projectIdFor(await realpath(projectDir)),
    name: canvas.title,
    services: [
      {
        id: 'demo-web',
        label: '演示商城（开启安全区改写）',
        origin: webOrigin,
        proxy: true,
        safeAreaRewrite: true,
        themeVia: 'query',
        themeParam: 'theme',
      },
      {
        id: 'demo-raw',
        label: '演示商城（关闭安全区改写）',
        origin: rawOrigin,
        proxy: true,
        safeAreaRewrite: false,
        themeVia: 'query',
        themeParam: 'theme',
      },
    ],
    policy: { liveBudget: { maxFrames: 40, areaRatio: 1 } },
  };
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify(profile, null, 2) + '\n');
  // 预览命令据此识别演示项目并自带夹具服务；内容只含夹具名称，不含路径与令牌。
  await writeFile(path.join(profileDir, FIXTURE_MARKER), JSON.stringify({ schema: 'miyoo-demo/0', fixtures: 'demo-shop' }, null, 2) + '\n');

  return { boardCount: canvas.scenes.length, linkCount: canvas.links.length, groups: canvas.groups, profile, fixturesDir };
}

/**
 * 读取演示 profile 的夹具标记；不是演示项目（无标记）返回 null。
 */
export async function readDemoFixturePlan(profileDir) {
  let marker;
  try {
    marker = JSON.parse(await readFile(path.join(profileDir, FIXTURE_MARKER), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (marker?.fixtures !== 'demo-shop') return null;
  const profile = JSON.parse(await readFile(path.join(profileDir, 'profile.json'), 'utf8'));
  const portOf = id => {
    const service = (profile.services ?? []).find(item => item.id === id);
    if (!service) return undefined;
    const url = new URL(service.origin);
    return ['127.0.0.1', 'localhost'].includes(url.hostname) ? Number(url.port) : undefined;
  };
  return { webPort: portOf('demo-web'), rawPort: portOf('demo-raw') };
}
