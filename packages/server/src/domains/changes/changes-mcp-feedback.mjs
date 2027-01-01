// @ts-check
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { BUILTIN_FRAMES_SERVICE_ID } from '@miyoo/schema/board-subdomain';
import {
  buildFeedbackReportPayload,
  buildSanitizedDiagnosticsSummary,
  validateAndRedactFeedbackArgs,
} from '@miyoo/schema/feedback-report';
import { RUNTIME_VERSION } from '../kernel/version.mjs';

/** @param {string | null | undefined} profileDir */
async function readFeedbackProfileSafe(profileDir) {
  if (!profileDir) return undefined;
  const file = path.join(profileDir, 'profile.json');
  try {
    const st = await lstat(file);
    return st.isFile() && !st.isSymbolicLink() ? JSON.parse(await readFile(file, 'utf8')) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 执行服务端脱敏反馈报告生成（供 `miyoo_report_feedback` 直通路由与 MCP 反馈处理器共享）
 * @param {{
 *   body: Record<string, any>,
 *   rt?: any,
 *   profileDir?: string | null,
 *   serverPort?: number | null,
 * }} params
 */
export async function executeServerFeedbackReport({ body, rt = null, profileDir = null, serverPort = null }) {
  const prepared = validateAndRedactFeedbackArgs({ args: body });
  let diagnostics = null;
  if (body.includeDiagnostics !== false && rt && typeof rt.load === 'function') {
    const loaded = await rt.load();
    const profile = await readFeedbackProfileSafe(profileDir);
    const summaryServices = Array.isArray(loaded?.routing?.summary?.services)
      ? loaded.routing.summary.services.filter((/** @type {any} */ service) => service?.id !== BUILTIN_FRAMES_SERVICE_ID)
      : [];
    const rawServices = summaryServices.length
      ? summaryServices
      : (Array.isArray(profile?.services) ? profile.services : []);
    diagnostics = buildSanitizedDiagnosticsSummary({
      canvasVersion: RUNTIME_VERSION,
      nodeVersion: process.version,
      platform: `${process.platform}/${process.arch}`,
      serverRunning: true,
      port: Number(serverPort || 47631),
      boardCount: Array.isArray(loaded?.canvas?.scenes) ? loaded.canvas.scenes.length : null,
      rawServices,
      rawDiagnostics: Array.isArray(loaded?.diagnostics) ? loaded.diagnostics : [],
      tracker: prepared.tracker,
    });
  }
  return buildFeedbackReportPayload({ args: body, prepared, diagnostics });
}

/**
 * 创建 `agentReportFeedback` 处理器工厂
 */
export function createAgentReportFeedback() {
  /** @param {Record<string, any>} [opts] */
  return async function agentReportFeedback({ args = {}, rt = null, profileDir = null, serverPort = null } = {}) {
    return executeServerFeedbackReport({ body: args, rt, profileDir, serverPort });
  };
}
