// @ts-check
import { setTimeout as delay } from 'node:timers/promises';
import {
  MAX_MOCK_DELAY_MS,
  applyDeepPatch,
  createMockHitTracker,
  createTrafficRecorder,
  matchMockRule,
  serializeMockBody,
} from './mock-engine.mjs';

const VALID_SURFACES = new Set(['web', 'miniapp', 'native-app']);

/** @param {unknown} surface */
function normalizeSurface(surface) {
  return typeof surface === 'string' && VALID_SURFACES.has(surface) ? surface : 'web';
}

/** @param {unknown} value */
function clampDelayMs(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(MAX_MOCK_DELAY_MS, Math.round(num));
}

/**
 * @param {any} rule
 * @param {string} fault
 */
function defaultFaultBody(rule, fault) {
  if (rule.body !== undefined) return rule.body;
  if (fault === 'business-error') return { code: 'MOCK_BUSINESS_ERROR', message: '模拟业务错误' };
  return { error: 'MOCK_HTTP_ERROR', message: '模拟 HTTP 错误' };
}

/**
 * 跨端共享透明 Mock 网关适配器（复用 `mock-engine.mjs`）：
 * 供 Web 代理、小程序沙箱与未来原生系统代理共用同一份 Mock 规则、命中计数与脱敏录制器。
 */
/** @param {{ resolveProfile?: ((opts: { mockId: string | null, boardId: string | null, surface: string }) => any) | null, hitTracker?: any, trafficRecorder?: any, wait?: typeof delay }} [options] */
export function createMockGateway({
  resolveProfile = null,
  hitTracker = createMockHitTracker(),
  trafficRecorder = createTrafficRecorder(),
  wait = delay,
} = {}) {
  /** @param {{ mockProfile?: any, mockId?: string | null, boardId?: string | null, surface?: string }} [opts] */
  function lookupProfile({ mockProfile = null, mockId = null, boardId = null, surface = 'web' } = {}) {
    if (mockProfile && Array.isArray(mockProfile.rules)) return mockProfile;
    if (typeof resolveProfile === 'function') {
      return resolveProfile({ mockId, boardId, surface: normalizeSurface(surface) }) ?? null;
    }
    return null;
  }

  /** @param {{ surface?: string, boardId?: string | null, mockId?: string | null, mockProfile?: any, method?: string, url?: string }} [opts] */
  function match({ surface = 'web', boardId = null, mockId = null, mockProfile = null, method = 'GET', url = '/' } = {}) {
    const normalizedSurface = normalizeSurface(surface);
    const profile = lookupProfile({ mockProfile, mockId, boardId, surface: normalizedSurface });
    if (!profile) {
      return { matched: false, surface: normalizedSurface, boardId, rule: null, mockTag: null, mode: null };
    }
    const rule = matchMockRule(profile, { method, url }, { hitTracker, boardId });
    if (!rule) {
      return { matched: false, surface: normalizedSurface, boardId, rule: null, mockTag: null, mode: null };
    }
    const mockTag = `${profile.id}:${rule.id}`;
    return {
      matched: true,
      surface: normalizedSurface,
      boardId,
      profileId: profile.id,
      rule,
      mockTag,
      mode: rule.mode,
    };
  }

  /**
   * @param {Record<string, any>} [request]
   * @param {Record<string, any>} [options]
   */
  async function evaluatePreUpstream(request = {}, options = {}) {
    const result = match({
      surface: options.surface ?? request.surface ?? 'web',
      boardId: options.boardId ?? request.boardId ?? null,
      mockId: options.mockId ?? null,
      mockProfile: options.mockProfile ?? null,
      method: request.method ?? 'GET',
      url: request.url ?? '/',
    });
    if (!result.matched) {
      return { handled: false, action: 'pass', ...result };
    }

    const { rule, mockTag } = result;
    const delayMs = clampDelayMs(rule.delayMs);
    if (delayMs > 0 && !options.skipDelay) {
      await wait(delayMs);
    }

    if (rule.mode === 'replace') {
      const status = Number.isInteger(rule.status) ? rule.status : 200;
      const { headers, payload } = serializeMockBody(rule.body, rule.headers);
      headers['x-miyoo-mock'] = mockTag ?? '';
      headers['x-miyoo-surface'] = result.surface;
      return {
        handled: true,
        action: 'respond',
        ...result,
        delayMs,
        status,
        headers,
        payload,
      };
    }

    if (rule.mode === 'fault') {
      const fault = rule.fault ?? 'http-error';
      if (fault === 'delay') {
        return { handled: false, action: 'pass', ...result, fault, delayMs };
      }
      if (fault === 'disconnect') {
        return { handled: true, action: 'disconnect', ...result, fault, delayMs };
      }
      const status = Number.isInteger(rule.status) ? rule.status : (fault === 'business-error' ? 200 : 500);
      const { headers, payload } = serializeMockBody(defaultFaultBody(rule, fault), rule.headers);
      headers['x-miyoo-mock'] = mockTag ?? '';
      headers['x-miyoo-surface'] = result.surface;
      return {
        handled: true,
        action: 'respond',
        ...result,
        fault,
        delayMs,
        status,
        headers,
        payload,
      };
    }

    // patch 模式放行上游，响应阶段调用 applyPostUpstream 深度覆盖。
    return { handled: false, action: 'pass', ...result, delayMs };
  }

  /**
   * @param {Record<string, any>} [realResponse]
   * @param {any} [matchOrRule]
   * @param {Record<string, any>} [options]
   */
  function applyPostUpstream(realResponse = {}, matchOrRule = null, options = {}) {
    const rule = matchOrRule?.rule ?? matchOrRule;
    const mockTag = matchOrRule?.mockTag ?? options.mockTag ?? 'mock:patch';
    const surface = normalizeSurface(options.surface ?? matchOrRule?.surface ?? 'web');
    const status = Number.isInteger(rule?.status) ? rule.status : (Number.isInteger(realResponse.status) ? realResponse.status : 200);
    const headers = { ...(realResponse.headers ?? {}) };

    if (!rule || rule.mode !== 'patch') {
      return {
        patched: false,
        status,
        headers,
        payload: realResponse.payload ?? Buffer.alloc(0),
        mockTag,
        surface,
      };
    }

    let parsed;
    if (realResponse.json !== undefined) {
      parsed = realResponse.json;
    } else if (Buffer.isBuffer(realResponse.payload)) {
      try {
        parsed = JSON.parse(realResponse.payload.toString('utf8'));
      } catch {
        return {
          patched: false,
          status,
          headers,
          payload: realResponse.payload,
          mockTag,
          surface,
          reason: 'invalid-json',
        };
      }
    } else if (typeof realResponse.payload === 'string') {
      try {
        parsed = JSON.parse(realResponse.payload);
      } catch {
        return {
          patched: false,
          status,
          headers,
          payload: Buffer.from(realResponse.payload, 'utf8'),
          mockTag,
          surface,
          reason: 'invalid-json',
        };
      }
    } else {
      return {
        patched: false,
        status,
        headers,
        payload: Buffer.alloc(0),
        mockTag,
        surface,
        reason: 'empty-body',
      };
    }

    const nextJson = applyDeepPatch(parsed, rule.patch, rule.unset);
    const serialized = serializeMockBody(nextJson, { ...headers, ...(rule.headers ?? {}) });
    delete serialized.headers['content-encoding'];
    delete serialized.headers.etag;
    serialized.headers['x-miyoo-mock'] = mockTag;
    serialized.headers['x-miyoo-surface'] = surface;
    return {
      patched: true,
      status,
      headers: serialized.headers,
      payload: serialized.payload,
      json: nextJson,
      mockTag,
      surface,
    };
  }

  return {
    match,
    evaluatePreUpstream,
    applyPostUpstream,
    resetBoard: (/** @type {any} */ boardId) => hitTracker.resetBoard(boardId),
    syncEtag: (/** @type {any} */ etag) => hitTracker.syncEtag(etag),
    recordTraffic: (/** @type {any} */ entry) => trafficRecorder.record(entry),
    getTrafficRecorder: () => trafficRecorder,
  };
}
