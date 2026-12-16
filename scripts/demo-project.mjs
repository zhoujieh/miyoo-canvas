import { projectIdFor } from '../packages/server/src/project-location.mjs';
import { cp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const shopDir = fileURLToPath(new URL('../examples/demo-shop/', import.meta.url));
export const FIXTURE_MARKER = 'demo-fixtures.json';
export const DEFAULT_FIXTURE_PORTS = { web: 4173, raw: 4174 };
const loopback = '127.0.0.1';

/**
 * 在 demoRoot 下生成演示项目（project/canvas）与本机配置（profile/）。
 * profile.id 必须由项目真实路径生成，保证修改单接口与项目一致。
 */
export async function prepareDemoProject({
  demoRoot,
  projectDir,
  profileDir,
  webOrigin = `http://${loopback}:${DEFAULT_FIXTURE_PORTS.web}`,
  rawOrigin = `http://${loopback}:${DEFAULT_FIXTURE_PORTS.raw}`,
  sourceDir = shopDir,
}) {
  const canvasSource = path.join(sourceDir, 'canvas');
  const canvas = JSON.parse(await readFile(path.join(canvasSource, 'canvas.json'), 'utf8'));

  await rm(demoRoot, { recursive: true, force: true });
  await mkdir(profileDir, { recursive: true });
  await cp(canvasSource, path.join(projectDir, 'canvas'), { recursive: true });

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

  return { boardCount: canvas.scenes.length, linkCount: canvas.links.length, groups: canvas.groups, profile };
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
