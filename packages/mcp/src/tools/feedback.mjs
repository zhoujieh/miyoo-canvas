// @ts-check
import path from 'node:path';
import { read } from '@miyoo/schema';
import {
  FEEDBACK_NEW_ISSUE_BASE,
  FEEDBACK_REPO,
  buildFeedbackReportPayload,
  buildSanitizedDiagnosticsSummary,
  redactSensitiveText,
  validateAndRedactFeedbackArgs,
} from '@miyoo/schema/feedback-report';
import { fetchServerStatus, localRequest, samePath } from '@miyoo/server/control';
import { projectIdFor, resolveProjectLocation } from '@miyoo/server/project-location';
import { RUNTIME_VERSION } from '@miyoo/server/version';
import { callMcpFastpath } from '../fastpath-client.mjs';
import { logMcpStderr } from '../stderr-log.mjs';
import { boolean, enumeration, resolveEffectiveProfileDir, tool } from './common.mjs';

export { FEEDBACK_NEW_ISSUE_BASE, FEEDBACK_REPO, redactSensitiveText };

export const feedbackTools = [
  tool(
    'miyoo_report_feedback',
    '生成脱敏后的 MiYoo Canvas 通用问题反馈 Markdown 正文与 GitHub Issue 预填新建链接（指向 zhoujieh/miyoo-canvas，默认进入 Backlog、绝不打 ready 标签，不依赖 gh 登录态且不修改业务仓库）。',
    {
      category: {
        ...enumeration('bug', 'feature', 'ux', 'docs', 'performance', 'other'),
        description: '问题类型：bug / feature / ux / docs / performance / other。',
      },
      title: { type: 'string', minLength: 4, maxLength: 120, description: '问题简述标题（4–120 字）。' },
      steps: { type: 'string', minLength: 4, maxLength: 2000, description: '触发步骤或复现路径。' },
      expected: { type: 'string', minLength: 2, maxLength: 1000, description: '预期表现。' },
      actual: { type: 'string', minLength: 2, maxLength: 1000, description: '实际表现。' },
      notes: { type: 'string', maxLength: 2000, description: '可选补充信息（如脱敏前的报错片段，工具会自动脱敏）。' },
      includeDiagnostics: { ...boolean, description: '是否自动附带脱敏后的本机画布运行态诊断摘要（默认 true）。' },
    },
    ['category', 'title', 'steps', 'expected', 'actual'],
  ),
];

/** @param {{ project: string, origin: URL, profile?: string, miyooHomeDir?: string, tracker: any }} params */
async function collectSanitizedDiagnostics({ project, origin, profile, miyooHomeDir, tracker }) {
  const port = Number(origin?.port || 47631);
  const rootStatus = origin?.href
    ? await fetchServerStatus(origin.href).catch((/** @type {unknown} */ err) => {
        logMcpStderr('诊断读取根服务状态失败', err);
        return null;
      })
    : null;

  let projectReal = null;
  let projectId = null;
  let localProfile = null;
  if (project) {
    try {
      const location = await /** @type {any} */ (resolveProjectLocation)(project);
      projectReal = location.root;
      projectId = projectIdFor(projectReal);
      const profileDir = resolveEffectiveProfileDir(/** @type {string} */ (projectReal), profile, miyooHomeDir);
      localProfile = (await read(path.join(profileDir, 'profile.json'))).data;
    } catch { /* 本机 profile 可能尚未创建 */ }
  }

  let projectStatus = null;
  if (rootStatus?.ok && projectReal) {
    let matchedSlug = null;
    if (Array.isArray(rootStatus.projects)) {
      for (const item of rootStatus.projects) {
        if (!item?.slug) continue;
        if (item.projectId === projectId || (item.projectDir && await samePath(item.projectDir, projectReal))) {
          matchedSlug = item.slug;
          break;
        }
      }
    }
    if (!matchedSlug && rootStatus.slug) {
      if (rootStatus.projectId === projectId || (rootStatus.projectDir && await samePath(rootStatus.projectDir, projectReal))) {
        matchedSlug = rootStatus.slug;
      }
    }
    if (matchedSlug) {
      const res = await localRequest(origin.href, `/${matchedSlug}/api/status`, { timeoutMs: 1500 }).catch((/** @type {unknown} */ err) => {
        logMcpStderr('诊断读取项目状态失败', err);
        return null;
      });
      const payload = res?.status === 200 && res.json?.ok ? res.json : null;
      if (payload && (payload.projectId === projectId || (payload.projectDir && await samePath(payload.projectDir, projectReal)))) {
        projectStatus = payload;
      }
    }
  }

  const rawServices = Array.isArray(projectStatus?.services) && projectStatus.services.length
    ? projectStatus.services
    : (Array.isArray(localProfile?.services) ? localProfile.services : []);
  const rawDiagnostics = Array.isArray(projectStatus?.diagnostics) ? projectStatus.diagnostics : [];

  return buildSanitizedDiagnosticsSummary({
    canvasVersion: rootStatus?.version ?? RUNTIME_VERSION,
    nodeVersion: process.version,
    platform: `${process.platform}/${process.arch}`,
    serverRunning: Boolean(rootStatus?.ok),
    port: rootStatus?.port ?? port,
    boardCount: typeof projectStatus?.boardCount === 'number' ? projectStatus.boardCount : null,
    rawServices,
    rawDiagnostics,
    tracker,
  });
}

/** @param {{ project: string, origin: URL, profile?: string, miyooHomeDir?: string, args: Record<string, any> }} params */
export async function reportFeedback({ project, origin, profile, miyooHomeDir, args }) {
  const prepared = validateAndRedactFeedbackArgs({ args });
  const diagnostics = args.includeDiagnostics !== false
    ? await collectSanitizedDiagnostics({ project, origin, profile, miyooHomeDir, tracker: prepared.tracker })
    : null;
  return buildFeedbackReportPayload({ args, prepared, diagnostics });
}

/** @param {string} toolName @param {Record<string, any>} args @param {import('../mcp-types.mjs').McpToolContext} ctx */
export async function handleFeedbackTool(toolName, args, ctx) {
  if (toolName === 'miyoo_report_feedback') {
    const fp = await callMcpFastpath({ action: 'report_feedback', ...args }, ctx);
    if (fp.hit) return fp.data;
    return reportFeedback({
      project: ctx.project,
      origin: ctx.origin,
      profile: ctx.profile,
      miyooHomeDir: ctx.miyooHomeDir,
      args,
    });
  }
  throw new Error('未知工具：' + toolName);
}
