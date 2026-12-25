import { localRequest } from '@miyoo/server/control';
import { resolvePreviewAuthHeaders } from './project-routing.mjs';
import { resolveBoundSlug } from './tools/common.mjs';

/**
 * 调用在线服务端 `POST /<slug>/api/mcp-fastpath` 内存直通通道：
 * - 2xx 返回 `{ hit: true, data }`；
 * - 服务端离线、不可达或旧版未实现（404/405）返回 `{ hit: false, reason }` 以便无感回退文件直写；
 * - 参数/校验/冲突错误（400/409/422）直接抛出，避免静默双写。
 */
export async function callMcpFastpath(payload, ctx, retried = false) {
  if (!ctx?.origin || !ctx?.project) {
    return { hit: false, reason: 'offline' };
  }
  try {
    if (ctx.registeredAgentId && !ctx.getLeaseToken?.() && ctx.ensureRegistered) {
      await ctx.ensureRegistered().catch(() => false);
    }
    const slug = await resolveBoundSlug({
      project: ctx.project,
      origin: ctx.origin,
      profile: ctx.profile,
      miyooHomeDir: ctx.miyooHomeDir,
    });
    const authHeaders = await resolvePreviewAuthHeaders({
      origin: ctx.origin,
      miyooHomeDir: ctx.miyooHomeDir,
      leaseToken: ctx.getLeaseToken?.() ?? null,
      baseHeaders: { 'Content-Type': 'application/json' },
    });
    const res = await localRequest(ctx.origin.href, '/' + encodeURIComponent(slug) + '/api/mcp-fastpath', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify(payload),
      timeoutMs: 8000,
    });
    if (!res) return { hit: false, reason: 'offline' };
    if (res.status === 404 || res.status === 405) return { hit: false, reason: 'unsupported' };
    if (res.status === 403) {
      if (!retried && ctx.registeredAgentId && ctx.ensureRegistered) {
        if (await ctx.ensureRegistered(true).catch(() => false)) {
          return callMcpFastpath(payload, ctx, true);
        }
      }
      return { hit: false, reason: 'forbidden' };
    }
    if (res.status >= 200 && res.status < 300) {
      return { hit: true, data: res.json };
    }
    const err = new Error(res.json?.message ?? `MCP 直通返回 HTTP ${res.status}`);
    err.code = res.json?.code ?? 'FASTPATH_ERROR';
    err.status = res.status;
    throw err;
  } catch (error) {
    if (error?.status >= 400 && error?.status < 500 && error?.status !== 404 && error?.status !== 405) {
      throw error;
    }
    return { hit: false, reason: 'offline' };
  }
}
