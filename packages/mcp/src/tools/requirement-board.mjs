// @ts-check
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { localRequest } from '@miyoo/server/control';
import { resolveProjectLocation } from '@miyoo/server/project-location';
import {
  readRequirementBoardState,
  writeMetricsSnapshots,
  writeRequirementBoard,
} from '@miyoo/server/requirement-board-api';
import { resolvePreviewAuthHeaders } from '../project-routing.mjs';
import {
  CHART_KINDS,
  CHART_TONES,
  KPI_STATUSES,
  REFERENCE_KINDS,
  REQUIREMENT_BOARD_STAGES,
  SCOPE_ITEM_STATUSES,
  SNAPSHOT_PHASES,
  TRACKING_STATUSES,
} from '@miyoo/schema/requirement-board';
import { enumeration, resolveBoundSlug, tool } from './common.mjs';

/** @param {number} maxLength */
const stringSchema = maxLength => ({ type: 'string', maxLength });
const metricValueSchema = { anyOf: [{ type: 'number' }, { type: 'string', maxLength: 64 }] };

const scopeItemSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['title'],
  properties: {
    id: stringSchema(80),
    title: stringSchema(160),
    summary: stringSchema(400),
    detail: stringSchema(4000),
    status: enumeration(...SCOPE_ITEM_STATUSES),
    linkedSceneId: stringSchema(128),
    linkedBoardId: stringSchema(128),
  },
};

const trackingItemSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['event'],
  properties: {
    id: stringSchema(80),
    event: stringSchema(160),
    description: stringSchema(500),
    status: enumeration(...TRACKING_STATUSES),
    detail: stringSchema(3000),
  },
};

const referenceItemSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'url'],
  properties: {
    id: stringSchema(80),
    title: stringSchema(160),
    url: stringSchema(2048),
    kind: enumeration(...REFERENCE_KINDS),
  },
};

const kpiSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['label'],
  properties: {
    id: stringSchema(80),
    label: stringSchema(120),
    unit: stringSchema(24),
    baselineValue: metricValueSchema,
    targetValue: metricValueSchema,
    currentValue: metricValueSchema,
    deltaLabel: stringSchema(48),
    status: enumeration(...KPI_STATUSES),
    detail: stringSchema(2000),
    priority: { type: 'number', description: '显示优先级，数字越小越靠前；缺省按写入顺序排列。' },
  },
};

const chartSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'kind'],
  properties: {
    id: stringSchema(80),
    title: stringSchema(120),
    kind: enumeration(...CHART_KINDS),
    subtitle: stringSchema(240),
    launchMarker: stringSchema(64),
    categories: { type: 'array', maxItems: 60, items: stringSchema(64) },
    series: {
      type: 'array',
      maxItems: 8,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'values'],
        properties: {
          name: stringSchema(64),
          values: { type: 'array', maxItems: 60, items: { type: 'number' } },
          tone: enumeration(...CHART_TONES),
        },
      },
    },
    items: {
      type: 'array',
      maxItems: 40,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['label', 'value'],
        properties: {
          label: stringSchema(80),
          value: { type: 'number' },
          share: { type: 'number' },
          baselineValue: { type: 'number' },
          detail: stringSchema(400),
        },
      },
    },
    detailRows: {
      type: 'array',
      maxItems: 120,
      maxDepth: 3,
      maxProperties: 20,
      maxStringLength: 240,
      maxBytes: 65536,
      items: { type: 'object' },
    },
  },
};

const snapshotSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'label', 'phase'],
  properties: {
    id: stringSchema(80),
    label: stringSchema(120),
    phase: enumeration(...SNAPSHOT_PHASES),
    capturedAt: stringSchema(64),
    windowLabel: stringSchema(120),
    sourceSummary: stringSchema(240),
    summaryNote: stringSchema(1500),
    kpis: { type: 'array', maxItems: 40, items: kpiSchema },
    charts: { type: 'array', maxItems: 30, items: chartSchema },
  },
};

export const requirementBoardTools = [
  tool(
    'miyoo_get_requirement_board',
    '读取当前项目需求看板（canvas/requirement-board.json）与多期指标快照摘要；传入 snapshotId 时返回对应单期快照完整 KPI 与图表数据。',
    {
      snapshotId: stringSchema(80),
    },
    [],
  ),
  tool(
    'miyoo_upsert_requirement_board',
    '创建或更新当前项目需求看板（canvas/requirement-board.json），默认 merge: true 局部合并更新，避免误清空已有章节。写作硬规范（5 条）：1）4 要素必填分工：overview.background（背景）1–2 句讲清为什么做（≤ 20 字/条）；overview.currentState（现状）1–2 句讲清目前卡点或当前版本现状（≤ 20 字/条）；overview.goals（目标）2–3 条动词开头、可核验的产出结果（≤ 20 字/条）；overview.progress（当前进度）1–2 句讲清正在做什么、做到哪一步、还差什么（≤ 20 字/条）；overview.markdown 为可选精简补充，仅放「## 核心改动（3–4 条）」与「## 边界与不做（1–2 条）」；overview.scopeItems 只给精简短标题（≤ 12 字）与定位字段（linkedSceneId/linkedBoardId），不写与正文重复的长副标题。2）极简控字：整篇概览精简克制，每条要点 ≤ 1 句（尽量 ≤ 20 字，侧栏 1 行扫完不折行），不复述 PRD 流水账、不写像素值/字段名/细节交互说明。3）排版硬禁令：overview.markdown 只允许 ## 二级标题与一级短要点（或 2–3 列简表），严禁多层嵌套缩进列表、严禁超过 2 行的长段落、单个章节不超过 5 条。4）不重复：background/currentState/goals/progress 已写的内容，不要在 markdown 中重复再写一遍。5）标点风格：短句与条目末尾不加中文句号',
    {
      merge: { type: 'boolean', description: '默认 true（局部合并更新）；传 false 时整表替换。' },
      title: stringSchema(120),
      iteration: stringSchema(64),
      stage: enumeration(...REQUIREMENT_BOARD_STAGES),
      overview: {
        type: 'object',
        additionalProperties: false,
        properties: {
          markdown: {
            type: 'string',
            maxLength: 64000,
            description: '可选精简 Markdown 补充：仅放「## 核心改动（3–4 条）」与「## 边界与不做（1–2 条）」，可按需使用 2–3 列紧凑简表。只允许 ## 二级标题与一级短要点，严禁多层嵌套缩进列表、严禁超过 2 行的长段落、单章节不超过 5 条；每条要点 ≤ 1 句（尽量 ≤ 20 字，侧栏 1 行扫完不折行），不重复 4 要素（background/currentState/goals/progress）已写内容，末尾不加中文句号。',
          },
          summary: stringSchema(500),
          background: {
            type: 'string',
            maxLength: 4000,
            description: '背景：1–2 句讲清为什么做，换行分隔（\\n）；每条 ≤ 20 字，末尾不加中文句号，不要在 overview.markdown 中重复。',
          },
          currentState: {
            type: 'string',
            maxLength: 1500,
            description: '现状：1–2 句讲清目前卡点或当前版本现状，换行分隔（\\n）；每条 ≤ 20 字，末尾不加中文句号，不要在 overview.markdown 中重复。',
          },
          goals: {
            type: 'array',
            maxItems: 20,
            items: stringSchema(300),
            description: '目标：2–3 条动词开头、可核验的产出结果，禁空泛口号；每条 ≤ 20 字，末尾不加中文句号，不要在 overview.markdown 中重复。',
          },
          progress: {
            type: 'string',
            maxLength: 1500,
            description: '当前进度：1–2 句讲清正在做什么、做到哪一步、还差什么，换行分隔（\\n）；每条 ≤ 20 字，末尾不加中文句号，不要在 overview.markdown 中重复。',
          },
          scopeItems: { type: 'array', maxItems: 80, items: scopeItemSchema },
          notes: stringSchema(6000),
        },
      },
      tracking: { type: 'array', maxItems: 120, items: trackingItemSchema },
      references: { type: 'array', maxItems: 60, items: referenceItemSchema },
    },
    [],
  ),
  tool(
    'miyoo_upsert_metrics_snapshot',
    '按 snapshot.id 新增或更新一期指标快照到 canvas/metrics-snapshots.json，保留其他历史期次且不覆盖需求看板文档。',
    {
      snapshot: snapshotSchema,
    },
    ['snapshot'],
  ),
];

/** @param {string} project */
async function resolveProjectDescDir(project) {
  const location = await /** @type {any} */ (resolveProjectLocation)(project);
  const projectRoot = await realpath(location.root);
  return path.join(projectRoot, 'canvas');
}

/**
 * @param {import('../mcp-types.mjs').McpToolContext} ctx
 * @param {string} subpath
 * @param {unknown} body
 */
async function callServerWrite(ctx, subpath, body) {
  if (!ctx?.origin || !ctx?.project) return { hit: false };
  try {
    const slug = await resolveBoundSlug({
      project: ctx.project,
      origin: ctx.origin,
      profile: ctx.profile,
      miyooHomeDir: ctx.miyooHomeDir,
    });
    const headers = await resolvePreviewAuthHeaders({
      origin: ctx.origin,
      miyooHomeDir: ctx.miyooHomeDir,
      leaseToken: ctx.getLeaseToken?.() ?? null,
      baseHeaders: { 'Content-Type': 'application/json' },
    });
    const res = await /** @type {any} */ (localRequest)(ctx.origin.href, '/' + encodeURIComponent(slug) + subpath, {
      method: 'PUT',
      headers,
      body: JSON.stringify(body),
      timeoutMs: 8000,
    });
    if (!res) return { hit: false };
    if (res.status === 404 || res.status === 405) return { hit: false };
    if (res.status >= 200 && res.status < 300) {
      return { hit: true, data: res.json };
    }
    if (res.status >= 400 && res.status < 500 && res.status !== 403) {
      throw new Error(res.json?.message || `需求看板接口返回 HTTP ${res.status}`);
    }
    return { hit: false };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? '');
    if (/HTTP 4\d\d|校验|不能为空|仅支持|必须是/.test(message)) {
      throw error;
    }
    return { hit: false };
  }
}

/**
 * @param {string} toolName
 * @param {Record<string, any>} args
 * @param {import('../mcp-types.mjs').McpToolContext} ctx
 */
export async function handleRequirementBoardTool(toolName, args, ctx) {
  if (toolName === 'miyoo_get_requirement_board') {
    await ctx.waitForPendingWrite?.();
    const descDir = await resolveProjectDescDir(ctx.project);
    const { board, metrics } = await readRequirementBoardState(descDir);
    if (args.snapshotId) {
      const snapshot = metrics.snapshots.find((/** @type {any} */ item) => item.id === args.snapshotId) ?? null;
      return {
        ok: true,
        board,
        updatedAt: metrics.updatedAt,
        snapshot,
      };
    }
    return {
      ok: true,
      board,
      metrics: {
        schemaVersion: metrics.schemaVersion,
        updatedAt: metrics.updatedAt,
        snapshotCount: metrics.snapshots.length,
        snapshots: metrics.snapshots.map((/** @type {any} */ item) => ({
          id: item.id,
          label: item.label,
          phase: item.phase,
          capturedAt: item.capturedAt,
          windowLabel: item.windowLabel ?? null,
          kpiCount: item.kpis.length,
          chartCount: item.charts.length,
        })),
      },
    };
  }

  return ctx.runSerializedWrite(async () => {
    if (toolName === 'miyoo_upsert_requirement_board') {
      const { merge = true, project: _project, ...boardPatch } = args;
      const remote = await callServerWrite(ctx, '/api/requirement-board', {
        board: boardPatch,
        merge: merge !== false,
      });
      if (remote.hit) return { ok: true, mode: 'server', board: remote.data.board };
      const descDir = await resolveProjectDescDir(ctx.project);
      const written = await writeRequirementBoard(descDir, boardPatch, { merge: merge !== false });
      if (!written.ok) throw new Error(written.errors.join('；'));
      return { ok: true, mode: 'disk', board: written.data };
    }

    if (toolName === 'miyoo_upsert_metrics_snapshot') {
      const remote = await callServerWrite(ctx, '/api/requirement-board/metrics', {
        snapshot: args.snapshot,
      });
      if (remote.hit) {
        return {
          ok: true,
          mode: 'server',
          snapshot: remote.data.snapshot,
          snapshotCount: remote.data.metrics?.snapshots?.length ?? 0,
        };
      }
      const descDir = await resolveProjectDescDir(ctx.project);
      const written = await writeMetricsSnapshots(descDir, { snapshot: args.snapshot });
      if (!written.ok) throw new Error(written.errors.join('；'));
      return {
        ok: true,
        mode: 'disk',
        snapshot: written.snapshot,
        snapshotCount: written.data.snapshots.length,
      };
    }

    throw new Error('未知工具：' + toolName);
  });
}
