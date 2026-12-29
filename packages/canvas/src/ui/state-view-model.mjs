// @ts-check
const SECRET_VALUE_RE = /((?:cookie|set-cookie|authorization|proxy-authorization|x-miyoo-page-token|api[-_]?key|access[-_]?token|refresh[-_]?token|secret|password|token)\s*[:=]\s*)([^\s;,&"']+)/gi;
const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;

export const STATE_VIEW_COPY = /** @type {Record<string, any>} */ (Object.freeze({
  'upstream-down': Object.freeze({
    icon: 'Cloud',
    title: '服务还没有启动',
    description: '请先启动对应本地开发服务，或复制错误信息给 AI 排查',
    publicDescription: '服务暂时不可用，请稍后刷新页面',
    actions: Object.freeze(['copy-ai']),
    publicActions: /** @type {readonly any[]} */ (Object.freeze([])),
  }),
  'page-load-failed': Object.freeze({
    icon: 'Globe',
    title: '页面暂时打不开',
    description: '可能是服务响应较慢或页面异常，可在新窗口查看或交给 AI 排查',
    publicDescription: '可能是服务响应较慢或页面异常，请稍后刷新页面',
    actions: Object.freeze(['copy-ai', 'open-external']),
    publicActions: /** @type {readonly any[]} */ (Object.freeze([])),
  }),
  'preview-offline': Object.freeze({
    icon: 'Layers',
    title: '该预览已关闭',
    description: '对应分支预览已结束，可重新启动预览或切回主服务',
    publicDescription: '对应预览已结束，请稍后刷新页面',
    actions: Object.freeze(['copy-ai']),
    publicActions: /** @type {readonly any[]} */ (Object.freeze([])),
  }),
  'image-failed': Object.freeze({
    icon: 'ImagePlus',
    title: '图片未能显示',
    description: '请确认图片文件存在且位于项目素材目录中',
    publicDescription: '图片暂时无法显示，请稍后刷新页面',
    actions: Object.freeze(['copy-ai']),
    publicActions: /** @type {readonly any[]} */ (Object.freeze([])),
  }),
  unconnected: Object.freeze({
    icon: 'Link2',
    title: '尚未绑定页面',
    description: '可在属性面板配置页面路径，或交给 AI 接入',
    publicDescription: '当前画板尚未绑定页面',
    actions: Object.freeze(['copy-ai']),
    publicActions: /** @type {readonly any[]} */ (Object.freeze([])),
  }),
  'canvas-open-failed': Object.freeze({
    icon: 'FolderOpen',
    title: '暂时无法打开画布',
    description: '请确认本地画布服务正常运行后重试',
    publicDescription: '暂时无法打开画布，请稍后重试',
    actions: Object.freeze(['reload', 'back-projects', 'copy-ai']),
    publicActions: Object.freeze(['reload']),
  }),
  'project-list-failed': Object.freeze({
    icon: 'FolderOpen',
    title: '暂时无法打开画布',
    description: '请确认本地画布服务正常运行后重试',
    publicDescription: '暂时无法读取项目列表，请稍后重试',
    actions: Object.freeze(['reload', 'back-projects', 'copy-ai']),
    publicActions: Object.freeze(['reload']),
  }),
}));

export function sanitizeDiagnosticText(/** @type {any} */ raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(BEARER_RE, '$1[REDACTED]')
    .replace(SECRET_VALUE_RE, '$1[REDACTED]')
    .replace(/\r?\n/g, ' ')
    .trim()
    .slice(0, 600);
}

export function resolveStateViewSpec(/** @type {any} */ kind, /** @type {any} */ { isPublicReview = false } = {}) {
  const entry = STATE_VIEW_COPY[kind] ?? STATE_VIEW_COPY['page-load-failed'];
  const allowedActions = isPublicReview ? entry.publicActions : entry.actions;
  return {
    kind: Object.hasOwn(STATE_VIEW_COPY, kind) ? kind : 'page-load-failed',
    icon: entry.icon,
    title: entry.title,
    description: isPublicReview ? entry.publicDescription : entry.description,
    showCopyAi: !isPublicReview && allowedActions.includes('copy-ai'),
    allowedActions,
  };
}

export function buildAiErrorPrompt(/** @type {any} */ {
  kind,
  project,
  scene,
  boardTitle,
  boardId,
  service,
  route,
  target,
  filePath,
  port,
  previewId,
  summary,
} = {}) {
  const spec = resolveStateViewSpec(kind, { isPublicReview: false });
  const lines = [`请帮我排查并修复 MiYoo 画布遇到的「${spec.title}」问题：`, ''];
  const push = (/** @type {any} */ label, /** @type {any} */ value) => {
    const clean = sanitizeDiagnosticText(value == null ? '' : String(value));
    if (clean) lines.push(`- ${label}：${clean}`);
  };
  push('错误场景', `${spec.title}（${spec.kind}）`);
  push('项目', project);
  push('场景', scene);
  push('画板', boardTitle && boardId ? `${boardTitle}（${boardId}）` : (boardTitle || boardId));
  push('服务名', service);
  push('预览 ID', previewId);
  push('目标地址', target);
  push('端口', port);
  push('路由', route);
  push('文件路径', filePath);
  push('错误摘要', summary);
  lines.push('');
  lines.push('请结合以上信息检查对应服务、配置、路由或素材文件，定位根因并给出修复方案（如需修改代码或重启服务请直接执行并验证）。');
  return lines.join('\n');
}

export function detectPublicReviewFromDocument(doc = typeof document === 'undefined' ? null : document) {
  const value = doc?.querySelector?.('meta[name="miyoo-server-mode"]')?.getAttribute?.('content');
  return value === 'public-review';
}

export async function copyTextWithFallback(/** @type {any} */ text, nav = typeof navigator === 'undefined' ? null : navigator, doc = typeof document === 'undefined' ? null : document) {
  const content = String(text ?? '');
  if (!content) return false;
  try {
    if (nav?.clipboard?.writeText) {
      await nav.clipboard.writeText(content);
      return true;
    }
  } catch {
    // 剪贴板 API 不可用或受限时回退至 execCommand。
  }
  if (!doc?.createElement || !doc?.body?.appendChild || typeof doc.execCommand !== 'function') return false;
  const textarea = doc.createElement('textarea');
  textarea.value = content;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';
  doc.body.appendChild(textarea);
  try {
    textarea.select();
    return Boolean(doc.execCommand('copy'));
  } catch {
    return false;
  } finally {
    textarea.remove?.();
  }
}
