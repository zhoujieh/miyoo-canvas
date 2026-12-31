// @ts-check
/**
 * Figma 导入单元展开、并发工具与 `canvas.json` / `layout.json` 原子合并写入。
 */

import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getNodeBox, toMiyooNodeAttr } from './figma-compiler-layout.mjs';
import { figmaColorToCss } from './figma-compiler-paint-text.mjs';
import { buildSafeCanvasId } from './figma-html-compiler.mjs';

/**
 * 提取 Figma SECTION 节点的可见填充色、描边色与显式圆角，映射为画布 Section 样式。
 * @param {any} node
 * @returns {{ fill?: string, stroke?: string, radius?: number }}
 */
function extractSectionStyle(node) {
  /** @type {{ fill?: string, stroke?: string, radius?: number }} */
  const style = {};
  const fills = Array.isArray(node?.fills) ? node.fills.filter((/** @type {any} */ f) => f && f.visible !== false && f.type === 'SOLID' && f.color) : [];
  if (fills.length > 0) {
    const topFill = fills[fills.length - 1];
    const css = figmaColorToCss(topFill.color, topFill.opacity ?? 1);
    if (css) style.fill = css;
  }
  const strokes = Array.isArray(node?.strokes) ? node.strokes.filter((/** @type {any} */ s) => s && s.visible !== false && s.type === 'SOLID' && s.color) : [];
  if (strokes.length > 0) {
    const topStroke = strokes[strokes.length - 1];
    const css = figmaColorToCss(topStroke.color, topStroke.opacity ?? 1);
    if (css) style.stroke = css;
  }
  if (typeof node?.cornerRadius === 'number' && Number.isFinite(node.cornerRadius)) {
    style.radius = Math.max(0, Math.min(64, Math.round(node.cornerRadius)));
  }
  return style;
}

const TOP_FRAME_TYPES = new Set(['FRAME', 'COMPONENT', 'COMPONENT_SET', 'INSTANCE']);

/**
 * 原子写入文件（同目录临时文件 + rename）。
 * @param {string} targetPath
 * @param {string | Buffer} content
 */
export async function atomicWriteFile(targetPath, content) {
  await mkdir(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmpPath, content);
  await rename(tmpPath, targetPath);
}

/**
 * 有限并发异步执行器。
 * @template T
 * @param {T[]} items
 * @param {number} concurrency
 * @param {(item: T, index: number) => Promise<void>} worker
 */
export async function runWithConcurrency(items, concurrency, worker) {
  let cursor = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  const runners = Array.from({ length: limit }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

/**
 * 推断下载图片的扩展名。
 * @param {string} contentType
 * @returns {'svg' | 'png' | 'jpg' | 'webp'}
 */
export function extFromContentType(contentType) {
  const lower = String(contentType || '').toLowerCase();
  if (lower.includes('svg')) return 'svg';
  if (lower.includes('jpeg') || lower.includes('jpg')) return 'jpg';
  if (lower.includes('webp')) return 'webp';
  return 'png';
}

/**
 * 收集单个 Page（CANVAS）下的 Section 与零散顶层 Frame。
 * @param {any} node
 * @param {Set<string>} seenFrameIds
 */
function collectPageChildren(node, seenFrameIds) {
  const sections = [];
  const looseFrames = [];
  const children = Array.isArray(node.children) ? node.children : [];

  for (const child of children) {
    if (!child || child.visible === false) continue;
    if (child.type === 'SECTION') {
      const secFrames = [];
      const subChildren = Array.isArray(child.children) ? child.children : [];
      for (const sub of subChildren) {
        if (sub && sub.visible !== false && TOP_FRAME_TYPES.has(sub.type) && !seenFrameIds.has(sub.id)) {
          seenFrameIds.add(sub.id);
          secFrames.push(sub);
        }
      }
      if (secFrames.length > 0) {
        sections.push({
          figmaId: String(child.id),
          name: String(child.name || 'Section'),
          box: getNodeBox(child, false),
          style: extractSectionStyle(child),
          frames: secFrames,
        });
      }
    } else if (TOP_FRAME_TYPES.has(child.type) && !seenFrameIds.has(child.id)) {
      seenFrameIds.add(child.id);
      looseFrames.push(child);
    }
  }
  return { sections, looseFrames };
}

/**
 * 从拉取到的节点树展开可导入的 Page / Section / Frame 列表。
 * @param {Record<string, any>} nodesMap
 * @param {string[]} requestedIds
 * @param {'pages' | 'nodes'} scope
 */
export function extractImportUnits(nodesMap, requestedIds, scope) {
  /** @type {Array<{ pageFigmaId: string, pageName: string, sections: Array<{ figmaId: string, name: string, box: { x: number, y: number, width: number, height: number }, style?: { fill?: string, stroke?: string, radius?: number }, frames: any[] }>, looseFrames: any[] }>} */
  const groups = [];
  const seenFrameIds = new Set();
  /** @type {any[]} */
  const standaloneFrames = [];
  /** @type {Array<{ figmaId: string, name: string, box: { x: number, y: number, width: number, height: number }, style?: { fill?: string, stroke?: string, radius?: number }, frames: any[] }>} */
  const standaloneSections = [];

  for (const reqId of requestedIds) {
    const doc = nodesMap[reqId]?.document;
    if (!doc || doc.visible === false) continue;
    if (doc.type === 'CANVAS') {
      const { sections, looseFrames } = collectPageChildren(doc, seenFrameIds);
      if (sections.length > 0 || looseFrames.length > 0) {
        groups.push({
          pageFigmaId: String(doc.id),
          pageName: String(doc.name || 'Figma Page'),
          sections,
          looseFrames,
        });
      }
    } else if (doc.type === 'SECTION') {
      const secFrames = (Array.isArray(doc.children) ? doc.children : [])
        .filter((/** @type {any} */ c) => c && c.visible !== false && TOP_FRAME_TYPES.has(c.type) && !seenFrameIds.has(c.id));
      for (const f of secFrames) seenFrameIds.add(f.id);
      if (secFrames.length > 0) {
        standaloneSections.push({
          figmaId: String(doc.id),
          name: String(doc.name || 'Section'),
          box: getNodeBox(doc, false),
          style: extractSectionStyle(doc),
          frames: secFrames,
        });
      }
    } else if (TOP_FRAME_TYPES.has(doc.type) && !seenFrameIds.has(doc.id)) {
      seenFrameIds.add(doc.id);
      standaloneFrames.push(doc);
    }
  }

  if (standaloneSections.length > 0 || standaloneFrames.length > 0) {
    groups.push({
      pageFigmaId: scope === 'nodes' ? '__target__' : '__imported__',
      pageName: 'Figma 导入',
      sections: standaloneSections,
      looseFrames: standaloneFrames,
    });
  }
  return groups;
}

/**
 * 读取 JSON 文件；不存在返回缺省对象。
 * @param {string} filePath
 * @param {Record<string, any>} fallback
 */
async function readJsonOrDefault(filePath, fallback) {
  if (!existsSync(filePath)) return structuredClone(fallback);
  return JSON.parse(await readFile(filePath, 'utf8'));
}

/**
 * 默认原子合并写入 `canvas.json` 与 `layout.json`。
 * @param {string} descDir
 * @param {{ groupsToAdd: any[], scenesToAdd: any[], linksToAdd: any[], layoutNodes: Record<string, any> }} patchData
 */
export async function defaultCommitProjectDocs(descDir, patchData) {
  const canvasPath = path.join(descDir, 'canvas.json');
  const layoutPath = path.join(descDir, 'layout.json');

  const canvasDoc = await readJsonOrDefault(canvasPath, {
    schema: 'miyoo/0',
    groups: [],
    scenes: [],
    links: [],
  });
  const layoutDoc = await readJsonOrDefault(layoutPath, {
    schema: 'miyoo/0',
    nodes: {},
  });

  if (!Array.isArray(canvasDoc.groups)) canvasDoc.groups = [];
  if (!Array.isArray(canvasDoc.scenes)) canvasDoc.scenes = [];
  if (!Array.isArray(canvasDoc.links)) canvasDoc.links = [];
  if (!layoutDoc.nodes || typeof layoutDoc.nodes !== 'object') layoutDoc.nodes = {};

  canvasDoc.groups.push(...patchData.groupsToAdd);
  canvasDoc.scenes.push(...patchData.scenesToAdd);
  canvasDoc.links.push(...patchData.linksToAdd);
  Object.assign(layoutDoc.nodes, patchData.layoutNodes);

  await atomicWriteFile(canvasPath, JSON.stringify(canvasDoc, null, 2) + '\n');
  await atomicWriteFile(layoutPath, JSON.stringify(layoutDoc, null, 2) + '\n');
}

/**
 * 读取现有 `canvas.json` 已占用的全部 ID 集合，避免二次导入发生 ID 碰撞。
 * @param {string} descDir
 * @returns {Promise<Set<string>>}
 */
export async function readExistingCanvasIds(descDir) {
  const taken = new Set();
  const canvasPath = path.join(descDir, 'canvas.json');
  if (!existsSync(canvasPath)) return taken;
  try {
    const doc = JSON.parse(await readFile(canvasPath, 'utf8'));
    for (const key of ['groups', 'pages', 'scenes', 'links', 'elements']) {
      for (const item of doc?.[key] ?? []) {
        if (item?.id) taken.add(String(item.id));
      }
    }
  } catch { /* 无效 JSON 由后续写盘校验兜底 */ }
  return taken;
}

/**
 * 构建要写入 `canvas.json` + `layout.json` 的场景分组、画板与 Prototype 连线结构。
 * @param {{ units: ReturnType<typeof extractImportUnits>, compiledByFigmaId: Map<string, any>, fileKey: string, fileName: string, targetSceneId: string | null, importPrototypeLinks: boolean, pastePoint: { x: number, y: number } | null, existingIds?: Set<string> }} params
 */
export function buildCanvasAndLayoutPatch(params) {
  const { units, compiledByFigmaId, fileKey, fileName, targetSceneId, importPrototypeLinks, pastePoint, existingIds } = params;
  const importedAt = new Date().toISOString();
  const usedIds = new Set(existingIds ?? []);
  /** @type {any[]} */
  const groupsToAdd = [];
  /** @type {any[]} */
  const scenesToAdd = [];
  /** @type {any[]} */
  const linksToAdd = [];
  /** @type {Record<string, any>} */
  const layoutNodes = {};
  /** @type {string[]} */
  const createdSceneIds = [];
  /** @type {string[]} */
  const createdBoardIds = [];
  /** @type {Map<string, string>} */
  const figmaFrameToBoardId = new Map();
  /** @type {Array<{ fromBoardId: string, sourceFigmaId: string, targetFigmaId: string, label: string }>} */
  const pendingLinks = [];

  for (const unit of units) {
    let pageGroupId = targetSceneId;
    if (!pageGroupId || unit.pageFigmaId !== '__target__') {
      pageGroupId = buildSafeCanvasId('scene-fig', `${unit.pageName}-${unit.pageFigmaId}`, usedIds);
      groupsToAdd.push({ id: pageGroupId, title: unit.pageName, nav: true });
      createdSceneIds.push(pageGroupId);
    }

    const allBoxes = [
      ...unit.sections.map(s => s.box),
      ...unit.looseFrames.map(f => getNodeBox(f, false)),
    ];
    const minX = allBoxes.length > 0 ? Math.min(...allBoxes.map(b => b.x)) : 0;
    const minY = allBoxes.length > 0 ? Math.min(...allBoxes.map(b => b.y)) : 0;
    const baseOffsetX = (pastePoint?.x ?? 80) - minX;
    const baseOffsetY = (pastePoint?.y ?? 80) - minY;

    /**
     * @param {any} frame
     * @param {string} parentId
     * @param {{ x: number, y: number } | null} [sectionBox]
     */
    const registerFrame = (frame, parentId, sectionBox = null) => {
      const compiled = compiledByFigmaId.get(String(frame.id));
      if (!compiled) return;
      const boardId = buildSafeCanvasId('board-fig', `${frame.name || 'frame'}-${frame.id}`, usedIds);
      figmaFrameToBoardId.set(String(frame.id), boardId);
      createdBoardIds.push(boardId);
      scenesToAdd.push({
        id: boardId,
        title: String(frame.name || 'Untitled Frame'),
        parent: parentId,
        device: { w: compiled.width, h: compiled.height },
        source: {
          kind: 'frame',
          frameId: compiled.frameId,
          path: `frames/${compiled.frameId}.html`,
          origin: 'figma',
          figma: { fileKey, nodeId: String(frame.id), fileName, importedAt },
        },
      });
      const box = getNodeBox(frame, false);
      // Section 内直接子画板在 layout.json 中保存相对 Section 原点的局部坐标；Page 顶层散板保存世界坐标。
      layoutNodes[boardId] = sectionBox
        ? { x: Math.round(box.x - sectionBox.x), y: Math.round(box.y - sectionBox.y) }
        : { x: Math.round(box.x + baseOffsetX), y: Math.round(box.y + baseOffsetY) };
      if (importPrototypeLinks) {
        for (const link of compiled.prototypeLinks) {
          pendingLinks.push({
            fromBoardId: boardId,
            sourceFigmaId: link.sourceFigmaId,
            targetFigmaId: link.targetFigmaId,
            label: link.label,
          });
        }
      }
    };

    for (const sec of unit.sections) {
      const secId = buildSafeCanvasId('sec-fig', `${sec.name}-${sec.figmaId}`, usedIds);
      const secStyle = /** @type {any} */ (sec).style ?? {};
      groupsToAdd.push({
        id: secId,
        title: sec.name,
        kind: 'section',
        nav: false,
        parent: pageGroupId,
        ...(secStyle.fill ? { fill: secStyle.fill } : {}),
        ...(secStyle.stroke ? { stroke: secStyle.stroke } : {}),
        ...(Number.isFinite(secStyle.radius) ? { radius: secStyle.radius } : {}),
      });
      layoutNodes[secId] = {
        x: Math.round(sec.box.x + baseOffsetX),
        y: Math.round(sec.box.y + baseOffsetY),
        w: Math.max(100, Math.round(sec.box.width)),
        h: Math.max(100, Math.round(sec.box.height)),
      };
      for (const frame of sec.frames) registerFrame(frame, secId, sec.box);
    }

    for (const frame of unit.looseFrames) registerFrame(frame, pageGroupId);
  }

  for (const pl of pendingLinks) {
    const toBoardId = figmaFrameToBoardId.get(pl.targetFigmaId);
    if (!toBoardId || toBoardId === pl.fromBoardId) continue;
    const linkId = buildSafeCanvasId('link-fig', `${pl.fromBoardId}-${pl.sourceFigmaId}-${toBoardId}`, usedIds);
    linksToAdd.push({
      id: linkId,
      from: pl.fromBoardId,
      to: toBoardId,
      ...(pl.label ? { label: pl.label } : {}),
      anchor: { selector: `[data-miyoo-node="${toMiyooNodeAttr(pl.sourceFigmaId, false)}"]` },
    });
  }

  return { groupsToAdd, scenesToAdd, linksToAdd, layoutNodes, createdSceneIds, createdBoardIds };
}
