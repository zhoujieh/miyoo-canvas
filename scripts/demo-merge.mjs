import { projectIdFor } from '../packages/server/project-location.mjs';
import { access, cp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

async function readOptionalJson(file, fallback) {
  try {
    return await readJson(file);
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

async function pathExists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

function assertUniqueIds(leftItems, rightItems, label) {
  const seen = new Set();
  for (const item of leftItems) {
    if (!item?.id) continue;
    if (seen.has(item.id)) {
      throw new Error(`合并冲突：旧示例 ${label} 存在重复 ID "${item.id}"`);
    }
    seen.add(item.id);
  }
  for (const item of rightItems) {
    if (!item?.id) continue;
    if (seen.has(item.id)) {
      throw new Error(`合并冲突：${label} ID "${item.id}" 在旧示例与验收示例中重复`);
    }
    seen.add(item.id);
  }
}

function assertUniqueKeys(leftObj, rightObj, label) {
  const keys = new Set(Object.keys(leftObj ?? {}));
  for (const key of Object.keys(rightObj ?? {})) {
    if (keys.has(key)) {
      throw new Error(`合并冲突：${label} "${key}" 在旧示例与验收示例中重复`);
    }
  }
}

function denseCanvasBounds(denseCanvas, denseLayout) {
  const nodes = denseLayout?.nodes ?? {};
  const defaultsW = denseCanvas?.defaults?.device?.w ?? 320;
  const defaultsH = denseCanvas?.defaults?.device?.h ?? 400;
  let maxY = 0;

  for (const scene of denseCanvas?.scenes ?? []) {
    const groupPos = nodes[scene.parent] ?? { x: 0, y: 0 };
    const scenePos = nodes[scene.id] ?? { x: 0, y: 0 };
    const w = scenePos.w ?? scene.device?.w ?? defaultsW;
    const h = scenePos.h ?? scene.device?.h ?? defaultsH;
    void w;
    maxY = Math.max(maxY, groupPos.y + scenePos.y + h);
  }
  return { maxY };
}

export async function prepareMergedDemo({
  denseDir,
  acceptanceDir,
  demoRoot,
  projectDir,
  profileDir,
  upstreamOrigin,
  webOrigin,
  rawOrigin,
}) {
  const denseCanvasDir = path.join(denseDir, 'canvas');
  const accCanvasDir = path.join(acceptanceDir, 'canvas');

  const [
    denseCanvas,
    denseLayout,
    denseAnnotations,
    accCanvas,
    accLayout,
    accAnnotations,
    accProfile,
  ] = await Promise.all([
    readJson(path.join(denseCanvasDir, 'canvas.json')),
    readOptionalJson(path.join(denseCanvasDir, 'layout.json'), { schema: 'miyoo/0', nodes: {} }),
    readOptionalJson(path.join(denseCanvasDir, 'annotations.json'), { schema: 'miyoo/0', items: [] }),
    readJson(path.join(accCanvasDir, 'canvas.json')),
    readOptionalJson(path.join(accCanvasDir, 'layout.json'), { schema: 'miyoo/0', nodes: {} }),
    readOptionalJson(path.join(accCanvasDir, 'annotations.json'), { schema: 'miyoo/0', items: [] }),
    readJson(path.join(acceptanceDir, 'local/profile.json')),
  ]);

  // 严格检查 ID 与键冲突，不允许静默覆盖。
  assertUniqueIds(denseCanvas.groups ?? [], accCanvas.groups ?? [], '分组');
  assertUniqueIds(denseCanvas.pages ?? [], accCanvas.pages ?? [], '页面');
  assertUniqueIds(denseCanvas.scenes ?? [], accCanvas.scenes ?? [], '画板');
  assertUniqueIds(denseCanvas.links ?? [], accCanvas.links ?? [], '连线');
  assertUniqueIds(
    [...(denseCanvas.groups ?? []), ...(denseCanvas.pages ?? []), ...(denseCanvas.scenes ?? []), ...(denseCanvas.links ?? [])],
    [...(accCanvas.groups ?? []), ...(accCanvas.pages ?? []), ...(accCanvas.scenes ?? []), ...(accCanvas.links ?? [])],
    '全局节点/连线',
  );
  assertUniqueIds(denseAnnotations.items ?? [], accAnnotations.items ?? [], '标注');
  assertUniqueKeys(denseLayout.nodes, accLayout.nodes, '布局节点');

  const accServiceIds = new Set((accProfile.services ?? []).map(service => service.id));
  if (accServiceIds.has('design')) {
    throw new Error('合并冲突：服务 ID "design" 在旧示例与验收示例本机配置中重复');
  }

  // 旧示例前 3 块画板接入内置检查器测试页 /inspect，并保留原图作为 poster。
  const denseScenes = (denseCanvas.scenes ?? []).map((scene, index) => {
    if (index >= 3) return scene;
    const next = { ...scene };
    if (next.poster === undefined && next.source?.kind === 'image' && next.source.src) {
      next.poster = next.source.src;
    }
    next.source = { kind: 'url', service: 'design', path: '/inspect' };
    return next;
  });

  const mergedCanvas = {
    schema: 'miyoo/0',
    title: 'MiYoo 综合演示画布（购物流程 + 人工验收）',
    defaults: {
      ...(accCanvas.defaults ?? {}),
      ...(denseCanvas.defaults ?? {}),
    },
    groups: [...(denseCanvas.groups ?? []), ...(accCanvas.groups ?? [])],
    ...((denseCanvas.pages?.length || accCanvas.pages?.length)
      ? { pages: [...(denseCanvas.pages ?? []), ...(accCanvas.pages ?? [])] }
      : {}),
    scenes: [...denseScenes, ...(accCanvas.scenes ?? [])],
    links: [...(denseCanvas.links ?? []), ...(accCanvas.links ?? [])],
  };

  // 将验收分组放在旧示例最下方画板之后，并保持画板相对于各自所属分组的坐标不变。
  const { maxY } = denseCanvasBounds(denseCanvas, denseLayout);
  const accGroupIds = new Set((accCanvas.groups ?? []).map(group => group.id));
  const accGroupNodes = Object.entries(accLayout.nodes ?? {}).filter(([id]) => accGroupIds.has(id));
  const accMinGroupX = accGroupNodes.length ? Math.min(...accGroupNodes.map(([, pos]) => pos.x)) : 0;
  const accMinGroupY = accGroupNodes.length ? Math.min(...accGroupNodes.map(([, pos]) => pos.y)) : 0;
  const offsetX = -accMinGroupX;
  const offsetY = (maxY > 0 ? maxY + 120 : 0) - accMinGroupY;

  const mergedNodes = { ...(denseLayout.nodes ?? {}) };
  for (const [id, pos] of Object.entries(accLayout.nodes ?? {})) {
    if (accGroupIds.has(id)) {
      mergedNodes[id] = { ...pos, x: pos.x + offsetX, y: pos.y + offsetY };
    } else {
      mergedNodes[id] = { ...pos };
    }
  }

  const mergedLayout = {
    schema: 'miyoo/0',
    nodes: mergedNodes,
    ...(denseLayout.view ? { view: { ...denseLayout.view } } : {}),
  };

  const mergedAnnotations = {
    schema: 'miyoo/0',
    items: [...(denseAnnotations.items ?? []), ...(accAnnotations.items ?? [])],
  };

  const originMap = {
    'demo-web': webOrigin,
    'demo-raw': rawOrigin,
  };
  await rm(demoRoot, { recursive: true, force: true });
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(profileDir, { recursive: true });

  const mergedProfile = {
    ...accProfile,
    id: projectIdFor(await realpath(projectDir)),
    name: 'MiYoo 综合演示画布',
    services: [
      {
        id: 'design',
        label: '检查器测试页（/inspect）',
        origin: upstreamOrigin,
      },
      ...(accProfile.services ?? []).map(service => (
        originMap[service.id] ? { ...service, origin: originMap[service.id] } : service
      )),
    ],
  };

  const denseAssetsDir = path.join(denseCanvasDir, 'assets');
  if (await pathExists(denseAssetsDir)) {
    await cp(denseAssetsDir, path.join(projectDir, 'canvas/assets'), { recursive: true });
  }
  const accAssetsDir = path.join(accCanvasDir, 'assets');
  if (await pathExists(accAssetsDir)) {
    throw new Error('合并冲突：暂不支持同时合并验收示例中的 canvas/assets 目录');
  }

  await Promise.all([
    writeFile(path.join(projectDir, 'canvas/canvas.json'), JSON.stringify(mergedCanvas, null, 2) + '\n'),
    writeFile(path.join(projectDir, 'canvas/layout.json'), JSON.stringify(mergedLayout, null, 2) + '\n'),
    writeFile(path.join(projectDir, 'canvas/annotations.json'), JSON.stringify(mergedAnnotations, null, 2) + '\n'),
    writeFile(path.join(profileDir, 'profile.json'), JSON.stringify(mergedProfile, null, 2) + '\n'),
  ]);

  return {
    acceptanceGroups: accCanvas.groups ?? [],
    denseGroups: denseCanvas.groups ?? [],
    boardCount: mergedCanvas.scenes.length,
    linkCount: mergedCanvas.links.length,
  };
}
