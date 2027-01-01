// @ts-check
import { execFile } from 'node:child_process';
import { ignoreExpectedError } from '@miyoo/schema/errors';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { within } from '../kernel/project-location.mjs';

const execFileAsync = promisify(execFile);

export const CAPABILITIES_CACHE_TTL_MS = 15_000;
export const MAX_CAPABILITY_FILE_BYTES = 256 * 1024;
export const MAX_DESCRIPTION_CHARS = 120;
export const CAPABILITY_ID_RE = /^[a-zA-Z0-9._:@/-]{1,64}$/;
export const SELF_MCP_RE = /^miyoo-canvas(?:$|[-_:.])/i;
export const MCP_CONFIG_INVALID_JSON = 'MCP_CONFIG_INVALID_JSON';
export const MCP_CONFIG_TOO_LARGE = 'MCP_CONFIG_TOO_LARGE';
export const MCP_CONFIG_UNSAFE_PATH = 'MCP_CONFIG_UNSAFE_PATH';

const VALID_TRANSPORTS = new Set(['stdio', 'http', 'sse', 'streamable-http', 'websocket']);

export function isSafeCapabilityId(/** @type {unknown} */ raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('..') || trimmed.startsWith('.') || trimmed.startsWith('/')) {
    return false;
  }
  return CAPABILITY_ID_RE.test(trimmed);
}

const PROMPT_TRIGGER_CLAUSE_RE = /^(?:(?:ACTIVATE|TRIGGER|ONLY\s+FOR|Read\s+this\s+before|Use\s+(?:this\s+skill\s+)?(?:when(?:ever)?|before|if|to|for))\b[^。！!？?\n.;:：—–-]*?(?:[。.;:：—–-]+\s*|\n+))+/i;
const PROMPT_TRIGGER_LEAD_RE = /^(?:(?:ACTIVATE|TRIGGER)\s+(?:this\s+skill\s+)?(?:when(?:ever)?\s+)?|ONLY\s+for\s+|Read\s+this\s+before\s+|Use\s+(?:this\s+skill\s+)?when(?:ever)?\s+(?:(?:the\s+)?user\s+(?:mentions?|asks?(?:\s+for|\s+to)?|wants?(?:\s+to)?|says?)\s+)?)/i;
const SKILL_RELEVANCE_EN_RE = /(?:^|[^a-z0-9])(?:astryx|motion|reactbits|chrome-devtools|frontend|prototype|figma|a11y|css|ui|design|canvas|layout|svg|tailwind|component|style)(?:$|[^a-z0-9])/i;
const SKILL_RELEVANCE_ZH_RE = /(?:画布|设计|前端|组件|动效|浏览器|样式|原型|界面|交互)/;

export function formatHumanCapabilityDescription(/** @type {unknown} */ raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';

  let human = cleaned.replace(PROMPT_TRIGGER_CLAUSE_RE, '').trim();
  if (!human) {
    human = cleaned.replace(PROMPT_TRIGGER_LEAD_RE, '').trim() || cleaned;
  } else if (PROMPT_TRIGGER_LEAD_RE.test(human)) {
    human = human.replace(PROMPT_TRIGGER_LEAD_RE, '').trim() || human;
  }
  human = human.replace(/^[:：—–\-·•,，;；.]+\s*/, '').trim() || cleaned;
  return human.length > MAX_DESCRIPTION_CHARS
    ? `${human.slice(0, MAX_DESCRIPTION_CHARS - 1)}…`
    : human;
}

export function sanitizeCapabilityDescription(/** @type {unknown} */ raw) {
  return formatHumanCapabilityDescription(raw);
}

export function scoreSkillDefaultPriority(/** @type {any} */ skill) {
  if (!skill || typeof skill !== 'object') return 2;
  if (skill.scope === 'project') return 0;
  const haystack = `${skill.id ?? ''} ${skill.name ?? ''} ${skill.description ?? ''}`;
  if (SKILL_RELEVANCE_EN_RE.test(haystack) || SKILL_RELEVANCE_ZH_RE.test(haystack)) {
    return 1;
  }
  return 2;
}

export function compareAgentSkills(/** @type {any} */ a, /** @type {any} */ b) {
  const rankDiff = scoreSkillDefaultPriority(a) - scoreSkillDefaultPriority(b);
  if (rankDiff !== 0) return rankDiff;
  const nameA = String(a?.name || a?.id || '');
  const nameB = String(b?.name || b?.id || '');
  const byName = nameA.localeCompare(nameB, undefined, { sensitivity: 'base' });
  if (byName !== 0) return byName;
  return String(a?.id || '').localeCompare(String(b?.id || ''));
}

function inferTransport(/** @type {any} */ rawEntry) {
  if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) return 'unknown';
  const rawType = typeof rawEntry.type === 'string'
    ? rawEntry.type.trim().toLowerCase()
    : (typeof rawEntry.transport === 'string' ? rawEntry.transport.trim().toLowerCase() : '');
  if (rawType && VALID_TRANSPORTS.has(rawType)) {
    return rawType === 'streamable-http' ? 'http' : rawType;
  }
  if (typeof rawEntry.url === 'string' && rawEntry.url.trim()) return 'http';
  if (typeof rawEntry.command === 'string' && rawEntry.command.trim()) return 'stdio';
  return 'unknown';
}

/**
 * 闸门 2：路径防越界 + 严禁符号链接 + 单文件 <= 256 KB。
 * 逐段校验从 baseRootReal 到目标文件的所有路径分量，杜绝中间目录软链绕过。
 */
/** @returns {Promise<{ ok: true, content: string, mtimeMs: number } | { ok: false, code?: string, missing?: boolean }>} */
async function safeReadBoundedFile(/** @type {string} */ baseRootReal, /** @type {string[]} */ relSegments, maxBytes = MAX_CAPABILITY_FILE_BYTES) {
  let cursor = baseRootReal;
  for (let i = 0; i < relSegments.length; i += 1) {
    const seg = relSegments[i];
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\')) {
      return { ok: false, code: MCP_CONFIG_UNSAFE_PATH };
    }
    cursor = path.join(cursor, seg);
    let st;
    try {
      st = await lstat(cursor);
    } catch (error) {
      const code = /** @type {NodeJS.ErrnoException} */ (error)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { ok: false, missing: true };
      }
      return { ok: false, code: MCP_CONFIG_UNSAFE_PATH };
    }
    if (st.isSymbolicLink()) {
      return { ok: false, code: MCP_CONFIG_UNSAFE_PATH };
    }
    const isLast = i === relSegments.length - 1;
    if (!isLast && !st.isDirectory()) {
      return { ok: false, missing: true };
    }
    if (isLast) {
      if (!st.isFile()) return { ok: false, code: MCP_CONFIG_UNSAFE_PATH };
      if (st.size > maxBytes) return { ok: false, code: MCP_CONFIG_TOO_LARGE };
      const fileReal = await ignoreExpectedError(() => realpath(cursor), ['ENOENT', 'ENOTDIR', 'EACCES'], null);
      if (!fileReal || !within(baseRootReal, fileReal)) {
        return { ok: false, code: MCP_CONFIG_UNSAFE_PATH };
      }
      const content = await readFile(fileReal, 'utf8');
      if (Buffer.byteLength(content, 'utf8') > maxBytes) {
        return { ok: false, code: MCP_CONFIG_TOO_LARGE };
      }
      return { ok: true, content, mtimeMs: st.mtimeMs };
    }
  }
  return { ok: false, missing: true };
}

/**
 * 闸门 1 + 3 + 4：Parse-and-Drop 投影，同栈即刻丢弃 env / headers / args / command / url；
 * 损坏 JSON 绝不回显原生 V8 SyntaxError.message，统一仅返回 MCP_CONFIG_INVALID_JSON。
 */
/** @param {string} rawText @param {{ scope: string, projectRootReal?: string | null, hostProjectsMode?: boolean }} opts */
function parseAndDropMcpServers(rawText, { scope, projectRootReal = null, hostProjectsMode = false }) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, code: MCP_CONFIG_INVALID_JSON, mcps: [] };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, code: MCP_CONFIG_INVALID_JSON, mcps: [] };
  }

  /** @type {any[]} */
  const projected = [];
  const collectMap = (/** @type {any} */ serversMap, /** @type {string} */ targetScope) => {
    if (!serversMap || typeof serversMap !== 'object' || Array.isArray(serversMap)) return;
    for (const [rawId, rawConfig] of Object.entries(serversMap)) {
      const id = String(rawId ?? '').trim();
      if (!isSafeCapabilityId(id)) continue;
      if (SELF_MCP_RE.test(id)) continue;
      // Parse-and-Drop: 仅投影 { id, scope, transport }，内存零毫秒留存 env/headers/args/command/url
      projected.push({
        id,
        scope: targetScope,
        transport: inferTransport(rawConfig),
      });
    }
  };

  collectMap(parsed.mcpServers, scope);
  if (hostProjectsMode && projectRootReal && parsed.projects && typeof parsed.projects === 'object') {
    for (const [projPath, projCfg] of Object.entries(parsed.projects)) {
      if (typeof projPath !== 'string' || !projCfg || typeof projCfg !== 'object') continue;
      const normalized = path.resolve(projPath);
      if (normalized === projectRootReal || projPath === projectRootReal) {
        collectMap(projCfg.mcpServers, 'host-project');
      }
    }
  }
  // 主动解除对完整解析树的引用
  parsed = null;
  return { ok: true, mcps: projected };
}

function parseSkillMarkdownHeader(/** @type {string} */ content, /** @type {string} */ fallbackDirName) {
  const head = content.slice(0, 4096);
  let name = '';
  let description = '';
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head);
  if (fmMatch) {
    const lines = fmMatch[1].split(/\r?\n/);
    for (const line of lines) {
      const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (!m) continue;
      const key = m[1].toLowerCase();
      const val = m[2].trim().replace(/^['"]|['"]$/g, '');
      if (key === 'name' && !name) name = val;
      if (key === 'description' && !description) description = val;
    }
  }
  if (!name) name = fallbackDirName;
  if (!isSafeCapabilityId(name)) return null;
  return {
    id: name.trim(),
    description: sanitizeCapabilityDescription(description),
  };
}

async function scanProjectSkills(/** @type {string} */ codeRootReal, /** @type {string[]} */ relRootParts, /** @type {any[]} */ warnings) {
  /** @type {any[]} */
  const skills = [];
  let cursor = codeRootReal;
  for (const part of relRootParts) {
    cursor = path.join(cursor, part);
    const st = await lstat(cursor).catch(err => (err?.code === 'ENOENT' ? null : 'UNSAFE'));
    if (st === null) return skills;
    if (st === 'UNSAFE' || st.isSymbolicLink() || !st.isDirectory()) {
      warnings.push({ scope: 'project-skills', code: MCP_CONFIG_UNSAFE_PATH });
      return skills;
    }
  }
  const dirReal = await ignoreExpectedError(() => realpath(cursor), ['ENOENT', 'ENOTDIR', 'EACCES'], null);
  if (!dirReal || !within(codeRootReal, dirReal)) {
    warnings.push({ scope: 'project-skills', code: MCP_CONFIG_UNSAFE_PATH });
    return skills;
  }
  const entries = await ignoreExpectedError(() => readdir(dirReal, { withFileTypes: true }), ['ENOENT', 'ENOTDIR', 'EACCES'], []);
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      if (entry.isSymbolicLink()) warnings.push({ scope: 'project-skills', code: MCP_CONFIG_UNSAFE_PATH });
      continue;
    }
    const readRes = await safeReadBoundedFile(codeRootReal, [...relRootParts, entry.name, 'SKILL.md']);
    if (!readRes.ok) {
      if (!readRes.missing && readRes.code) {
        warnings.push({ scope: 'project-skills', code: readRes.code });
      }
      continue;
    }
    const parsed = parseSkillMarkdownHeader(readRes.content ?? '', entry.name);
    if (parsed) {
      skills.push({
        id: parsed.id,
        name: parsed.id,
        scope: 'project',
        description: parsed.description,
      });
    }
  }
  return skills;
}

/** @param {{ execFileImpl?: any, orcaBin?: string, timeoutMs?: number }} [opts] */
async function fetchOrcaInstalledSkills({ execFileImpl = execFileAsync, orcaBin = 'orca', timeoutMs = 4000 } = {}) {
  try {
    const { stdout } = await execFileImpl(orcaBin, ['skills', 'installed', '--json'], { timeout: timeoutMs });
    let parsed;
    try {
      parsed = JSON.parse(String(stdout ?? ''));
    } catch {
      return [];
    }
    const root = parsed?.result && typeof parsed.result === 'object' ? parsed.result : parsed;
    const rawList = Array.isArray(root?.skills)
      ? root.skills
      : (Array.isArray(root?.items) ? root.items : (Array.isArray(parsed) ? parsed : []));
    const out = [];
    for (const item of rawList) {
      if (typeof item === 'string') {
        const trimmed = item.trim();
        if (isSafeCapabilityId(trimmed)) out.push({ id: trimmed, name: trimmed, scope: 'orca', description: '' });
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      const rawName = typeof item.name === 'string' ? item.name.trim() : '';
      const rawId = typeof item.id === 'string' ? item.id.trim() : '';
      const safeName = isSafeCapabilityId(rawName) ? rawName : '';
      const safeId = isSafeCapabilityId(rawId) ? rawId : '';
      const canonicalId = safeName || safeId;
      if (!canonicalId) continue;
      out.push({
        id: canonicalId,
        name: rawName || canonicalId,
        scope: 'orca',
        description: sanitizeCapabilityDescription(item.description ?? ''),
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function readMtimeSafe(/** @type {string} */ filePath) {
  try {
    const st = await lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return -1;
    return st.mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * 发现当前项目的可用 Skill 与已配 MCP 服务器清单（严格只读、五道密钥零泄漏铁闸）。
 */
/** @param {Record<string, any>} [opts] */
export async function discoverAgentCapabilities({
  codeRoot,
  homeDir = os.homedir(),
  execFileImpl = execFileAsync,
  orcaBin = 'orca',
} = {}) {
  /** @type {any[]} */
  const warnings = [];
  const skillsById = new Map();
  const mcpsById = new Map();

  const codeRootReal = codeRoot ? await ignoreExpectedError(() => realpath(codeRoot), ['ENOENT', 'ENOTDIR', 'EACCES'], null) : null;
  const homeReal = homeDir ? await ignoreExpectedError(() => realpath(homeDir), ['ENOENT', 'ENOTDIR', 'EACCES'], null) : null;

  const [orcaSkills, claudeSkills, agentSkills] = await Promise.all([
    fetchOrcaInstalledSkills({ execFileImpl, orcaBin }),
    codeRootReal ? scanProjectSkills(codeRootReal, ['.claude', 'skills'], warnings) : Promise.resolve([]),
    codeRootReal ? scanProjectSkills(codeRootReal, ['.agents', 'skills'], warnings) : Promise.resolve([]),
  ]);

  // 项目级 Skill 优先于全局 Orca Skill 展示描述
  for (const s of [...orcaSkills, ...agentSkills, ...claudeSkills]) {
    skillsById.set(s.id, s);
  }

  // 枚举项目 .mcp.json 与 .cursor/mcp.json
  if (codeRootReal) {
    for (const { segments, scope } of [
      { segments: ['.mcp.json'], scope: 'project' },
      { segments: ['.cursor', 'mcp.json'], scope: 'cursor' },
    ]) {
      const readRes = await safeReadBoundedFile(codeRootReal, segments);
      if (!readRes.ok) {
        if (!readRes.missing && readRes.code) warnings.push({ scope, code: readRes.code });
        continue;
      }
      const parsed = parseAndDropMcpServers(readRes.content ?? '', { scope });
      if (!parsed.ok) {
        warnings.push({ scope, code: parsed.code });
        continue;
      }
      for (const mcp of parsed.mcps) {
        mcpsById.set(mcp.id, mcp);
      }
    }
  }

  // 枚举宿主 ~/.claude.json 顶层与当前项目 mcpServers 键名
  if (homeReal) {
    const hostRes = await safeReadBoundedFile(homeReal, ['.claude.json']);
    if (hostRes.ok) {
      const parsed = parseAndDropMcpServers(hostRes.content ?? '', {
        scope: 'host',
        projectRootReal: codeRootReal,
        hostProjectsMode: true,
      });
      if (!parsed.ok) {
        warnings.push({ scope: 'host', code: parsed.code });
      } else {
        for (const mcp of parsed.mcps) {
          if (!mcpsById.has(mcp.id)) mcpsById.set(mcp.id, mcp);
        }
      }
    } else if (!hostRes.missing && hostRes.code) {
      warnings.push({ scope: 'host', code: hostRes.code });
    }
  }

  return {
    skills: [...skillsById.values()].sort(compareAgentSkills),
    mcps: [...mcpsById.values()].sort((a, b) => a.id.localeCompare(b.id)),
    warnings,
  };
}

function isSameOriginUrl(/** @type {any} */ headerValue, /** @type {string} */ origin) {
  if (!headerValue) return true;
  try {
    return new URL(headerValue).origin === origin;
  } catch {
    return false;
  }
}

/**
 * 创建带 15s 内存缓存 + `.mcp.json` `mtimeMs` 自动失效的 `/api/agent-capabilities` 路由处理器。
 */
/** @param {Record<string, any>} [opts] */
export function createAgentCapabilitiesService({
  cacheTtlMs = CAPABILITIES_CACHE_TTL_MS,
  homeDir = os.homedir(),
  execFileImpl = execFileAsync,
  orcaBin = 'orca',
  nowFn = () => Date.now(),
} = {}) {
  const cache = new Map();

  async function getForProject(/** @type {{ projectId?: any, codeRoot?: any }} */ { projectId, codeRoot }) {
    const key = projectId || codeRoot || 'default';
    const mcpMtime = codeRoot ? await readMtimeSafe(path.join(codeRoot, '.mcp.json')) : 0;
    const cursorMtime = codeRoot ? await readMtimeSafe(path.join(codeRoot, '.cursor', 'mcp.json')) : 0;
    const hostMtime = homeDir ? await readMtimeSafe(path.join(homeDir, '.claude.json')) : 0;
    const mtimeSig = `${mcpMtime}:${cursorMtime}:${hostMtime}`;
    const now = nowFn();
    const cached = cache.get(key);
    if (cached && cached.mtimeSig === mtimeSig && (now - cached.cachedAt) < cacheTtlMs) {
      return { ...cached.data, cached: true };
    }
    const data = await discoverAgentCapabilities({ codeRoot, homeDir, execFileImpl, orcaBin });
    cache.set(key, { data, mtimeSig, cachedAt: now });
    return { ...data, cached: false };
  }

  /** @param {any} request @param {{ origin?: string, meta?: any, rt?: any, isPublicReview?: boolean }} [opts] */
  async function handleRequest(request, { origin, meta, rt, isPublicReview = false } = {}) {
    // 闸门 5：公网评审物理 403，本地强制校验同源与 PageToken
    if (isPublicReview) {
      return { status: 403, body: { code: 'PUBLIC_FORBIDDEN', message: '公网评审模式禁止访问本地能力发现接口' } };
    }
    if (request.method !== 'GET') {
      return { status: 405, headers: { Allow: 'GET' }, body: { message: '请求方法不受支持' } };
    }
    const fetchSite = request.headers?.['sec-fetch-site'];
    if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
      return { status: 403, body: { code: 'CROSS_SITE_FORBIDDEN', message: '禁止跨站读取本地能力清单' } };
    }
    if (request.headers?.origin && request.headers.origin !== origin) {
      return { status: 403, body: { code: 'ORIGIN_FORBIDDEN', message: 'Origin 来源不匹配' } };
    }
    if (!isSameOriginUrl(request.headers?.referer, origin ?? '')) {
      return { status: 403, body: { code: 'ORIGIN_FORBIDDEN', message: 'Referer 来源不匹配' } };
    }
    const pageToken = request.headers?.['x-miyoo-page-token'];
    const verifyPageToken = rt?.verifyPageToken;
    if (typeof pageToken !== 'string' || !pageToken || typeof verifyPageToken !== 'function' || !verifyPageToken(pageToken)) {
      return { status: 403, body: { code: 'PAGE_TOKEN_INVALID', message: '可信画布页面令牌缺失或无效' } };
    }

    const result = await getForProject({
      projectId: meta?.projectId ?? meta?.slug ?? null,
      codeRoot: meta?.projectDir ?? null,
    });
    return { status: 200, body: { ok: true, ...result } };
  }

  return {
    getForProject,
    handleRequest,
    clearCache: () => cache.clear(),
  };
}
