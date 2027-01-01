// @ts-check
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { partitionScopedDiagnostics, read, validate, validateDocumentEnvelope, write } from '@miyoo/schema';
import { applyCascadeRemoveToDraft, computePinnedUnplacedNodes, deepEqualJson } from '@miyoo/schema/canvas-mutations';
import { disposeQuietly, ignoreExpectedError } from '@miyoo/schema/errors';
import { recordLayoutWriteJournal } from '@miyoo/server/layout-guard';
import { logMcpStderr } from '../stderr-log.mjs';
import { resolveSafeJournalDir } from './board-plan.mjs';
import {
  agentId,
  boardId,
  boolean,
  checkDiagnostics,
  enumeration,
  name,
  readLayout,
  readOptionalProfile,
  retryConflict,
  tool,
} from './common.mjs';

export const removeTool = tool(
  'miyoo_remove',
  '删除画板、连线、自由元素、页面或分组。删除分组必须传 cascade: true 显式确认。',
  {
    id: boardId,
    targetType: enumeration('board', 'link', 'group', 'page', 'element'),
    cascade: boolean,
    agentId,
    agentName: name,
  },
  ['id'],
);

/**
 * 离线删除目标：支持存量无关脏画板自愈降级告警，且 layout.json 写入失败时回滚 canvas.json
 * @param {any} file
 * @param {Record<string, any>} args
 * @param {string | undefined} profileOpt
 * @param {string | undefined} miyooHomeDir
 * @param {((data: any) => void) | null} [onRemoved]
 * @returns {Promise<{ removed: { id: string, type: string | undefined, removedIds: string[] }, warnings?: Array<Record<string, any>> }>}
 */
export async function removeTarget(file, args, profileOpt, miyooHomeDir, onRemoved = null) {
  const { id } = args;
  const canvasFile = await file('canvas');
  const layoutFile = await file('layout');
  const descDir = path.dirname(canvasFile);
  const { profileDir, profile } = await readOptionalProfile(file.projectRoot, profileOpt, miyooHomeDir);
  const journalDir = await resolveSafeJournalDir(file.projectRoot, profileOpt, miyooHomeDir);
  const devices = profile?.devices ?? {};

  const { priorCanvas, initialLayoutEtag, layoutExisted, built, writtenCanvas } = await retryConflict(async () => {
    const { data: pCanvas, etag: canvasEtag } = await read(canvasFile);
    const layoutEntry = await ignoreExpectedError(() => lstat(layoutFile), ['ENOENT', 'ENOTDIR'], null);
    const { data: pLayout, etag: layoutEtag } = await readLayout(layoutFile);
    checkDiagnostics(validateDocumentEnvelope('canvas', pCanvas));
    checkDiagnostics(validateDocumentEnvelope('layout', pLayout));

    const draftCanvas = structuredClone(pCanvas);
    const draftLayout = structuredClone(pLayout);
    const hadPriorNodes = pLayout?.nodes !== undefined;
    draftLayout.nodes ??= {};

    const removed = applyCascadeRemoveToDraft({ draftCanvas, draftLayout, args });
    const pinned = computePinnedUnplacedNodes(pCanvas, draftLayout, devices, removed.removedNodeIds);
    let layoutChanged = removed.layoutMutated;
    if (pinned) {
      Object.assign(draftLayout.nodes, pinned);
      layoutChanged = true;
    }
    if (!hadPriorNodes && Object.keys(draftLayout.nodes).length === 0) delete draftLayout.nodes;
    if (!layoutEntry && !pinned) layoutChanged = false;
    else if (layoutChanged && deepEqualJson(draftLayout, pLayout)) layoutChanged = false;

    const removedIds = [id, ...removed.removedNodeIds, ...removed.removedLinkIds];
    const diagnostics = await validate(
      { canvas: draftCanvas, ...(layoutChanged ? { layout: draftLayout } : {}), ...(profile !== undefined ? { profile } : {}) },
      { origin: profile !== undefined ? 'local' : 'repo', profileDir: profileDir ?? '.', descDir, realpath },
    );
    const nonProfile = diagnostics.filter(item => !item.path.startsWith('/profile.json'));
    const { blockingErrors, legacyWarnings } = partitionScopedDiagnostics(nonProfile, {
      removedIds,
      canvas: draftCanvas,
      layout: layoutChanged ? draftLayout : pLayout,
    });
    checkDiagnostics(blockingErrors);

    const wCanvas = await write(canvasFile, draftCanvas, { expectedEtag: canvasEtag, ensureProjectUuid: true });
    return {
      priorCanvas: pCanvas,
      initialLayoutEtag: layoutEtag,
      layoutExisted: Boolean(layoutEntry),
      built: { draftLayout, layoutChanged, removed, pinned, warnings: legacyWarnings },
      writtenCanvas: wCanvas,
    };
  });

  if (built.layoutChanged) {
    let firstAttempt = true;
    try {
      const writtenLayout = await retryConflict(async () => {
        if (firstAttempt) {
          firstAttempt = false;
          return write(layoutFile, built.draftLayout, { expectedEtag: initialLayoutEtag });
        }
        const entry = await ignoreExpectedError(() => lstat(layoutFile), ['ENOENT', 'ENOTDIR'], null);
        if (!entry && !built.pinned) return null;
        const latestLayout = await readLayout(layoutFile);
        checkDiagnostics(validateDocumentEnvelope('layout', latestLayout.data));
        const nextLayout = structuredClone(latestLayout.data);
        nextLayout.nodes ??= {};
        if (built.pinned) {
          for (const [nid, pos] of Object.entries(built.pinned)) {
            if (!Object.hasOwn(nextLayout.nodes, nid)) nextLayout.nodes[nid] = pos;
          }
        }
        for (const nodeId of built.removed.removedNodeIds) delete nextLayout.nodes[nodeId];
        if (nextLayout.view?.focus && built.removed.removedNodeIds.has(nextLayout.view.focus)) {
          delete nextLayout.view.focus;
        }
        if (!layoutExisted && Object.keys(nextLayout.nodes).length === 0) return null;
        return write(layoutFile, nextLayout, { expectedEtag: latestLayout.etag });
      });
      if (writtenLayout && journalDir) await recordLayoutWriteJournal(journalDir, writtenLayout.etag, 'mcp');
    } catch (layoutErr) {
      await disposeQuietly(
        () => write(canvasFile, priorCanvas, { expectedEtag: writtenCanvas.etag }),
        err => logMcpStderr('回滚删除操作 canvas.json 失败', err),
      );
      throw layoutErr;
    }
  }

  onRemoved?.(writtenCanvas.data);
  return {
    removed: {
      id,
      type: built.removed.removedKind,
      removedIds: [...built.removed.removedNodeIds],
    },
    ...(built.warnings.length ? { warnings: built.warnings } : {}),
  };
}
