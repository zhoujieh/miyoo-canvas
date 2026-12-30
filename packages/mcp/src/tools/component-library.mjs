// @ts-check
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  COMPONENT_LIBRARY_LIMITS,
  COMPONENT_RULE_SEVERITIES,
  COMPONENT_STAGE_THEMES,
  COMPONENT_STAGE_VIEWPORTS,
} from '@miyoo/schema/component-library';
import { localRequest } from '@miyoo/server/control';
import {
  readComponentDocFile,
  readComponentLibraryState,
  writeComponentLibraryState,
} from '@miyoo/server/component-library-store';
import { profileDirFor, projectIdFor, resolveProjectLocation } from '@miyoo/server/project-location';
import { resolvePreviewAuthHeaders } from '../project-routing.mjs';
import { enumeration, resolveBoundSlug, tool } from './common.mjs';

/** @param {number} maxLength */
const stringSchema = maxLength => ({ type: 'string', maxLength });

const categorySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'label'],
  properties: {
    id: stringSchema(80),
    label: stringSchema(80),
    description: stringSchema(240),
    order: { type: 'number' },
  },
};

const propSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['name'],
  properties: {
    name: stringSchema(80),
    type: stringSchema(160),
    required: { type: 'boolean' },
    defaultValue: stringSchema(160),
    description: stringSchema(400),
  },
};

const ruleSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['summary'],
  properties: {
    id: stringSchema(80),
    severity: enumeration(...COMPONENT_RULE_SEVERITIES),
    summary: stringSchema(300),
  },
};

const previewDemoSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['url'],
  properties: {
    url: stringSchema(2048),
    label: stringSchema(80),
  },
};

const previewImageSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['url'],
  properties: {
    url: stringSchema(2048),
    label: stringSchema(80),
  },
};

const matchHintsSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    legacyNames: { type: 'array', maxItems: COMPONENT_LIBRARY_LIMITS.maxMatchHintItems, items: stringSchema(80) },
    keywords: { type: 'array', maxItems: COMPONENT_LIBRARY_LIMITS.maxMatchHintItems, items: stringSchema(60) },
    slots: { type: 'array', maxItems: COMPONENT_LIBRARY_LIMITS.maxMatchHintItems, items: stringSchema(60) },
  },
};

const componentSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['id'],
  properties: {
    id: stringSchema(80),
    name: stringSchema(120),
    zhName: stringSchema(80),
    category: stringSchema(80),
    summary: { type: 'string', maxLength: 300, description: '一句话摘要（≤ 20 字），段尾不加句号，不写空泛套话。' },
    whenToUse: { type: 'array', maxItems: COMPONENT_LIBRARY_LIMITS.maxWhenItems, items: stringSchema(200), description: '适用场景要点（每条一句话 ≤ 20 字），段尾不加句号，不写空泛套话。' },
    whenNotToUse: { type: 'array', maxItems: COMPONENT_LIBRARY_LIMITS.maxWhenItems, items: stringSchema(200), description: '不适用场景要点（每条一句话 ≤ 20 字），段尾不加句号，不写空泛套话。' },
    usageNotes: stringSchema(COMPONENT_LIBRARY_LIMITS.maxUsageNotes),
    usageExample: stringSchema(COMPONENT_LIBRARY_LIMITS.maxUsageExample),
    props: { type: 'array', maxItems: COMPONENT_LIBRARY_LIMITS.maxProps, items: propSchema },
    sourceFile: stringSchema(320),
    docFile: stringSchema(320),
    previewUrl: stringSchema(2048),
    previewDemos: { type: 'array', maxItems: COMPONENT_LIBRARY_LIMITS.maxPreviewDemos, items: previewDemoSchema },
    previewImages: { type: 'array', maxItems: COMPONENT_LIBRARY_LIMITS.maxPreviewImages, items: previewImageSchema },
    docUrl: stringSchema(2048),
    rules: { type: 'array', maxItems: COMPONENT_LIBRARY_LIMITS.maxRules, items: ruleSchema },
    matchHints: matchHintsSchema,
  },
};

const stageSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    viewport: enumeration(...COMPONENT_STAGE_VIEWPORTS),
    themes: { type: 'array', maxItems: COMPONENT_STAGE_THEMES.length, items: enumeration(...COMPONENT_STAGE_THEMES) },
  },
};

const sourceSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', maxLength: 120, description: '组件库名称，精炼简短，不加冗余修饰词。' },
    version: stringSchema(64),
    standard: stringSchema(120),
    manifestPath: stringSchema(320),
    previewBaseUrl: stringSchema(2048),
    docsUrl: stringSchema(2048),
    stage: stageSchema,
  },
};

const localMountSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    repoPath: { anyOf: [stringSchema(1024), { type: 'null' }] },
    localPreviewBaseUrl: { anyOf: [stringSchema(2048), { type: 'null' }] },
  },
};

const recommendSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    query: stringSchema(500),
    items: {
      type: 'array',
      maxItems: 20,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['componentId'],
        properties: {
          componentId: stringSchema(80),
          reason: stringSchema(240),
        },
      },
    },
  },
};

export const componentLibraryTools = [
  tool(
    'miyoo_get_component_library',
    '读取当前项目组件库。默认返回紧凑目录视图（source、repoMounted、categories 与精简 components 摘要），防大库爆上下文；传入 componentIds（1–10 项）或 detail: "full" 可获取完整 props/usageExample/rules/matchHints，且在本地 repoPath 已挂载时自动附带实时读取的 docContent 与源码路径。',
    {
      componentIds: {
        type: 'array',
        minItems: 1,
        maxItems: 10,
        items: stringSchema(80),
        description: '按需拉取完整详情与实时文档内容的组件 ID 列表（最多 10 项）。',
      },
      detail: enumeration('summary', 'full'),
      category: stringSchema(80),
      query: stringSchema(200),
    },
  ),
  tool(
    'miyoo_upsert_component_library',
    '维护项目组件库目录、本机源码挂载与内存瞬态推荐。默认 merge: true 按 component.id 增量合并；localMount.repoPath 仅写入本机 profileDir（L0，绝不污染业务仓 Git），组件目录加锁写入本机共享索引（L2）并脱敏双写项目快照 canvas/component-library.json（L3）；传入 removeComponentIds 可显式下架废弃组件；传入 recommend 仅通过内存广播瞬态推荐（TTL 30 分钟，零写盘）。',
    {
      merge: { type: 'boolean', description: '是否增量合并（默认 true）；传 false 全量替换。' },
      localMount: localMountSchema,
      source: sourceSchema,
      categories: { type: 'array', maxItems: COMPONENT_LIBRARY_LIMITS.maxCategories, items: categorySchema },
      components: { type: 'array', maxItems: COMPONENT_LIBRARY_LIMITS.maxComponents, items: componentSchema },
      removeComponentIds: { type: 'array', maxItems: 100, items: stringSchema(80) },
      recommend: recommendSchema,
    },
  ),
];

/** @param {string} project */
async function resolveProjectLocations(project) {
  const location = await /** @type {any} */ (resolveProjectLocation)(project);
  const projectRoot = await realpath(location.root);
  const descDir = path.join(projectRoot, 'canvas');
  return { projectRoot, descDir };
}

/**
 * @param {string} projectRoot
 * @param {string | null | undefined} profile
 * @param {string | undefined} miyooHomeDir
 */
function resolveEffectiveProfileDir(projectRoot, profile, miyooHomeDir) {
  if (typeof profile === 'string' && profile.trim()) return path.resolve(profile.trim());
  const projectId = projectIdFor(projectRoot);
  return profileDirFor(projectId, miyooHomeDir);
}

/** @param {any} comp */
function toDigestComponent(comp) {
  return {
    id: comp.id,
    name: comp.name,
    ...(comp.zhName ? { zhName: comp.zhName } : {}),
    category: comp.category,
    summary: comp.summary,
    whenToUse: comp.whenToUse ?? [],
    whenNotToUse: comp.whenNotToUse ?? [],
  };
}

/** @param {any} comp @param {string} queryLower */
function matchesQuery(comp, queryLower) {
  if (!queryLower) return true;
  const hay = [
    comp.id,
    comp.name,
    comp.zhName,
    comp.summary,
    ...(comp.whenToUse ?? []),
    ...(comp.whenNotToUse ?? []),
    ...(comp.matchHints?.keywords ?? []),
    ...(comp.matchHints?.legacyNames ?? []),
  ].filter(Boolean).join(' ').toLowerCase();
  return hay.includes(queryLower);
}

/**
 * @param {import('../mcp-types.mjs').McpToolContext} ctx
 * @param {'PUT' | 'POST'} method
 * @param {string} subpath
 * @param {unknown} body
 */
async function callServerMutation(ctx, method, subpath, body) {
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
      method,
      headers,
      body: JSON.stringify(body),
      timeoutMs: 8000,
    });
    if (!res || res.status === 404 || res.status === 405) return { hit: false };
    if (res.status >= 200 && res.status < 300) return { hit: true, data: res.json };
    if (res.status >= 400 && res.status < 500 && res.status !== 403) {
      throw new Error(res.json?.message || `组件库接口返回 HTTP ${res.status}`);
    }
    return { hit: false };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? '');
    if (/HTTP 4\d\d|校验|不能为空|仅支持|必须是|禁止/.test(message)) throw error;
    return { hit: false };
  }
}

/**
 * @param {Record<string, any>} args
 * @param {import('../mcp-types.mjs').McpToolContext} ctx
 */
async function handleGetComponentLibrary(args, ctx) {
  await ctx.waitForPendingWrite?.();
  const { projectRoot, descDir } = await resolveProjectLocations(ctx.project);
  const profileDir = resolveEffectiveProfileDir(projectRoot, ctx.profile, ctx.miyooHomeDir);
  const state = await readComponentLibraryState({
    descDir,
    profileDir,
    miyooHomeDir: ctx.miyooHomeDir,
    isPublicReview: false,
  });
  const library = state.library;
  if (!library) {
    return { ok: true, source: null, repoMounted: state.repoMounted, mountStatus: state.mountStatus, categories: [], components: [] };
  }
  const filterIds = Array.isArray(args.componentIds) && args.componentIds.length
    ? new Set(args.componentIds.map(/** @param {string} id */ id => String(id).trim()))
    : null;
  const category = typeof args.category === 'string' && args.category.trim() ? args.category.trim() : null;
  const queryLower = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
  const wantFull = Boolean(filterIds) || args.detail === 'full';
  const filtered = library.components.filter((/** @type {any} */ comp) => {
    if (filterIds && !filterIds.has(comp.id)) return false;
    if (category && comp.category !== category) return false;
    return matchesQuery(comp, queryLower);
  });
  const components = wantFull
    ? await Promise.all(filtered.map(async (/** @type {any} */ comp) => {
        /** @type {Record<string, any>} */
        const item = { ...comp };
        if (filterIds && state.repoMounted && state.localMount?.repoPath) {
          if (comp.sourceFile) item.resolvedSourcePath = path.join(state.localMount.repoPath, comp.sourceFile);
          if (comp.docFile) {
            const doc = await readComponentDocFile(state.localMount.repoPath, comp.docFile);
            if (doc.ok) {
              const okDoc = /** @type {any} */ (doc);
              item.docContent = okDoc.content;
              item.docTruncated = okDoc.truncated;
            }
          }
        }
        return item;
      }))
    : filtered.map(toDigestComponent);
  return {
    ok: true,
    source: library.source,
    repoMounted: state.repoMounted,
    mountStatus: state.mountStatus,
    categories: library.categories,
    totalCount: library.components.length,
    components,
  };
}

/**
 * @param {Record<string, any>} args
 * @param {import('../mcp-types.mjs').McpToolContext} ctx
 */
async function handleUpsertComponentLibrary(args, ctx) {
  const { merge = true, localMount, source, categories, components, removeComponentIds, recommend, project: _project } = args;
  const hasLibraryFields = source !== undefined
    || categories !== undefined
    || components !== undefined
    || (Array.isArray(removeComponentIds) && removeComponentIds.length > 0);
  const hasMutation = localMount !== undefined || hasLibraryFields;
  let mode = 'memory';
  /** @type {any} */
  let stateOut = null;

  if (hasMutation) {
    /** @type {Record<string, any>} */
    const body = { merge: merge !== false };
    if (localMount !== undefined) body.localMount = localMount;
    if (hasLibraryFields) {
      body.library = {
        ...(source !== undefined ? { source } : {}),
        ...(categories !== undefined ? { categories } : {}),
        ...(components !== undefined ? { components } : {}),
      };
    }
    if (Array.isArray(removeComponentIds) && removeComponentIds.length > 0) body.removeComponentIds = removeComponentIds;
    const remote = await callServerMutation(ctx, 'PUT', '/api/component-library', body);
    if (remote.hit) {
      mode = 'server';
      stateOut = remote.data;
    } else {
      const { projectRoot, descDir } = await resolveProjectLocations(ctx.project);
      const profileDir = resolveEffectiveProfileDir(projectRoot, ctx.profile, ctx.miyooHomeDir);
      const written = await writeComponentLibraryState({
        descDir, profileDir, miyooHomeDir: ctx.miyooHomeDir, localMount, library: body.library,
        merge: merge !== false, removeComponentIds: Array.isArray(removeComponentIds) ? removeComponentIds : [],
      });
      if (!written.ok) throw new Error((/** @type {any} */ (written)).errors.join('；'));
      mode = 'disk';
      stateOut = /** @type {any} */ (written).state;
    }
  }

  /** @type {any} */
  let recommendation = null;
  if (recommend !== undefined) {
    const recRes = await callServerMutation(ctx, 'POST', '/api/component-library/recommend', recommend);
    recommendation = recRes.hit
      ? recRes.data.recommendation
      : {
          query: typeof recommend.query === 'string' ? recommend.query.trim().slice(0, 500) : '',
          items: Array.isArray(recommend.items) ? recommend.items.slice(0, 20) : [],
          delivered: false,
        };
  }
  return {
    ok: true,
    mode,
    ...(stateOut ? {
      repoMounted: stateOut.repoMounted,
      mountStatus: stateOut.mountStatus,
      librarySummary: stateOut.library ? {
        source: stateOut.library.source,
        categoryCount: stateOut.library.categories?.length ?? 0,
        componentCount: stateOut.library.components?.length ?? 0,
      } : null,
    } : {}),
    ...(recommendation ? { recommendation } : {}),
  };
}

/**
 * @param {string} toolName
 * @param {Record<string, any>} args
 * @param {import('../mcp-types.mjs').McpToolContext} ctx
 */
export async function handleComponentLibraryTool(toolName, args, ctx) {
  if (toolName === 'miyoo_get_component_library') return handleGetComponentLibrary(args, ctx);
  if (toolName === 'miyoo_upsert_component_library') return ctx.runSerializedWrite(() => handleUpsertComponentLibrary(args, ctx));
  throw new Error('未知工具：' + toolName);
}
