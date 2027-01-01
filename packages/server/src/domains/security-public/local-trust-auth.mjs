// @ts-check
import { verifySameOriginAndPageToken } from '../../security-gateway.mjs';

/**
 * 判断请求是否携带浏览器 Fetch Metadata 头（`Sec-Fetch-Site` 或 `Sec-Fetch-Dest`）。
 * Node 内置 undici `fetch` 默认仅发送 `sec-fetch-mode: cors`，不会发送 `sec-fetch-site`/`sec-fetch-dest`。
 * @param {Record<string, unknown> | undefined} headers
 * @returns {boolean}
 */
export function hasBrowserFetchMetadata(headers) {
  if (!headers || typeof headers !== 'object') return false;
  return headers['sec-fetch-site'] !== undefined || headers['sec-fetch-dest'] !== undefined;
}

/**
 * 统一的本机受保护接口鉴权守卫：
 * 1. 出示有效 `X-Miyoo-Control-Token` 直接放行；无效则 403；
 * 2. 允许 `AgentToken` 时，出示有效 `X-Miyoo-Agent-Token` 直接放行；无效则 403；
 * 3. 非浏览器本地进程（无 `Sec-Fetch-Site`/`Sec-Fetch-Dest`）未出示上述令牌时一律 403；
 * 4. 浏览器请求走同源 `Origin/Referer/Sec-Fetch-Site` + `X-Miyoo-Page-Token` 校验（默认 `requirePageToken: true`）。
 * 公网评审模式不走本机令牌逻辑，由调用方按公网策略处理。
 *
 * @param {{ headers?: Record<string, unknown> }} request
 * @param {string} origin
 * @param {{
 *   isPublicReview?: boolean,
 *   verifyControlToken?: ((token: string) => boolean) | null,
 *   verifyAgentToken?: ((token: string) => unknown) | null,
 *   allowAgentToken?: boolean,
 *   authedByAgentToken?: boolean,
 *   verifyPageToken?: ((token: string) => boolean) | null,
 *   requirePageToken?: boolean,
 *   requireOrigin?: boolean,
 *   allowFetchSiteNone?: boolean,
 *   forbidAgentHeaders?: boolean,
 *   crossSiteMessage?: string,
 *   localTokenMessage?: string,
 * }} [options]
 * @returns {{ ok: true, via: 'control-token' | 'agent-token' | 'browser', agent?: unknown } | { ok: false, status: number, body: { code: string, message: string } }}
 */
export function authorizeLocalProtectedRequest(request, origin, {
  isPublicReview = false,
  verifyControlToken = null,
  verifyAgentToken = null,
  allowAgentToken = true,
  authedByAgentToken = false,
  verifyPageToken = null,
  requirePageToken = true,
  requireOrigin = false,
  allowFetchSiteNone = true,
  forbidAgentHeaders = false,
  crossSiteMessage = '禁止跨站访问受保护接口',
  localTokenMessage = '非浏览器本地进程调用受保护接口必须出示 X-Miyoo-Control-Token 或已签发 X-Miyoo-Agent-Token',
} = {}) {
  const headers = request?.headers ?? {};

  if (!isPublicReview) {
    const rawControl = headers['x-miyoo-control-token'];
    if (rawControl !== undefined) {
      if (typeof rawControl === 'string' && rawControl && typeof verifyControlToken === 'function' && verifyControlToken(rawControl)) {
        return { ok: true, via: 'control-token' };
      }
      return { ok: false, status: 403, body: { code: 'CONTROL_TOKEN_INVALID', message: '控制令牌无效' } };
    }

    if (authedByAgentToken) {
      return { ok: true, via: 'agent-token' };
    }

    const rawAgent = headers['x-miyoo-agent-token'];
    if (allowAgentToken && rawAgent !== undefined) {
      const matched = typeof rawAgent === 'string' && rawAgent && typeof verifyAgentToken === 'function'
        ? verifyAgentToken(rawAgent)
        : null;
      if (matched) return { ok: true, via: 'agent-token', agent: matched };
      return { ok: false, status: 403, body: { code: 'AGENT_TOKEN_INVALID', message: 'Agent 租约令牌缺失或无效' } };
    }

    // 若请求未出示 ControlToken / AgentToken / PageToken 中任何一种，且无浏览器 Fetch Metadata，则拒绝裸本地进程
    const hasAnyVerifier = typeof verifyPageToken === 'function'
      || typeof verifyControlToken === 'function'
      || typeof verifyAgentToken === 'function';
    const hasPageTokenHeader = typeof headers['x-miyoo-page-token'] === 'string' && headers['x-miyoo-page-token'].length > 0;
    if (hasAnyVerifier && !hasBrowserFetchMetadata(headers) && !hasPageTokenHeader) {
      return { ok: false, status: 403, body: { code: 'LOCAL_TOKEN_REQUIRED', message: localTokenMessage } };
    }
  }

  const originErr = verifySameOriginAndPageToken(request, origin, {
    allowFetchSiteNone,
    requireOrigin,
    verifyPageToken,
    requirePageToken: requirePageToken && typeof verifyPageToken === 'function',
    forbidAgentHeaders,
    crossSiteMessage,
  });
  if (originErr) {
    return { ok: false, status: originErr.status, body: originErr.body };
  }
  return { ok: true, via: 'browser' };
}
