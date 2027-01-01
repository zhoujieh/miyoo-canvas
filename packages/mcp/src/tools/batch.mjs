// @ts-check
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { partitionScopedDiagnostics, read, validate, validateDocumentEnvelope, write } from '@miyoo/schema';
import {
  MAX_BATCH_MUTATE_OPS,
  buildBatchMutationDraft,
  collectBatchMutationOps,
  realignBatchLayoutDraft,
  validateBoardUiTree,
} from '@miyoo/schema/canvas-mutations';
import { disposeQuietly } from '@miyoo/schema/errors';
import {
  collectFrameEtagsMap,
  commitPreparedFrames,
  prepareBatchFrameSources,
} from '@miyoo/server/figma-import';
import { recordLayoutWriteJournal } from '@miyoo/server/layout-guard';
import { callMcpFastpath } from '../fastpath-client.mjs';
import { logMcpStderr } from '../stderr-log.mjs';
import { resolveSafeJournalDir } from './board-plan.mjs';
import {
  agentId,
  checkDiagnostics,
  enumeration,
  label,
  name,
  projectFiles,
  readLayout,
  readOptionalProfile,
  retryConflict,
  tool,
} from './common.mjs';
import { appendFastpathImageBoardWarnings } from './web-image-guard.mjs';

export { validateBoardUiTree as validateSourceUiTree };

/** @param {{ draftCanvas: any, draftLayout: any, profile: any, profileDir: string | null, descDir: string, targetIds?: string[], removedIds?: string[] }} params */
async function validateOfflineBatchDocs({ draftCanvas, draftLayout, profile, profileDir, descDir, targetIds = [], removedIds = [] }) {
  const diagnostics = await validate(
    {
      canvas: draftCanvas,
      layout: draftLayout,
      ...(profile !== undefined ? { profile } : {}),
    },
    {
      origin: profile !== undefined ? 'local' : 'repo',
      profileDir: profileDir ?? '.',
      descDir,
      realpath,
    },
  );
  const nonProfile = diagnostics.filter(item => !item.path.startsWith('/profile.json'));
  const { blockingErrors, legacyWarnings } = partitionScopedDiagnostics(nonProfile, {
    targetIds,
    removedIds,
    canvas: draftCanvas,
    layout: draftLayout,
  });
  checkDiagnostics(blockingErrors);
  return legacyWarnings;
}

/** @param {any} file @param {Record<string, any>} args @param {{ profileOpt?: string, miyooHomeDir?: string, ownerAgentId?: string | null }} [opts] */
async function applyBatchMutateOffline(file, args, { profileOpt, miyooHomeDir, ownerAgentId = null } = {}) {
  const ops = collectBatchMutationOps(args);
  const canvasFile = await file('canvas');
  const layoutFile = await file('layout');
  const descDir = path.dirname(canvasFile);
  const { profileDir, profile } = await readOptionalProfile(file.projectRoot, profileOpt, miyooHomeDir);
  const journalDir = await resolveSafeJournalDir(file.projectRoot, profileOpt, miyooHomeDir);
  const devices = profile?.devices ?? {};

  const { priorCanvas, initialLayoutEtag, initialDraft, writtenCanvas, committedFrames } = await retryConflict(async () => {
    const { data: pCanvas, etag: canvasEtag } = await read(canvasFile);
    const { data: pLayout, etag: layoutEtag } = await readLayout(layoutFile);
    checkDiagnostics(validateDocumentEnvelope('canvas', pCanvas));
    checkDiagnostics(validateDocumentEnvelope('layout', pLayout));
    const prepared = await prepareBatchFrameSources(descDir, ops, { priorCanvas: pCanvas });
    const built = buildBatchMutationDraft({
      priorCanvas: pCanvas,
      priorLayout: pLayout,
      ops: prepared.ops,
      options: { profile, devices, ownerAgentId },
    });
    const legacyWarnings = await validateOfflineBatchDocs({
      draftCanvas: built.draftCanvas,
      draftLayout: built.draftLayout,
      profile,
      profileDir,
      descDir,
      targetIds: built.targetIds,
      removedIds: built.removedIds,
    });
    const committed = prepared.pendingFrames.length
      ? await commitPreparedFrames(descDir, prepared.pendingFrames, { projectDir: file.projectRoot })
      : null;
    let wCanvas;
    try {
      wCanvas = await write(canvasFile, built.draftCanvas, { expectedEtag: canvasEtag, ensureProjectUuid: true });
    } catch (canvasErr) {
      if (committed) {
        await disposeQuietly(
          () => committed.rollback(),
          err => logMcpStderr('回滚批量 Frame HTML 失败', err),
        );
      }
      throw canvasErr;
    }
    return {
      priorCanvas: pCanvas,
      initialLayoutEtag: layoutEtag,
      initialDraft: { ...built, warnings: [...built.warnings, ...legacyWarnings] },
      writtenCanvas: wCanvas,
      committedFrames: committed,
    };
  });

  let draft = initialDraft;
  let writtenLayout = null;
  let finalLayoutEtag = initialLayoutEtag;
  if (draft.layoutChanged) {
    let firstAttempt = true;
    try {
      writtenLayout = await retryConflict(async () => {
        if (firstAttempt) {
          firstAttempt = false;
          const w = await write(layoutFile, draft.draftLayout, { expectedEtag: initialLayoutEtag });
          finalLayoutEtag = w.etag;
          return w;
        }
        const latestCanvas = await read(canvasFile);
        const latest = await readLayout(layoutFile);
        checkDiagnostics(validateDocumentEnvelope('canvas', latestCanvas.data));
        checkDiagnostics(validateDocumentEnvelope('layout', latest.data));
        const realigned = realignBatchLayoutDraft({
          latestCanvas: latestCanvas.data,
          latestLayout: latest.data,
          draft,
          options: { profile, devices },
        });
        await validateOfflineBatchDocs({
          draftCanvas: latestCanvas.data,
          draftLayout: realigned.draftLayout,
          profile,
          profileDir,
          descDir,
          targetIds: draft.targetIds,
          removedIds: draft.removedIds,
        });
        draft = { ...draft, ...realigned };
        finalLayoutEtag = latest.etag;
        if (!realigned.layoutChanged) return null;
        const w = await write(layoutFile, realigned.draftLayout, { expectedEtag: latest.etag });
        finalLayoutEtag = w.etag;
        return w;
      });
    } catch (layoutErr) {
      if (committedFrames) {
        await disposeQuietly(
          () => committedFrames.rollback(),
          err => logMcpStderr('回滚批量 Frame HTML 失败', err),
        );
      }
      await disposeQuietly(
        () => write(canvasFile, priorCanvas, { expectedEtag: writtenCanvas.etag }),
        err => logMcpStderr('回滚 canvas.json 失败', err),
      );
      throw layoutErr;
    }
    if (writtenLayout && journalDir) await recordLayoutWriteJournal(journalDir, writtenLayout.etag, 'mcp');
  }

  const frameEtags = collectFrameEtagsMap(committedFrames?.frameResults ?? []);
  return {
    ok: true,
    fastpath: false,
    applied: draft.applied,
    results: draft.results,
    ...(draft.warnings.length ? { warnings: draft.warnings } : {}),
    etags: {
      canvas: writtenCanvas.etag,
      layout: writtenLayout ? writtenLayout.etag : finalLayoutEtag,
    },
    ...(frameEtags ? { frameEtags } : {}),
  };
}

const batchOpSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['tool', 'args'],
  maxDepth: 10,
  maxProperties: 32,
  maxItems: 128,
  maxBytes: 524288,
  maxStringLength: 262144,
  properties: {
    tool: enumeration(
      'miyoo_upsert_board', 'upsert_board',
      'miyoo_upsert_link', 'upsert_link',
      'miyoo_upsert_section', 'upsert_section',
      'miyoo_upsert_element', 'upsert_element',
      'miyoo_remove_element', 'remove_element',
      'miyoo_remove', 'remove',
    ),
    args: {
      type: 'object',
      additionalProperties: true,
      maxDepth: 9,
      maxProperties: 32,
      maxItems: 128,
      maxBytes: 524288,
      maxStringLength: 262144,
    },
  },
};

export const batchTools = [
  tool(
    'miyoo_batch_mutate',
    '单事务原子批量修改画布：一次调用合并执行多块画板（支持 web/frame/miniapp/native-app 含 uiTree）、多条连线 links、分区 sections 与自由元素 elements（文本便签/参考贴图）增删改。仅 1 次锁、1 次校验、1 次 canvas.json/layout.json 写盘；服务在线时直通内存状态引擎 0ms 推送 SSE 并写 SQLite op_log（actor_kind="agent"），离线自动回退单事务文件直写。',
    {
      ops: {
        type: 'array', minItems: 1, maxItems: MAX_BATCH_MUTATE_OPS, maxDepth: 11,
        maxProperties: 64, maxBytes: 524288, maxStringLength: 262144, items: batchOpSchema,
        description: `按顺序执行的原子操作列表（1–${MAX_BATCH_MUTATE_OPS} 项），每项形如 { tool: "miyoo_upsert_board"|"miyoo_upsert_link"|"miyoo_upsert_section"|"miyoo_upsert_element"|"miyoo_remove_element"|"miyoo_remove", args: {...} }。`,
      },
      sections: {
        type: 'array', maxItems: 32, maxDepth: 4, maxProperties: 16, maxBytes: 32768, maxStringLength: 512,
        description: '可选便捷数组：批量新增或更新分区（先于 boards 执行）。',
      },
      boards: {
        type: 'array', maxItems: 32, maxDepth: 10, maxProperties: 32, maxBytes: 524288, maxStringLength: 262144,
        description: '可选便捷数组：批量新增或更新画板（支持 web/frame/miniapp/native-app 含 uiTree）。',
      },
      links: {
        type: 'array', maxItems: 64, maxDepth: 5, maxProperties: 16, maxBytes: 65536, maxStringLength: 512,
        description: '可选便捷数组：批量新增或更新连线。',
      },
      elements: {
        type: 'array', maxItems: 64, maxDepth: 4, maxProperties: 16, maxBytes: 131072, maxStringLength: 20480,
        description: '可选便捷数组：批量新增或更新自由元素（text 便签 / image 参考贴图及 x/y/w/h）。',
      },
      agentId,
      agentName: name,
      label,
    },
  ),
];

/** @param {string} toolName @param {Record<string, any>} args @param {import('../mcp-types.mjs').McpToolContext} ctx */
export async function handleBatchTool(toolName, args, ctx) {
  if (toolName !== 'miyoo_batch_mutate') throw new Error('未知工具：' + toolName);
  const ops = collectBatchMutationOps(args);
  for (const op of ops) {
    const norm = op.tool.startsWith('miyoo_') ? op.tool : `miyoo_${op.tool}`;
    if (norm === 'miyoo_upsert_board' && op.args?.source !== undefined) {
      validateBoardUiTree(op.args.source, op.args.boardId ?? '?');
    }
  }
  return ctx.runSerializedWrite(async () => {
    const effectiveAgentId = ctx.registeredAgentId ?? args.agentId ?? null;
    const fp = await callMcpFastpath({
      action: 'batch_mutate',
      ...(args.ops !== undefined ? { ops: args.ops } : {}),
      ...(args.sections !== undefined ? { sections: args.sections } : {}),
      ...(args.boards !== undefined ? { boards: args.boards } : {}),
      ...(args.links !== undefined ? { links: args.links } : {}),
      ...(args.elements !== undefined ? { elements: args.elements } : {}),
      ...(effectiveAgentId ? { agentId: effectiveAgentId } : {}),
      ...(args.agentName ? { agentName: args.agentName } : {}),
      ...(args.label ? { label: args.label } : {}),
    }, ctx);
    if (fp.hit) return appendFastpathImageBoardWarnings(fp.data, ops, ctx);
    const file = await projectFiles(ctx.project);
    return applyBatchMutateOffline(file, args, { profileOpt: ctx.profile, miyooHomeDir: ctx.miyooHomeDir, ownerAgentId: effectiveAgentId });
  });
}
