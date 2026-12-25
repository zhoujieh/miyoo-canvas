import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { patch, read, validate, validateDocument, write } from '@miyoo/schema';
import { recordLayoutWriteJournal } from '@miyoo/server/layout-guard';
import { pinUnplacedBoardsInLayout, resolveSafeJournalDir } from './board-plan.mjs';
import {
  agentId,
  boardId,
  boolean,
  checkDiagnostics,
  enumeration,
  name,
  readOptionalProfile,
  retryConflict,
  tool,
} from './common.mjs';

export const removeTool = tool(
  'miyoo_remove',
  '删除画板、连线、页面或分组。删除分组必须传 cascade: true 显式确认。',
  {
    id: boardId,
    targetType: enumeration('board', 'link', 'group', 'page'),
    cascade: boolean,
    agentId,
    agentName: name,
  },
  ['id'],
);

export async function removeTarget(file, args, profileOpt, miyooHomeDir, onRemoved = null) {
  const { id, targetType, cascade = false } = args;
  const canvasFile = await file('canvas');
  const layoutFile = await file('layout');
  const { profile } = await readOptionalProfile(file.projectRoot, profileOpt, miyooHomeDir);
  const journalDir = await resolveSafeJournalDir(file.projectRoot, profileOpt, miyooHomeDir);
  const typeMap = { board: 'scenes', link: 'links', group: 'groups', page: 'pages' };
  const expectedCollection = targetType ? typeMap[targetType] : null;
  let removedKind;
  let removedNodeIds = new Set();

  const writtenCanvas = await retryConflict(async () => {
    const { data: priorCanvas, etag } = await read(canvasFile);
    removedNodeIds = new Set();
    return patch(canvasFile, async canvas => {
      checkDiagnostics(validateDocument('canvas', canvas));
      const collections = expectedCollection ? [expectedCollection] : ['scenes', 'links', 'pages', 'groups'];
      removedKind = collections.find(col => (canvas[col] ?? []).some(item => item.id === id));
      if (!removedKind) {
        throw new Error('找不到要删除的目标：' + id);
      }
      if (removedKind === 'groups' && cascade !== true) {
        throw new Error('删除分组需显式传入 cascade: true 确认，默认拒绝');
      }
      if (removedKind === 'links') {
        canvas.links = (canvas.links ?? []).filter(item => item.id !== id);
      } else if (removedKind === 'scenes') {
        removedNodeIds.add(id);
        canvas.scenes = (canvas.scenes ?? []).filter(item => item.id !== id);
        canvas.links = (canvas.links ?? []).filter(item => item.from !== id && item.to !== id);
      } else {
        const childPages = (canvas.pages ?? []).filter(item => item.parent === id);
        const childScenes = (canvas.scenes ?? []).filter(item => item.parent === id);
        if (removedKind === 'pages' && (childPages.length || childScenes.length) && cascade !== true) {
          throw new Error('该页面下存在子节点，删除需显式传入 cascade: true 确认');
        }
        removedNodeIds.add(id);
        let added = true;
        while (added) {
          added = false;
          for (const item of [...(canvas.pages ?? []), ...(canvas.scenes ?? [])]) {
            if (removedNodeIds.has(item.parent) && !removedNodeIds.has(item.id)) {
              removedNodeIds.add(item.id);
              added = true;
            }
          }
        }
        canvas.groups = (canvas.groups ?? []).filter(item => !removedNodeIds.has(item.id));
        canvas.pages = (canvas.pages ?? []).filter(item => !removedNodeIds.has(item.id));
        canvas.scenes = (canvas.scenes ?? []).filter(item => !removedNodeIds.has(item.id));
        canvas.links = (canvas.links ?? []).filter(item => !removedNodeIds.has(item.from) && !removedNodeIds.has(item.to));
      }
      checkDiagnostics(await validate({ canvas }, { descDir: path.dirname(canvasFile), realpath }));
      await pinUnplacedBoardsInLayout({
        canvas: priorCanvas,
        layoutFile,
        profile,
        journalDir,
        excludeIds: removedNodeIds,
      });
    }, { expectedEtag: etag });
  });

  if (removedNodeIds.size) {
    await retryConflict(async () => {
      const entry = await lstat(layoutFile).catch(() => null);
      if (!entry) return;
      const { data, etag } = await read(layoutFile);
      let changed = false;
      if (data.nodes) {
        for (const nodeId of removedNodeIds) {
          if (Object.hasOwn(data.nodes, nodeId)) {
            delete data.nodes[nodeId];
            changed = true;
          }
        }
      }
      if (data.view?.focus && removedNodeIds.has(data.view.focus)) {
        delete data.view.focus;
        changed = true;
      }
      if (changed) {
        checkDiagnostics(validateDocument('layout', data));
        const written = await write(layoutFile, data, { expectedEtag: etag });
        if (journalDir) await recordLayoutWriteJournal(journalDir, written.etag, 'mcp');
      }
    });
  }

  onRemoved?.(writtenCanvas.data);
  return { removed: { id, type: removedKind, removedIds: [...removedNodeIds] } };
}
