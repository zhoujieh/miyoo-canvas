// @ts-check
import { CORE_CREDENTIAL_KEY_TOKENS } from './redaction.mjs';

export const FEEDBACK_REPO = 'zhoujieh/miyoo-canvas';
export const FEEDBACK_NEW_ISSUE_BASE = `https://github.com/${FEEDBACK_REPO}/issues/new`;
const MAX_ISSUE_URL_LENGTH = 7200;

export const FEEDBACK_CATEGORY_META = Object.freeze({
  bug: { prefix: '[Bug]', label: 'bug', display: '缺陷 / Bug' },
  feature: { prefix: '[Feature]', label: 'enhancement', display: '功能建议' },
  ux: { prefix: '[UX]', label: 'feedback', display: '交互体验' },
  docs: { prefix: '[Docs]', label: 'documentation', display: '文档问题' },
  performance: { prefix: '[Perf]', label: 'feedback', display: '性能问题' },
  other: { prefix: '[Feedback]', label: 'feedback', display: '其他反馈' },
});

const SENSITIVE_KEY_TOKENS = new Set([
  ...CORE_CREDENTIAL_KEY_TOKENS,
  'secrets', 'tokens', 'auth', 'cookies', 'sid', 'account', 'username',
]);

const SENSITIVE_KEY_PAIRS = new Set([
  'api_key', 'private_key', 'set_cookie', 'session_id',
  'user_name', 'login_id', 'access_key', 'secret_key',
  'client_key', 'auth_key', 'signing_key', 'encryption_key',
]);

const SENSITIVE_KEY_SUBSTRING_RE =
  /(?:password|passwd|passphrase|secret|token|authorization|cookie|apikey|privatekey|credential|bearer|jwt)/;

const ALREADY_REDACTED_RE = /^["']?\[REDACTED_[A-Z_]+\]["']?$/;

/**
 * @param {unknown} key
 * @returns {boolean}
 */
export function isFeedbackSensitiveKey(key) {
  if (typeof key !== 'string' || !key) return false;
  const tokens = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  for (let i = 0; i < tokens.length; i += 1) {
    if (SENSITIVE_KEY_TOKENS.has(tokens[i])) return true;
    if (i + 1 < tokens.length && SENSITIVE_KEY_PAIRS.has(`${tokens[i]}_${tokens[i + 1]}`)) return true;
  }
  const compact = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return SENSITIVE_KEY_SUBSTRING_RE.test(compact);
}

/** @param {string} match */
function trimTrailingUnbalancedClosers(match) {
  let end = match.length;
  while (end > 0) {
    const ch = match[end - 1];
    if (ch === ')' || ch === ']') {
      const open = ch === ')' ? '(' : '[';
      let balance = 0;
      for (let i = 0; i < end; i += 1) {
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

/** @param {any} tracker @param {string} category */
function recordRedaction(tracker, category) {
  if (!tracker) return;
  tracker.count += 1;
  tracker.categories.add(category);
}

/** @param {string} key */
function isCookieKey(key) {
  return /(?:cookie)/i.test(key);
}

/** @param {string} key */
function isAuthHeaderKey(key) {
  return /^authorization$|^x-api-key$|^api-key$/i.test(key);
}

/**
 * @param {any} value
 * @param {any} tracker
 * @param {number} depth
 * @returns {any}
 */
function redactJsonValue(value, tracker, depth) {
  if (typeof value === 'string') return redactSensitiveText(value, tracker, depth + 1);
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((/** @type {any} */ item) => {
      const updated = redactJsonValue(item, tracker, depth);
      if (updated !== item) changed = true;
      return updated;
    });
    return changed ? next : value;
  }
  if (value && typeof value === 'object') {
    let changed = false;
    /** @type {Record<string, any>} */
    const next = {};
    for (const [key, entry] of Object.entries(value)) {
      if (isFeedbackSensitiveKey(key)) {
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

/** @param {string} text @param {number} start */
function findBalancedJsonEnd(text, start) {
  const stack = [];
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') {
      stack.push(ch === '{' ? '}' : ']');
      if (stack.length > 32) return -1;
    } else if (ch === '}' || ch === ']') {
      if (!stack.length || stack.pop() !== ch) return -1;
      if (!stack.length) return i;
    }
  }
  return -1;
}

/** @param {string} text @param {any} tracker @param {number} depth */
function redactEmbeddedJson(text, tracker, depth) {
  let result = '';
  let cursor = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch !== '{' && ch !== '[') continue;
    const end = findBalancedJsonEnd(text, i);
    if (end < 0) continue;
    const slice = text.slice(i, end + 1);
    let parsed;
    try { parsed = JSON.parse(slice); } catch { continue; }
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
    replace: (/** @type {string} */ match, /** @type {string} */ prefix) => (ALREADY_REDACTED_RE.test(match.slice(prefix.length).trim()) ? match : `${prefix}[REDACTED_AUTH]`),
  },
  {
    category: 'auth-header',
    re: /((?:["']?)\b(?:x-api-key|api-key|x-auth-token|x-access-token|x-csrf-token|x-session-token)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;"'\r\n]+)/gi,
    replace: (/** @type {string} */ match, /** @type {string} */ prefix) => (ALREADY_REDACTED_RE.test(match.slice(prefix.length).trim()) ? match : `${prefix}[REDACTED_AUTH]`),
  },
  {
    category: 'bearer-token',
    re: /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi,
    replace: (/** @type {string} */ _, /** @type {string} */ scheme) => `${scheme} [REDACTED_AUTH]`,
  },
  {
    category: 'cookie',
    re: /((?:["']?)\b(?:set-cookie|cookie)["']?\s*[:=]\s*)(?:\[[^\]\[]{0,2000}\]|"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n]+)/gi,
    replace: (/** @type {string} */ match, /** @type {string} */ prefix) => (ALREADY_REDACTED_RE.test(match.slice(prefix.length).trim()) ? match : `${prefix}[REDACTED_COOKIE]`),
  },
  {
    category: 'token-prefix',
    re: /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16})\b/g,
    replace: () => '[REDACTED_TOKEN]',
  },
  {
    category: 'url-credentials',
    re: /(https?:\/\/)([^/\s@:]+):([^/\s@]+)@/gi,
    replace: (/** @type {string} */ _, /** @type {string} */ scheme) => `${scheme}[REDACTED_CREDENTIALS]@`,
  },
  {
    category: 'url-secret-param',
    re: /([?&])([A-Za-z0-9_.-]{1,64})=([^&\s#"'`]+)/g,
    replace: (/** @type {string} */ match, /** @type {string} */ sep, /** @type {string} */ key, /** @type {string} */ val) => {
      if (!isFeedbackSensitiveKey(key) || ALREADY_REDACTED_RE.test(val)) return match;
      return `${sep}${key}=[REDACTED_SECRET]`;
    },
  },
  {
    category: 'kv-secret',
    re: /((?:["']?)([A-Za-z][A-Za-z0-9_.-]{1,63})["']?\s*[:=]\s*)(\[[^\]\[]{0,2000}\]|"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&"'\r\n]+)/g,
    replace: (/** @type {string} */ match, /** @type {string} */ prefix, /** @type {string} */ key, /** @type {string} */ val) => {
      if (!isFeedbackSensitiveKey(key) || ALREADY_REDACTED_RE.test(val.trim())) return match;
      const placeholder = isCookieKey(key) ? '[REDACTED_COOKIE]' : '[REDACTED_SECRET]';
      return `${prefix}${placeholder}`;
    },
  },
  {
    category: 'file-url-path',
    re: /file:\/\/\/(?:Users|home|root|private\/var\/folders|var\/folders|[A-Za-z]:)(?:\/[^\s"'`<>|{};,\r\n/]+(?: [^\s"'`<>|{};,\r\n/]+){0,3}(?=\/)|\/[^\s"'`<>|{};,\r\n/]+)*/gi,
    replace: (/** @type {string} */ match) => {
      const [, trailing] = trimTrailingUnbalancedClosers(match);
      return `file://<LOCAL_PATH>${trailing}`;
    },
  },
  {
    category: 'unix-path',
    re: /(["'`])(\/(?:Users|home|root|private\/var\/folders|var\/folders)\/[^"'`\r\n]+)\1/g,
    replace: (/** @type {string} */ _, /** @type {string} */ quote) => `${quote}<LOCAL_PATH>${quote}`,
  },
  {
    category: 'unix-path',
    re: /\/(?:Users|home|root|private\/var\/folders|var\/folders)(?:\/[^\s"'`<>|{};,\r\n/]+(?: [^\s"'`<>|{};,\r\n/]+){0,3}(?=\/)|\/[^\s"'`<>|{};,\r\n/]+)+/g,
    replace: (/** @type {string} */ match) => {
      const [, trailing] = trimTrailingUnbalancedClosers(match);
      return `<LOCAL_PATH>${trailing}`;
    },
  },
  {
    category: 'windows-path',
    re: /(["'`])([A-Za-z]:\\(?:Users|Documents and Settings|ProgramData|AppData|[^\\"'`\r\n]+)\\[^"'`\r\n]+)\1/gi,
    replace: (/** @type {string} */ _, /** @type {string} */ quote) => `${quote}<LOCAL_PATH>${quote}`,
  },
  {
    category: 'windows-path',
    re: /\b[A-Za-z]:\\(?:Users|Documents and Settings|ProgramData|AppData|[^\s"'`<>|{};,\r\n\\]+)(?:\\[^\s"'`<>|{};,\r\n\\]+(?: [^\s"'`<>|{};,\r\n\\]+){0,3}(?=\\)|\\[^\s"'`<>|{};,\r\n\\]+)*/gi,
    replace: (/** @type {string} */ match) => {
      const [, trailing] = trimTrailingUnbalancedClosers(match);
      return `<LOCAL_PATH>${trailing}`;
    },
  },
  {
    category: 'windows-slash-path',
    re: /\b[A-Za-z]:\/(?:Users|AppData|ProgramData)(?:\/[^\s"'`<>|{};,\r\n/]+(?: [^\s"'`<>|{};,\r\n/]+){0,3}(?=\/)|\/[^\s"'`<>|{};,\r\n/]+)+/gi,
    replace: (/** @type {string} */ match) => {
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
    replace: (/** @type {string} */ match) => (/(?:^|\.)miyoo\.localhost(?::\d+)?$/i.test(match) ? match : '<PRIVATE_HOST>'),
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
 * @param {unknown} input
 * @param {any} [tracker]
 * @param {number} [depth]
 * @returns {string}
 */
export function redactSensitiveText(input, tracker = null, depth = 0) {
  if (typeof input !== 'string' || !input) return '';
  if (depth > 4) return input;
  let text = redactEmbeddedJson(input, tracker, depth);
  for (const rule of REDACTION_RULES) {
    text = text.replace(rule.re, (...args) => {
      const original = args[0];
      const replaced = /** @type {(...a: any[]) => string} */ (rule.replace)(...args);
      if (tracker && replaced !== original) {
        tracker.count += 1;
        tracker.categories.add(rule.category);
      }
      return replaced;
    });
  }
  return text;
}

/** @param {any} container */
export function summarizeContainerForFeedback(container) {
  if (!container || typeof container !== 'object') return null;
  return {
    kind: container.kind === 'app' ? 'app' : 'browser',
    ...(typeof container.defaults?.clientType === 'string' && { clientType: container.defaults.clientType }),
    ...(typeof container.clientType === 'string' && { clientType: container.clientType }),
  };
}

/** @param {{ canvasVersion: string, nodeVersion: string, platform: string, serverRunning: boolean, port: number, boardCount: number | null, rawServices?: any[], rawDiagnostics?: any[], tracker?: any }} params */
export function buildSanitizedDiagnosticsSummary({
  canvasVersion, nodeVersion, platform, serverRunning, port, boardCount, rawServices = [], rawDiagnostics = [], tracker = null,
}) {
  const services = rawServices.slice(0, 12).map((/** @type {any} */ svc) => ({
    id: typeof svc?.id === 'string' ? svc.id : 'unknown',
    proxy: svc?.proxy !== false,
    container: summarizeContainerForFeedback(svc?.container),
    ...(svc?.themeVia ? { themeVia: svc.themeVia } : {}),
  }));
  const recentErrors = rawDiagnostics
    .filter((/** @type {any} */ item) => item && (item.level === 'error' || item.level === 'warning'))
    .slice(0, 10)
    .map((/** @type {any} */ item) => ({
      level: item.level,
      code: typeof item.code === 'string' ? item.code : 'UNKNOWN',
      path: redactSensitiveText(String(item.path ?? '/'), tracker),
      message: redactSensitiveText(String(item.message ?? ''), tracker),
    }));
  return {
    canvasVersion, nodeVersion, platform, serverRunning, port,
    boardCount, serviceCount: services.length, services, recentErrors,
  };
}

/** @param {any} diag */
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

/** @param {{ issueTitle: string, markdown: string, labels: string[] }} params */
function buildIssueUrl({ issueTitle, markdown, labels }) {
  /** @param {string} bodyText */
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

/** @param {{ args: Record<string, any>, tracker?: any }} params */
export function validateAndRedactFeedbackArgs({ args, tracker = { count: 0, categories: new Set() } }) {
  const meta = /** @type {Record<string, { prefix: string, label: string, display: string }>} */ (FEEDBACK_CATEGORY_META)[args?.category];
  if (!meta) {
    throw Object.assign(new Error(`不支持的问题类型：${String(args?.category ?? '')}`), { status: 400 });
  }
  for (const [field, labelText] of [
    ['title', '标题'],
    ['steps', '触发步骤'],
    ['expected', '预期表现'],
    ['actual', '实际表现'],
  ]) {
    if (typeof args[field] !== 'string' || !args[field].trim()) {
      throw Object.assign(new Error(`必填字段 ${field}（${labelText}）不能为空`), { status: 400 });
    }
  }
  return {
    meta,
    tracker,
    cleanTitle: redactSensitiveText(args.title.trim(), tracker),
    cleanSteps: redactSensitiveText(args.steps.trim(), tracker),
    cleanExpected: redactSensitiveText(args.expected.trim(), tracker),
    cleanActual: redactSensitiveText(args.actual.trim(), tracker),
    cleanNotes: typeof args.notes === 'string' && args.notes.trim()
      ? redactSensitiveText(args.notes.trim(), tracker)
      : null,
  };
}

/**
 * @param {{ args: Record<string, any>, prepared?: ReturnType<typeof validateAndRedactFeedbackArgs>, diagnostics?: any }} params
 */
export function buildFeedbackReportPayload({ args, prepared, diagnostics = null }) {
  const { meta, tracker, cleanTitle, cleanSteps, cleanExpected, cleanActual, cleanNotes } = prepared ?? validateAndRedactFeedbackArgs({ args });
  const issueTitle = `${meta.prefix} ${cleanTitle}`;
  const sections = [
    `## 问题类型\n\n${meta.display}（\`${args.category}\`）`,
    `## 触发步骤\n\n${cleanSteps}`,
    `## 预期表现\n\n${cleanExpected}`,
    `## 实际表现\n\n${cleanActual}`,
  ];
  if (cleanNotes) sections.push(`## 补充信息\n\n${cleanNotes}`);
  if (diagnostics) sections.push(`## 运行态诊断（已自动脱敏）\n\n${formatDiagnosticsMarkdown(diagnostics)}`);
  const markdown = sections.join('\n\n') + '\n';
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
