// @ts-check
/**
 * Figma 导入单元展开、并发工具与 `canvas.json` / `layout.json` 原子合并写入。
 */

import { randomBytes } from 'node:crypto';
import { lstat, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  partitionScopedDiagnostics,
  read,
  SCHEMA_VERSION,
  validate,
  validateDocument,
  validateDocumentEnvelope,
  write,
} from '@miyoo/schema';
import { ignoreExpectedError } from '@miyoo/schema/errors';
import { resolveBoardGroupId } from '@miyoo/schema/runtime-primitives';
import { recordLayoutWriteJournal } from '../../storage/layout-guard.mjs';
import { acquireProjectDocsLock } from '../../storage/mutation-coordinator.mjs';
import { appendOpLog } from '../../storage/sqlite-ledger.mjs';
import { getNodeBox, toMiyooNodeAttr } from './figma-compiler-layout.mjs';
import { figmaColorToCss } from './figma-compiler-paint-text.mjs';
import { buildSafeCanvasId } from './figma-html-compiler.mjs';

const MAX_COMMIT_CONFLICT_RETRIES = 8;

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
 * @typedef {{ groupsToAdd: Array<Record<string, unknown>>, scenesToAdd: Array<Record<string, unknown>>, linksToAdd: Array<Record<string, unknown>>, layoutNodes: Record<string, Record<string, unknown>>, createdSceneIds?: string[], createdBoardIds?: string[] }} FigmaCommitPatch
 * @typedef {{ data: Record<string, unknown>, etag: string | null, stat?: unknown }} SchemaDocResult
 * @typedef {{ checkNow?: (docs: string[], opts?: { source?: string }) => Promise<unknown> | unknown }} CommitStateEngine
 * @typedef {{ projectDir?: string | null, profileDir?: string | null, actorKind?: 'human' | 'agent', actorId?: string | null, opType?: string, signal?: AbortSignal | null, withInternalWrite?: ((docs: string[], fn: () => Promise<unknown>) => Promise<unknown>) | null, stateEngine?: CommitStateEngine | null, onRollbackConflict?: (() => Promise<unknown> | unknown) | null, onCommitted?: ((result: { writtenCanvas: SchemaDocResult, writtenLayout: SchemaDocResult, canvasStat: unknown, layoutStat: unknown, patchData: FigmaCommitPatch }) => number | null | undefined | void | Promise<number | null | undefined | void>) | null, maxConflictRetries?: number, onBeforeWrite?: (() => Promise<void> | void) | null, onBeforeLayoutWrite?: (() => Promise<void> | void) | null }} CommitProjectDocsOptions
 */

/**
 * 读取现有 `canvas.json` 对象中已占用的全部 ID 集合。
 * @param {Record<string, unknown> | null | undefined} doc
 * @returns {Set<string>}
 */
export function collectCanvasIdsFromDoc(doc) {
  const taken = new Set();
  if (!doc || typeof doc !== 'object') return taken;
  for (const key of ['groups', 'pages', 'scenes', 'links', 'elements']) {
    const items = Array.isArray(doc[key]) ? doc[key] : [];
    for (const item of items) {
      if (item && typeof item === 'object' && 'id' in item && item.id) taken.add(String(item.id));
    }
  }
  return taken;
}

/** @param {string} filePath */
async function readStatOptional(filePath) {
  return ignoreExpectedError(() => lstat(filePath), ['ENOENT', 'ENOTDIR'], null);
}

/** @param {string} canvasPath @returns {Promise<SchemaDocResult>} */
async function readCanvasDocOptional(canvasPath) {
  try { return /** @type {SchemaDocResult} */ (await read(canvasPath)); }
  catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT') return { data: { schema: SCHEMA_VERSION, groups: [], scenes: [], links: [] }, etag: null };
    throw err;
  }
}

/** @param {string} layoutPath @returns {Promise<SchemaDocResult>} */
async function readLayoutDocOptional(layoutPath) {
  try { return /** @type {SchemaDocResult} */ (await read(layoutPath)); }
  catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT') return { data: { schema: SCHEMA_VERSION, nodes: {} }, etag: null };
    throw err;
  }
}

/** @param {Array<{ level?: string, path?: string, message?: string }>} issues */
function assertNoSchemaErrors(issues) {
  const errors = (issues ?? []).filter(item => item?.level === 'error');
  if (!errors.length) return;
  throw Object.assign(new Error(`Figma 导入文档 Schema 校验失败：${errors.map(i => `${i.path} ${i.message}`).join('\n')}`), { status: 400, code: 'VALIDATION_ERROR', issues: errors });
}

/**
 * 合并 Figma 补丁到 `canvas` 与 `layout` 草稿，并校验新增实体的 Schema 合法性。
 * @param {{ priorCanvas: Record<string, unknown>, priorLayout: Record<string, unknown>, patchData: FigmaCommitPatch, descDir: string }} params
 */
async function mergeAndValidateDrafts({ priorCanvas, priorLayout, patchData, descDir }) {
  const draftCanvas = structuredClone(priorCanvas);
  const draftLayout = structuredClone(priorLayout);
  if (!draftCanvas.schema) draftCanvas.schema = SCHEMA_VERSION;
  if (!Array.isArray(draftCanvas.groups)) draftCanvas.groups = [];
  if (!Array.isArray(draftCanvas.scenes)) draftCanvas.scenes = [];
  if (!Array.isArray(draftCanvas.links)) draftCanvas.links = [];
  if (!draftLayout.schema) draftLayout.schema = SCHEMA_VERSION;
  if (!draftLayout.nodes || typeof draftLayout.nodes !== 'object') draftLayout.nodes = {};

  /** @type {unknown[]} */ (draftCanvas.groups).push(...(patchData.groupsToAdd ?? []));
  /** @type {unknown[]} */ (draftCanvas.scenes).push(...(patchData.scenesToAdd ?? []));
  /** @type {unknown[]} */ (draftCanvas.links).push(...(patchData.linksToAdd ?? []));
  Object.assign(/** @type {Record<string, unknown>} */ (draftLayout.nodes), patchData.layoutNodes ?? {});

  assertNoSchemaErrors(validateDocument('canvas', draftCanvas));
  assertNoSchemaErrors(validateDocument('layout', draftLayout));

  const targetIds = new Set([
    ...(patchData.groupsToAdd ?? []).map(g => (typeof g?.id === 'string' ? g.id : '')).filter(Boolean),
    ...(patchData.scenesToAdd ?? []).map(s => (typeof s?.id === 'string' ? s.id : '')).filter(Boolean),
    ...(patchData.linksToAdd ?? []).map(l => (typeof l?.id === 'string' ? l.id : '')).filter(Boolean),
    ...Object.keys(patchData.layoutNodes ?? {}),
  ]);
  const { blockingErrors } = partitionScopedDiagnostics(await validate({ canvas: draftCanvas, layout: draftLayout }, { descDir }), { targetIds });
  assertNoSchemaErrors(blockingErrors);
  return { draftCanvas, draftLayout };
}

/** @param {AbortSignal | null | undefined} signal */
function assertNotAborted(signal) {
  if (!signal?.aborted) return;
  const reason = signal.reason instanceof Error ? signal.reason.message : String(signal.reason || 'Figma 导入任务已取消');
  throw Object.assign(new Error(reason), { status: 499, code: 'FIGMA_IMPORT_ABORTED', name: 'AbortError' });
}

/**
 * 写 `layout.json` 并在遇到 `ETAG_CONFLICT` 时基于最新 `layout.json` 重试合并。
 * @param {{ layoutPath: string, initialDraft: Record<string, unknown>, initialEtag: string | null, patchData: FigmaCommitPatch, maxRetries: number, signal?: AbortSignal | null }} params
 */
async function writeLayoutWithCasRetry({ layoutPath, initialDraft, initialEtag, patchData, maxRetries, signal }) {
  let targetLayout = initialDraft;
  let expectedEtag = initialEtag;
  for (let attempt = 0; ; attempt += 1) {
    assertNotAborted(signal);
    try {
      const written = /** @type {SchemaDocResult} */ (await write(layoutPath, targetLayout, { expectedEtag }));
      return { writtenLayout: written, layoutStat: written.stat ?? await readStatOptional(layoutPath) };
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err)?.code !== 'ETAG_CONFLICT' || attempt >= maxRetries) throw err;
      await delay(5 + Math.floor(Math.random() * 12));
      assertNotAborted(signal);
      const latest = await readLayoutDocOptional(layoutPath);
      assertNoSchemaErrors(validateDocumentEnvelope('layout', latest.data));
      const merged = structuredClone(latest.data);
      if (!merged.schema) merged.schema = SCHEMA_VERSION;
      if (!merged.nodes || typeof merged.nodes !== 'object') merged.nodes = {};
      Object.assign(/** @type {Record<string, unknown>} */ (merged.nodes), patchData.layoutNodes ?? {});
      assertNoSchemaErrors(validateDocument('layout', merged));
      targetLayout = merged;
      expectedEtag = latest.etag;
    }
  }
}

/**
 * 在写入成功后记录布局写盘日志与 SQLite `op_log`。
 * @param {{ projectDir: string, profileDir: string | null | undefined, actorKind: string, actorId: string, opType: string, rev: number | null, writtenCanvas: SchemaDocResult, writtenLayout: SchemaDocResult, patchData: FigmaCommitPatch }} params
 */
async function recordCommitLedger({ projectDir, profileDir, actorKind, actorId, opType, rev, writtenCanvas, writtenLayout, patchData }) {
  if (!profileDir) return;
  if (writtenLayout.etag) await ignoreExpectedError(recordLayoutWriteJournal(profileDir, writtenLayout.etag, actorKind === 'agent' ? 'mcp' : 'figma'), ['ENOENT', 'ENOTDIR'], null);
  const boardIds = patchData.createdBoardIds ?? (patchData.scenesToAdd ?? []).map(s => String(s?.id ?? '')).filter(Boolean);
  const sectionIds = patchData.createdSceneIds ?? (patchData.groupsToAdd ?? []).map(g => String(g?.id ?? '')).filter(Boolean);
  const linkIds = (patchData.linksToAdd ?? []).map(l => String(l?.id ?? '')).filter(Boolean);
  try {
    appendOpLog({
      projectDir, profileDir, actorKind: actorKind === 'agent' ? 'agent' : 'human', actorId, rev, doc: 'canvas', opType,
      sceneId: boardIds[0] ? resolveBoardGroupId(writtenCanvas.data, boardIds[0]) : (sectionIds[0] ?? null),
      footprint: { boardIds, linkIds, sectionIds },
      command: { action: opType, createdSceneIds: sectionIds, createdBoardIds: boardIds, canvasEtag: writtenCanvas.etag, layoutEtag: writtenLayout.etag },
    });
  } catch { /* op_log 异常不阻断主写路径 */ }
}

/**
 * layout 落盘失败或被中止时回滚 `canvas.json`（首次建盘则删除半成品；回滚冲突时通知 stateEngine.checkNow 对账）。
 * @param {{ canvasPath: string, priorCanvas: Record<string, unknown>, canvasEtag: string | null, writtenCanvasEtag: string | null, stateEngine?: CommitStateEngine | null, onRollbackConflict?: (() => Promise<unknown> | unknown) | null }} params
 */
async function rollbackCanvasOnLayoutError({ canvasPath, priorCanvas, canvasEtag, writtenCanvasEtag, stateEngine, onRollbackConflict }) {
  let rollbackConflict = false;
  if (canvasEtag !== null && writtenCanvasEtag) {
    try { await write(canvasPath, priorCanvas, { expectedEtag: writtenCanvasEtag }); }
    catch { rollbackConflict = true; }
  } else if (canvasEtag === null) {
    try {
      const current = await readCanvasDocOptional(canvasPath);
      if (current.etag !== null && (!writtenCanvasEtag || current.etag === writtenCanvasEtag)) await unlink(canvasPath);
      else if (current.etag !== null) rollbackConflict = true;
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err)?.code !== 'ENOENT') rollbackConflict = true;
    }
  }
  if (rollbackConflict) {
    await onRollbackConflict?.();
    await stateEngine?.checkNow?.(['canvas', 'layout'], { source: 'mutation' });
  }
}

/**
 * 统一受控原子合并写入 `canvas.json` 与 `layout.json`（项目字典序锁 + ETag CAS + Schema 校验 + op_log）。
 * @param {string} descDir
 * @param {((existingIds: Set<string>, docs: { priorCanvas: Record<string, unknown>, priorLayout: Record<string, unknown> }) => FigmaCommitPatch) | FigmaCommitPatch} patchOrBuilder
 * @param {CommitProjectDocsOptions} [options]
 */
export async function defaultCommitProjectDocs(descDir, patchOrBuilder, options = {}) {
  const canvasPath = path.join(descDir, 'canvas.json');
  const layoutPath = path.join(descDir, 'layout.json');
  const resolvedDesc = path.resolve(descDir);
  const projectDir = options.projectDir
    ? path.resolve(options.projectDir)
    : (path.basename(resolvedDesc) === 'canvas' ? path.dirname(resolvedDesc) : resolvedDesc);
  const maxRetries = options.maxConflictRetries ?? MAX_COMMIT_CONFLICT_RETRIES;
  const signal = options.signal ?? null;

  const runCommit = async () => {
    /** @type {Record<string, unknown>} */ let priorCanvas = {};
    /** @type {string | null} */ let canvasEtag = null;
    /** @type {Record<string, unknown>} */ let priorLayout = {};
    /** @type {string | null} */ let layoutEtag = null;
    /** @type {FigmaCommitPatch} */ let patchData = { groupsToAdd: [], scenesToAdd: [], linksToAdd: [], layoutNodes: {} };
    /** @type {Record<string, unknown>} */ let draftLayout = {};
    /** @type {SchemaDocResult} */ let writtenCanvas = { data: {}, etag: null };
    /** @type {unknown} */ let canvasStat = null;

    for (let attempt = 0; ; attempt += 1) {
      assertNotAborted(signal);
      ({ data: priorCanvas, etag: canvasEtag } = await readCanvasDocOptional(canvasPath));
      ({ data: priorLayout, etag: layoutEtag } = await readLayoutDocOptional(layoutPath));
      assertNoSchemaErrors(validateDocumentEnvelope('canvas', priorCanvas));
      assertNoSchemaErrors(validateDocumentEnvelope('layout', priorLayout));

      const existingIds = collectCanvasIdsFromDoc(priorCanvas);
      patchData = typeof patchOrBuilder === 'function'
        ? patchOrBuilder(existingIds, { priorCanvas, priorLayout })
        : patchOrBuilder;
      const merged = await mergeAndValidateDrafts({ priorCanvas, priorLayout, patchData, descDir });
      draftLayout = merged.draftLayout;

      if (typeof options.onBeforeWrite === 'function') await options.onBeforeWrite();
      assertNotAborted(signal);

      try {
        writtenCanvas = /** @type {SchemaDocResult} */ (await write(canvasPath, merged.draftCanvas, { expectedEtag: canvasEtag, ensureProjectUuid: true }));
        canvasStat = writtenCanvas.stat ?? await readStatOptional(canvasPath);
        break;
      } catch (err) {
        if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ETAG_CONFLICT' && attempt < maxRetries) {
          await delay(5 + Math.floor(Math.random() * 12));
          continue;
        }
        throw err;
      }
    }

    /** @type {SchemaDocResult} */ let writtenLayout = { data: {}, etag: null };
    /** @type {unknown} */ let layoutStat = null;
    try {
      if (typeof options.onBeforeLayoutWrite === 'function') await options.onBeforeLayoutWrite();
      ({ writtenLayout, layoutStat } = await writeLayoutWithCasRetry({
        layoutPath,
        initialDraft: draftLayout,
        initialEtag: layoutEtag,
        patchData,
        maxRetries,
        signal,
      }));
    } catch (layoutErr) {
      await rollbackCanvasOnLayoutError({
        canvasPath,
        priorCanvas,
        canvasEtag,
        writtenCanvasEtag: writtenCanvas.etag,
        stateEngine: options.stateEngine ?? null,
        onRollbackConflict: options.onRollbackConflict ?? null,
      });
      throw layoutErr;
    }

    let rev = null;
    if (typeof options.onCommitted === 'function') {
      const committedRev = await options.onCommitted({ writtenCanvas, writtenLayout, canvasStat, layoutStat, patchData });
      if (typeof committedRev === 'number' && Number.isInteger(committedRev)) rev = committedRev;
    }

    await recordCommitLedger({
      projectDir,
      profileDir: options.profileDir ?? null,
      actorKind: options.actorKind ?? 'human',
      actorId: options.actorId ?? 'figma-import',
      opType: options.opType ?? 'figma_import',
      rev,
      writtenCanvas,
      writtenLayout,
      patchData,
    });

    return { patchData, writtenCanvas, writtenLayout, canvasStat, layoutStat, rev };
  };

  const withInternal = typeof options.withInternalWrite === 'function'
    ? () => /** @type {(docs: string[], fn: () => Promise<unknown>) => Promise<unknown>} */ (options.withInternalWrite)(['canvas', 'layout'], runCommit)
    : runCommit;

  return /** @type {ReturnType<typeof runCommit>} */ (await acquireProjectDocsLock(projectDir, ['canvas', 'layout'], withInternal));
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
