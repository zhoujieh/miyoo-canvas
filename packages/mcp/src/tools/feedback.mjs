import path from 'node:path';
import { read } from '@miyoo/schema';
import { fetchServerStatus, localRequest, samePath } from '../../../server/src/control.mjs';
import { projectIdFor, resolveProjectLocation } from '../../../server/src/project-location.mjs';
import { RUNTIME_VERSION } from '../../../server/src/version.mjs';
import { boolean, enumeration, isSensitiveKey, resolveEffectiveProfileDir, tool } from './common.mjs';

export const FEEDBACK_REPO = 'zhoujieh/miyoo-ux-canvas';
export const FEEDBACK_NEW_ISSUE_BASE = `https://github.com/${FEEDBACK_REPO}/issues/new`;
const MAX_ISSUE_URL_LENGTH = 7200;

const CATEGORY_META = {
  bug: { prefix: '[Bug]', label: 'bug', display: '缺陷 / Bug' },
  feature: { prefix: '[Feature]', label: 'enhancement', display: '功能建议' },
  ux: { prefix: '[UX]', label: 'feedback', display: '交互体验' },
  docs: { prefix: '[Docs]', label: 'documentation', display: '文档问题' },
  performance: { prefix: '[Perf]', label: 'feedback', display: '性能问题' },
  other: { prefix: '[Feedback]', label: 'feedback', display: '其他反馈' },
};

export const feedbackTools = [
  tool(
    'miyoo_report_feedback',
    '生成脱敏后的 MiYoo ux Canvas 通用问题反馈 Markdown 正文与 GitHub Issue 预填新建链接（指向 zhoujieh/miyoo-ux-canvas，默认进入 Backlog、绝不打 ready 标签，不依赖 gh 登录态且不修改业务仓库）。',
    {
      category: {
        ...enumeration('bug', 'feature', 'ux', 'docs', 'performance', 'other'),
        description: '问题类型：bug / feature / ux / docs / performance / other。',
      },
      title: {
        type: 'string',
        minLength: 4,
        maxLength: 120,
        description: '问题简述标题（4–120 字）。',
      },
      steps: {
        type: 'string',
        minLength: 4,
        maxLength: 2000,
        description: '触发步骤或复现路径。',
      },
      expected: {
        type: 'string',
        minLength: 2,
        maxLength: 1000,
        description: '预期表现。',
      },
      actual: {
        type: 'string',
        minLength: 2,
        maxLength: 1000,
        description: '实际表现。',
      },
      notes: {
        type: 'string',
        maxLength: 2000,
        description: '可选补充信息（如脱敏前的报错片段，工具会自动脱敏）。',
      },
      includeDiagnostics: {
        ...boolean,
        description: '是否自动附带脱敏后的本机画布运行态诊断摘要（默认 true）。',
      },
    },
    ['category', 'title', 'steps', 'expected', 'actual'],
  ),
];

const ALREADY_REDACTED_RE = /^["']?\[REDACTED_[A-Z_]+\]["']?$/;

function trimTrailingUnbalancedClosers(match) {
  let end = match.length;
  while (end > 0) {
    const ch = match[end - 1];
    if (ch === ')' || ch === ']') {
      const open = ch === ')' ? '(' : '[';
      let balance = 0;
      for (let i = 0; i < end; i++) {
        if (match[i] === open) balance += 1;
        else if (match[i] === ch) balance -= 1;
      }
      if (balance < 0) {
        end -= 1;
        continue;
      }
    }
    break;
  }
  return [match.slice(0, end), match.slice(end)];
}

function recordRedaction(tracker, category) {
  if (!tracker) return;
  tracker.count += 1;
  tracker.categories.add(category);
}

function isCookieKey(key) {
  return /(?:cookie)/i.test(key);
}

function isAuthHeaderKey(key) {
  return /^authorization$|^x-api-key$|^api-key$/i.test(key);
}

function redactJsonValue(value, tracker, depth) {
  if (typeof value === 'string') {
    return redactSensitiveText(value, tracker, depth + 1);
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map(item => {
      const updated = redactJsonValue(item, tracker, depth);
      if (updated !== item) changed = true;
      return updated;
    });
    return changed ? next : value;
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const next = {};
    for (const [key, entry] of Object.entries(value)) {
      if (isSensitiveKey(key)) {
        changed = true;
        if (isCookieKey(key)) {
          recordRedaction(tracker, 'cookie');
          next[key] = Array.isArray(entry) ? ['[REDACTED_COOKIE]'] : '[REDACTED_COOKIE]';
        } else if (isAuthHeaderKey(key)) {
          recordRedaction(tracker, 'auth-header');
          next[key] = '[REDACTED_AUTH]';
        } else {
          recordRedaction(tracker, 'json-secret');
          next[key] = '[REDACTED_SECRET]';
        }
      } else {
        const updated = redactJsonValue(entry, tracker, depth);
        if (updated !== entry) changed = true;
        next[key] = updated;
      }
    }
    return changed ? next : value;
  }
  return value;
}

function findBalancedJsonEnd(text, start) {
  const stack = [];
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{' || ch === '[') {
      stack.push(ch === '{' ? '}' : ']');
      if (stack.length > 32) return -1;
    } else if (ch === '}' || ch === ']') {
      if (!stack.length || stack.pop() !== ch) return -1;
      if (!stack.length) return i;
    }
  }
  return -1;
}

function redactEmbeddedJson(text, tracker, depth) {
  let result = '';
  let cursor = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== '{' && ch !== '[') continue;
    const end = findBalancedJsonEnd(text, i);
    if (end < 0) continue;
    const slice = text.slice(i, end + 1);
    let parsed;
    try {
      parsed = JSON.parse(slice);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    if (slice.length >= 240 && ch === '{') {
      recordRedaction(tracker, 'large-json-payload');
      result += text.slice(cursor, i) + '[REDACTED_PAYLOAD]';
      cursor = end + 1;
      i = end;
      continue;
    }
    const redacted = redactJsonValue(parsed, tracker, depth);
    if (redacted !== parsed) {
      result += text.slice(cursor, i) + JSON.stringify(redacted);
      cursor = end + 1;
    }
    i = end;
  }
  return cursor === 0 ? text : result + text.slice(cursor);
}

const REDACTION_RULES = [
  {
    category: 'private-key',
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => '[REDACTED_PRIVATE_KEY]',
  },
  {
    category: 'data-uri',
    re: /data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{32,}/gi,
    replace: () => '[REDACTED_DATA_URI]',
  },
  {
    category: 'jwt',
    re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replace: () => '[REDACTED_JWT]',
  },
  {
    category: 'auth-header',
    re: /((?:["']?)\bauthorization["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|(?:(?:bearer|basic|token|digest)\s+)?[^\s,;"'\r\n]+)/gi,
    replace: (match, prefix) => (ALREADY_REDACTED_RE.test(match.slice(prefix.length).trim()) ? match : `${prefix}[REDACTED_AUTH]`),
  },
  {
    category: 'auth-header',
    re: /((?:["']?)\b(?:x-api-key|api-key|x-auth-token|x-access-token|x-csrf-token|x-session-token)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;"'\r\n]+)/gi,
    replace: (match, prefix) => (ALREADY_REDACTED_RE.test(match.slice(prefix.length).trim()) ? match : `${prefix}[REDACTED_AUTH]`),
  },
  {
    category: 'bearer-token',
    re: /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi,
    replace: (_, scheme) => `${scheme} [REDACTED_AUTH]`,
  },
  {
    category: 'cookie',
    re: /((?:["']?)\b(?:set-cookie|cookie)["']?\s*[:=]\s*)(?:\[[^\]\[]{0,2000}\]|"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n]+)/gi,
    replace: (match, prefix) => (ALREADY_REDACTED_RE.test(match.slice(prefix.length).trim()) ? match : `${prefix}[REDACTED_COOKIE]`),
  },
  {
    category: 'token-prefix',
    re: /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16})\b/g,
    replace: () => '[REDACTED_TOKEN]',
  },
  {
    category: 'url-credentials',
    re: /(https?:\/\/)([^/\s@:]+):([^/\s@]+)@/gi,
    replace: (_, scheme) => `${scheme}[REDACTED_CREDENTIALS]@`,
  },
  {
    category: 'url-secret-param',
    re: /([?&])([A-Za-z0-9_.-]{1,64})=([^&\s#"'`]+)/g,
    replace: (match, sep, key, val) => {
      if (!isSensitiveKey(key) || ALREADY_REDACTED_RE.test(val)) return match;
      return `${sep}${key}=[REDACTED_SECRET]`;
    },
  },
  {
    category: 'kv-secret',
    re: /((?:["']?)([A-Za-z][A-Za-z0-9_.-]{1,63})["']?\s*[:=]\s*)(\[[^\]\[]{0,2000}\]|"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&"'\r\n]+)/g,
    replace: (match, prefix, key, val) => {
      if (!isSensitiveKey(key) || ALREADY_REDACTED_RE.test(val.trim())) return match;
      const placeholder = isCookieKey(key) ? '[REDACTED_COOKIE]' : '[REDACTED_SECRET]';
      return `${prefix}${placeholder}`;
    },
  },
  {
    category: 'file-url-path',
    re: /file:\/\/\/(?:Users|home|root|private\/var\/folders|var\/folders|[A-Za-z]:)(?:\/[^\s"'`<>|{};,\r\n/]+(?: [^\s"'`<>|{};,\r\n/]+){0,3}(?=\/)|\/[^\s"'`<>|{};,\r\n/]+)*/gi,
    replace: match => {
      const [, trailing] = trimTrailingUnbalancedClosers(match);
      return `file://<LOCAL_PATH>${trailing}`;
    },
  },
  {
    category: 'unix-path',
    re: /(["'`])(\/(?:Users|home|root|private\/var\/folders|var\/folders)\/[^"'`\r\n]+)\1/g,
    replace: (_, quote) => `${quote}<LOCAL_PATH>${quote}`,
  },
  {
    category: 'unix-path',
    re: /\/(?:Users|home|root|private\/var\/folders|var\/folders)(?:\/[^\s"'`<>|{};,\r\n/]+(?: [^\s"'`<>|{};,\r\n/]+){0,3}(?=\/)|\/[^\s"'`<>|{};,\r\n/]+)+/g,
    replace: match => {
      const [, trailing] = trimTrailingUnbalancedClosers(match);
      return `<LOCAL_PATH>${trailing}`;
    },
  },
  {
    category: 'windows-path',
    re: /(["'`])([A-Za-z]:\\(?:Users|Documents and Settings|ProgramData|AppData|[^\\"'`\r\n]+)\\[^"'`\r\n]+)\1/gi,
    replace: (_, quote) => `${quote}<LOCAL_PATH>${quote}`,
  },
  {
    category: 'windows-path',
    re: /\b[A-Za-z]:\\(?:Users|Documents and Settings|ProgramData|AppData|[^\s"'`<>|{};,\r\n\\]+)(?:\\[^\s"'`<>|{};,\r\n\\]+(?: [^\s"'`<>|{};,\r\n\\]+){0,3}(?=\\)|\\[^\s"'`<>|{};,\r\n\\]+)*/gi,
    replace: match => {
      const [, trailing] = trimTrailingUnbalancedClosers(match);
      return `<LOCAL_PATH>${trailing}`;
    },
  },
  {
    category: 'windows-slash-path',
    re: /\b[A-Za-z]:\/(?:Users|AppData|ProgramData)(?:\/[^\s"'`<>|{};,\r\n/]+(?: [^\s"'`<>|{};,\r\n/]+){0,3}(?=\/)|\/[^\s"'`<>|{};,\r\n/]+)+/gi,
    replace: match => {
      const [, trailing] = trimTrailingUnbalancedClosers(match);
      return `<LOCAL_PATH>${trailing}`;
    },
  },
  {
    category: 'private-ip',
    re: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})(?::\d{1,5})?\b/g,
    replace: () => '<PRIVATE_HOST>',
  },
  {
    category: 'intranet-domain',
    re: /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:internal|local|lan|corp|intranet|intra|office|home\.arpa)\b(?::\d{1,5})?/gi,
    replace: match => (/(?:^|\.)miyoo\.localhost(?::\d+)?$/i.test(match) ? match : '<PRIVATE_HOST>'),
  },
  {
    category: 'email',
    re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    replace: () => '[REDACTED_EMAIL]',
  },
  {
    category: 'large-json-payload',
    re: /\{[^{}\r\n]{240,}\}/g,
    replace: () => '[REDACTED_PAYLOAD]',
  },
];

/**
 * Strictly redact credentials, tokens, cookies, local user paths, private domains/IPs, and business payloads.
 */
export function redactSensitiveText(input, tracker = null, depth = 0) {
  if (typeof input !== 'string' || !input) return '';
  if (depth > 4) return input;
  let text = redactEmbeddedJson(input, tracker, depth);
  for (const rule of REDACTION_RULES) {
    text = text.replace(rule.re, (...args) => {
      const original = args[0];
      const replaced = rule.replace(...args);
      if (tracker && replaced !== original) {
        tracker.count += 1;
        tracker.categories.add(rule.category);
      }
      return replaced;
    });
  }
  return text;
}

function summarizeContainer(container) {
  if (!container || typeof container !== 'object') return null;
  return {
    kind: container.kind === 'app' ? 'app' : 'browser',
    ...(typeof container.defaults?.clientType === 'string' && { clientType: container.defaults.clientType }),
    ...(typeof container.clientType === 'string' && { clientType: container.clientType }),
  };
}

async function collectSanitizedDiagnostics({ project, origin, profile, miyooHomeDir, tracker }) {
  const port = Number(origin?.port || 47631);
  const rootStatus = origin?.href ? await fetchServerStatus(origin.href).catch(() => null) : null;

  let projectReal = null;
  let projectId = null;
  let localProfile = null;
  if (project) {
    try {
      const location = await resolveProjectLocation(project);
      projectReal = location.root;
      projectId = projectIdFor(projectReal);
      const profileDir = resolveEffectiveProfileDir(projectReal, profile, miyooHomeDir);
      localProfile = (await read(path.join(profileDir, 'profile.json'))).data;
    } catch { /* 本机 profile 可能尚未创建。 */ }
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
      const res = await localRequest(origin.href, `/${matchedSlug}/api/status`, { timeoutMs: 1500 }).catch(() => null);
      const payload = res?.status === 200 && res.json?.ok ? res.json : null;
      if (payload && (payload.projectId === projectId || (payload.projectDir && await samePath(payload.projectDir, projectReal)))) {
        projectStatus = payload;
      }
    }
  }

  const rawServices = Array.isArray(projectStatus?.services) && projectStatus.services.length
    ? projectStatus.services
    : (Array.isArray(localProfile?.services) ? localProfile.services : []);

  const services = rawServices.slice(0, 12).map(svc => ({
    id: typeof svc?.id === 'string' ? svc.id : 'unknown',
    proxy: svc?.proxy !== false,
    container: summarizeContainer(svc?.container),
    ...(svc?.themeVia ? { themeVia: svc.themeVia } : {}),
  }));

  const rawDiagnostics = Array.isArray(projectStatus?.diagnostics) ? projectStatus.diagnostics : [];
  const recentErrors = rawDiagnostics
    .filter(item => item && (item.level === 'error' || item.level === 'warning'))
    .slice(0, 10)
    .map(item => ({
      level: item.level,
      code: typeof item.code === 'string' ? item.code : 'UNKNOWN',
      path: redactSensitiveText(String(item.path ?? '/'), tracker),
      message: redactSensitiveText(String(item.message ?? ''), tracker),
    }));

  return {
    canvasVersion: rootStatus?.version ?? RUNTIME_VERSION,
    nodeVersion: process.version,
    platform: `${process.platform}/${process.arch}`,
    serverRunning: Boolean(rootStatus?.ok),
    port: rootStatus?.port ?? port,
    boardCount: typeof projectStatus?.boardCount === 'number' ? projectStatus.boardCount : null,
    serviceCount: services.length,
    services,
    recentErrors,
  };
}

function formatDiagnosticsMarkdown(diag) {
  const lines = [
    `- MiYoo 版本：\`${diag.canvasVersion}\``,
    `- 运行环境：Node \`${diag.nodeVersion}\` / \`${diag.platform}\``,
    `- 画布服务：${diag.serverRunning ? '运行中' : '未运行'}（端口 \`${diag.port}\`${diag.boardCount !== null ? `，画板数 \`${diag.boardCount}\`` : ''}）`,
    `- 服务与容器摘要：共 \`${diag.serviceCount}\` 个服务`,
  ];
  for (const svc of diag.services) {
    const containerDesc = svc.container
      ? `${svc.container.kind}${svc.container.clientType ? `/${svc.container.clientType}` : ''}`
      : 'default';
    lines.push(`  - \`${svc.id}\`（proxy: \`${svc.proxy}\`, container: \`${containerDesc}\`${svc.themeVia ? `, themeVia: \`${svc.themeVia}\`` : ''}）`);
  }
  if (diag.recentErrors.length) {
    lines.push('- 近期诊断（已脱敏）：');
    for (const err of diag.recentErrors) {
      lines.push(`  - [${err.level}] \`${err.code}\` \`${err.path}\`: ${err.message}`);
    }
  } else {
    lines.push('- 近期诊断：无错误或告警');
  }
  return lines.join('\n');
}

function buildIssueUrl({ issueTitle, markdown, labels }) {
  const build = bodyText => {
    const params = new URLSearchParams();
    params.set('title', issueTitle);
    params.set('body', bodyText);
    if (labels.length) params.set('labels', labels.join(','));
    return `${FEEDBACK_NEW_ISSUE_BASE}?${params.toString()}`;
  };

  const fullUrl = build(markdown);
  if (fullUrl.length <= MAX_ISSUE_URL_LENGTH) {
    return { issueUrl: fullUrl, urlBodyTruncated: false };
  }

  const notice = '\n\n> 注：由于 URL 长度限制，预填正文已截断，请复制工具返回的完整 Markdown 补充。';
  let lo = 200;
  let hi = markdown.length;
  let best = build(markdown.slice(0, lo) + notice);
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = build(markdown.slice(0, mid) + notice);
    if (candidate.length <= MAX_ISSUE_URL_LENGTH) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return { issueUrl: best, urlBodyTruncated: true };
}

export async function reportFeedback({ project, origin, profile, miyooHomeDir, args }) {
  const meta = CATEGORY_META[args.category];
  if (!meta) {
    throw new Error(`不支持的问题类型：${String(args.category ?? '')}`);
  }
  for (const [field, labelText] of [
    ['title', '标题'],
    ['steps', '触发步骤'],
    ['expected', '预期表现'],
    ['actual', '实际表现'],
  ]) {
    if (typeof args[field] !== 'string' || !args[field].trim()) {
      throw new Error(`必填字段 ${field}（${labelText}）不能为空`);
    }
  }

  const tracker = { count: 0, categories: new Set() };
  const cleanTitle = redactSensitiveText(args.title.trim(), tracker);
  const cleanSteps = redactSensitiveText(args.steps.trim(), tracker);
  const cleanExpected = redactSensitiveText(args.expected.trim(), tracker);
  const cleanActual = redactSensitiveText(args.actual.trim(), tracker);
  const cleanNotes = typeof args.notes === 'string' && args.notes.trim()
    ? redactSensitiveText(args.notes.trim(), tracker)
    : null;

  const includeDiagnostics = args.includeDiagnostics !== false;
  const diagnostics = includeDiagnostics
    ? await collectSanitizedDiagnostics({ project, origin, profile, miyooHomeDir, tracker })
    : null;

  const issueTitle = `${meta.prefix} ${cleanTitle}`;
  const sections = [
    `## 问题类型\n\n${meta.display}（\`${args.category}\`）`,
    `## 触发步骤\n\n${cleanSteps}`,
    `## 预期表现\n\n${cleanExpected}`,
    `## 实际表现\n\n${cleanActual}`,
  ];
  if (cleanNotes) {
    sections.push(`## 补充信息\n\n${cleanNotes}`);
  }
  if (diagnostics) {
    sections.push(`## 运行态诊断（已自动脱敏）\n\n${formatDiagnosticsMarkdown(diagnostics)}`);
  }
  const markdown = sections.join('\n\n') + '\n';

  // 默认导向 Backlog，绝不自动打 ready 标签。
  const labels = [meta.label].filter(l => l && l.toLowerCase() !== 'ready');
  const { issueUrl, urlBodyTruncated } = buildIssueUrl({ issueTitle, markdown, labels });

  return {
    ok: true,
    repository: FEEDBACK_REPO,
    issueUrl,
    urlBodyTruncated,
    labels,
    title: issueTitle,
    markdown,
    ...(diagnostics ? { diagnostics } : {}),
    redaction: {
      applied: true,
      redactedCount: tracker.count,
      categories: [...tracker.categories].sort(),
    },
    nextStep: '请先复核上方已脱敏的 Markdown 反馈内容，确认无私有业务信息后，直接打开 issueUrl 在 GitHub 页面提交反馈（默认进入 Backlog，不会自动打 ready 标签）。',
  };
}

/** Dispatch general feedback reporting MCP tools. */
export async function handleFeedbackTool(toolName, args, ctx) {
  if (toolName === 'miyoo_report_feedback') {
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
