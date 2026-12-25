import { agentId, boardId, tool } from './common.mjs';

export const askUserTools = [
  tool(
    'miyoo_ask_user',
    '在画布内弹出拍板选项卡片向用户发起结构化确认（通过 SSE 实时推送至画布前端），等待用户选定选项或填写补充说明后立即返回决策结果。适用于需求分歧、方案取舍或设计细节拍板，带超时保护。',
    {
      question: { type: 'string', minLength: 1, maxLength: 500, description: '需要用户拍板的问题正文。' },
      options: {
        type: 'array',
        minItems: 1,
        maxItems: 8,
        maxDepth: 4,
        maxBytes: 16384,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['label'],
          properties: {
            id: { type: 'string', minLength: 1, maxLength: 48 },
            label: { type: 'string', minLength: 1, maxLength: 120 },
            description: { type: 'string', maxLength: 240 },
          },
        },
        description: '供用户选择的选项列表（1–8 项）。',
      },
      multiSelect: { type: 'boolean', description: '是否允许多选，默认 false。' },
      allowCustom: { type: 'boolean', description: '是否允许用户输入自定义补充说明，默认 true。' },
      boardId,
      sceneId: { type: 'string', minLength: 1, maxLength: 64, description: '可选：关联的场景/分组或画板 ID。' },
      itemId: { type: 'string', minLength: 1, maxLength: 256, description: '可选：关联的修改单条目 ID。' },
      anchorId: { type: 'string', minLength: 1, maxLength: 128, description: '可选：关联的 ElementAnchorV2 规范锚点 ID。' },
      turnId: { type: 'string', minLength: 1, maxLength: 128, description: '可选：关联的轮次 ID。' },
      timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000, description: '等待用户拍板的超时毫秒数（默认 300000）。' },
      agentId,
    },
    ['question', 'options'],
  ),
];

export async function handleAskUserTool(toolName, args, ctx) {
  if (toolName !== 'miyoo_ask_user') {
    throw new Error('未知拍板工具：' + toolName);
  }
  const timeoutMs = Number.isInteger(args.timeoutMs) ? args.timeoutMs : 300_000;
  const effectiveAgentId = ctx.registeredAgentId ?? args.agentId ?? null;
  return ctx.requestPreviews('/api/ask-user', {
    method: 'POST',
    timeoutMs: timeoutMs + 5_000,
    body: {
      question: args.question,
      options: args.options,
      multiSelect: Boolean(args.multiSelect),
      allowCustom: args.allowCustom !== false,
      boardId: args.boardId ?? null,
      sceneId: args.sceneId ?? null,
      itemId: args.itemId ?? null,
      anchorId: args.anchorId ?? null,
      turnId: args.turnId ?? null,
      agentId: effectiveAgentId,
      timeoutMs,
    },
  });
}
