// @ts-check
import { read, validateDocument, validateDocumentEnvelope, write } from '@miyoo/schema';
import { planArrangeSections } from '@miyoo/schema/layout';
import { recordLayoutWriteJournal } from '@miyoo/server/layout-guard';
import { callMcpFastpath } from '../fastpath-client.mjs';
import { resolveSafeJournalDir } from './board-plan.mjs';
import {
  boardId,
  boolean,
  checkDiagnostics,
  projectFiles,
  readLayout,
  readOptionalProfile,
  retryConflict,
  tool,
} from './common.mjs';

/** @param {Record<string, any>} args */
function normalizeSectionIds(args) {
  const collected = [];
  if (typeof args.sectionId === 'string' && args.sectionId.trim()) {
    collected.push(args.sectionId.trim());
  }
  if (Array.isArray(args.sectionIds)) {
    for (const id of args.sectionIds) {
      if (typeof id === 'string' && id.trim()) collected.push(id.trim());
    }
  }
  const uniqueIds = [...new Set(collected)];
  if (!uniqueIds.length) {
    throw new Error('请至少传入 sectionId 或 sectionIds（指定需要显式整理/收紧外框的分组 Section ID）');
  }
  return uniqueIds;
}

export const arrangeSectionTools = [
  tool(
    'miyoo_arrange_section',
    '【仅限用户明确要求整理/重排或收紧外框时调用，常规建板严禁擅自调用】显式重排指定分组（Section）内的已有画板并按四周 100px 内边距自动收紧外框宽高，必要时联动兄弟 Section 避让（不破坏其他未指定 Section 的内部排布）。传 fitOnly: true 时仅按内容边界 + 100px 内边距收紧外框，不移动内部画板相对坐标。',
    {
      sectionId: { ...boardId, description: '单个目标分组（Section）ID；与 sectionIds 二选一或兼容合并。' },
      sectionIds: {
        type: 'array',
        minItems: 1,
        maxItems: 32,
        items: boardId,
        description: '多个目标分组（Section）ID 数组；按顺序逐个整理/收紧并统一处理兄弟避让。',
      },
      fitOnly: {
        ...boolean,
        description: '默认 false（重排内部画板并收紧外框）；传 true 时仅收紧 Section 外框宽高，保持内部画板相对坐标不变。',
      },
    },
  ),
];

/**
 * @param {string} toolName
 * @param {Record<string, any>} args
 * @param {import('../mcp-types.mjs').McpToolContext} ctx
 */
export async function handleArrangeSectionTool(toolName, args, ctx) {
  if (toolName !== 'miyoo_arrange_section') throw new Error('未知工具：' + toolName);
  const sectionIds = normalizeSectionIds(args);
  const fitOnly = args.fitOnly === true;

  return ctx.runSerializedWrite(async () => {
    const fp = await callMcpFastpath({
      action: 'arrange_section',
      sectionIds,
      fitOnly,
      ...(ctx.registeredAgentId ? { agentId: ctx.registeredAgentId } : {}),
    }, ctx);
    if (fp.hit) return fp.data;

    const file = await projectFiles(ctx.project);
    const canvasFile = await file('canvas');
    const layoutFile = await file('layout');
    const { profile } = await readOptionalProfile(file.projectRoot, ctx.profile, ctx.miyooHomeDir);
    const journalDir = await resolveSafeJournalDir(file.projectRoot, ctx.profile, ctx.miyooHomeDir);

    const { data: canvas } = await read(canvasFile);
    checkDiagnostics(validateDocumentEnvelope('canvas', canvas));
    return retryConflict(async () => {
      const { data: currentLayout, etag } = await readLayout(layoutFile);
      checkDiagnostics(validateDocumentEnvelope('layout', currentLayout));
      const plan = planArrangeSections({
        canvas,
        layout: currentLayout,
        devices: profile?.devices ?? {},
        sectionIds,
        fitOnly,
      });

      let layoutEtag = etag;
      if (plan.changed) {
        const nextLayout = { ...currentLayout, nodes: plan.nodes };
        checkDiagnostics(validateDocument('layout', nextLayout));
        const written = await write(layoutFile, nextLayout, { expectedEtag: etag });
        layoutEtag = written.etag;
        if (journalDir) await recordLayoutWriteJournal(journalDir, written.etag, 'mcp');
      }

      return {
        ok: true,
        fitOnly: plan.fitOnly,
        changed: plan.changed,
        totalMovedBoards: plan.totalMovedBoards,
        sections: plan.sections,
        ...(plan.avoidedSections.length ? { avoidedSections: plan.avoidedSections } : {}),
        layoutEtag,
      };
    });
  });
}
