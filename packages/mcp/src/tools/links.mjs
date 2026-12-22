import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { patch, read, validate, validateDocument } from '@miyoo/schema';
import {
  boardId,
  checkDiagnostics,
  enumeration,
  label,
  object,
  projectFiles,
  retryConflict,
  tool,
} from './common.mjs';

function generateLinkId(canvas, from, to) {
  const existingIds = new Set([
    ...(canvas.groups ?? []).map(x => x.id),
    ...(canvas.pages ?? []).map(x => x.id),
    ...(canvas.scenes ?? []).map(x => x.id),
    ...(canvas.links ?? []).map(x => x.id),
  ]);
  const base = (`link-${from}-${to}`).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 56).replace(/-+$/, '');
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}-${i}`.slice(0, 64);
    if (!existingIds.has(candidate)) return candidate;
  }
  throw new Error('无法生成唯一连线 ID');
}

async function upsertLink(file, args) {
  const { linkId, from, to, kind, label: linkLabel, anchor } = args;
  if (object(anchor) && (!Object.keys(anchor).length ||
      ['selector', 'text', 'route'].some(key => anchor[key] !== undefined && !anchor[key].trim()))) {
    throw new Error('工具参数无效：anchor');
  }
  const canvasFile = await file('canvas');
  let targetId;

  const result = await retryConflict(async () => {
    const { etag } = await read(canvasFile);
    return patch(canvasFile, async canvas => {
      checkDiagnostics(validateDocument('canvas', canvas));
      canvas.links ??= [];
      let index = linkId ? canvas.links.findIndex(item => item.id === linkId) : -1;
      if (index < 0 && !linkId) {
        index = canvas.links.findIndex(item => item.from === from && item.to === to && (item.kind ?? 'navigate') === (kind ?? 'navigate'));
      }
      targetId = linkId ?? (index >= 0 ? canvas.links[index].id : generateLinkId(canvas, from, to));
      const prior = index >= 0 ? canvas.links[index] : { id: targetId, kind: 'navigate' };
      const next = {
        ...prior,
        from,
        to,
        ...(kind !== undefined && { kind }),
        ...(linkLabel !== undefined && { label: linkLabel }),
      };
      if (anchor === null) delete next.anchor;
      else if (object(anchor)) {
        next.anchor = {
          ...(object(prior.anchor) ? prior.anchor : {}),
          ...anchor,
          ...(anchor.point && { point: { ...anchor.point } }),
        };
      }
      if (index < 0) canvas.links.push(next);
      else canvas.links[index] = next;
      checkDiagnostics(await validate({ canvas }, { descDir: path.dirname(canvasFile), realpath }));
    }, { expectedEtag: etag });
  });

  return { link: result.data.links.find(item => item.id === targetId) };
}

export const linkTools = [
  tool('miyoo_upsert_link', '新增或更新画板之间的连线（起点、终点、类型、标签、页面元素锚点）。', {
    linkId: boardId,
    from: boardId,
    to: boardId,
    kind: enumeration('navigate', 'state', 'data', 'event'),
    label,
    anchor: {
      anyOf: [
        {
          type: 'object',
          additionalProperties: false,
          maxDepth: 2,
          maxProperties: 5,
          maxBytes: 2048,
          properties: {
            selector: { type: 'string', minLength: 1, maxLength: 512 },
            text: { type: 'string', minLength: 1, maxLength: 200 },
            route: { type: 'string', minLength: 1, maxLength: 512 },
            side: enumeration('top', 'right', 'bottom', 'left'),
            point: {
              type: 'object',
              additionalProperties: false,
              required: ['x', 'y'],
              maxDepth: 2,
              maxProperties: 2,
              maxBytes: 128,
              properties: {
                x: { type: 'number', minimum: 0, maximum: 1 },
                y: { type: 'number', minimum: 0, maximum: 1 },
              },
            },
          },
        },
        { type: 'null' },
      ],
      description: '源画板内触发该连线的元素锚点（支持 selector、text、point、side、route）；更新时仅合并传入字段，传 null 移除锚点。',
    },
  }, ['from', 'to']),
];

/** Dispatch link-related MCP tools (`miyoo_upsert_link`). */
export async function handleLinkTool(toolName, args, ctx) {
  const result = await ctx.runSerializedWrite(async () => {
    const file = await projectFiles(ctx.project);
    if (toolName === 'miyoo_upsert_link') return upsertLink(file, args);
    throw new Error('未知工具：' + toolName);
  });
  if (toolName === 'miyoo_upsert_link' && ctx.registeredAgentId) {
    const boardIds = [...new Set([args.from, args.to].filter(Boolean))];
    if (boardIds.length > 0) {
      void ctx.enqueuePresence(() => ctx.report({
        agentId: ctx.registeredAgentId,
        name: ctx.getClientDisplayName?.() ?? ctx.registeredAgentId.slice(0, 40),
        boardIds,
        action: 'editing',
        ttlMs: 30_000,
        mergeTargets: true,
      })).catch(() => {});
    }
  }
  return result;
}
