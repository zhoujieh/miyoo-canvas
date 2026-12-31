// @ts-check
import { WORKSPACE_PANE_IDS, parsePaneThreadKey } from '@miyoo/schema/surface-model';
import { readComponentLibraryState, readLocalMount } from './component-library-store.mjs';

const MAX_CONTEXT_TEXT_CHARS = 2400;
const RUNNER_MODE_TEXT = Object.freeze({
  native: '端侧原生',
  miniapp: '小程序',
  h5: 'H5',
  tablet: '平板',
  pc: 'PC',
});

/** @param {string} raw @param {number} maxLen */
export function clipPaneText(raw, maxLen) {
  const text = String(raw ?? '').replace(/\u0000/g, '').trim();
  return text.length <= maxLen ? text : `${text.slice(0, maxLen - 1)}…`;
}

/**
 * 注入「多端体验」页实时上下文（当前端型、环境服务、页面路由、机型视口与原生目标）。
 * @param {string[]} headerLines
 * @param {Record<string, any> | null} env
 */
function appendRunnerPromptContext(headerLines, env) {
  headerLines[1] = '说明：本消息来自「多端体验」右侧实时对话，针对用户当前正在操作体验的真实端页面，请直接排查修复或回复用户（勿写入 canvas/changes.json 或画布大头针）';
  if (!env) return;
  const modeKey = typeof env.mode === 'string' ? clipPaneText(env.mode, 32) : '';
  const modeLabel = RUNNER_MODE_TEXT[/** @type {keyof typeof RUNNER_MODE_TEXT} */ (modeKey)] || modeKey;
  const nativePlatform = typeof env.nativePlatform === 'string' ? clipPaneText(env.nativePlatform, 32) : '';
  if (modeLabel) {
    headerLines.push(`当前体验端：${modeKey === 'native' && nativePlatform ? `${modeLabel} (${nativePlatform})` : modeLabel}`);
  }
  const entryLabel = typeof env.entryLabel === 'string' ? clipPaneText(env.entryLabel, 120) : '';
  const serviceId = typeof env.serviceId === 'string' ? clipPaneText(env.serviceId, 80) : '';
  if (entryLabel || serviceId) {
    headerLines.push(`当前应用环境：${[entryLabel, serviceId ? `(service: ${serviceId})` : ''].filter(Boolean).join(' ')}`);
  }
  const route = typeof env.route === 'string' ? clipPaneText(env.route, 240) : '';
  const startPath = typeof env.startPath === 'string' ? clipPaneText(env.startPath, 240) : '';
  if (route) headerLines.push(`当前页面路由：${route}`);
  if (startPath && startPath !== route) headerLines.push(`入口路径：${startPath}`);
  const deviceLabel = typeof env.deviceLabel === 'string' ? clipPaneText(env.deviceLabel, 80) : '';
  const vp = env.viewport && typeof env.viewport === 'object' ? env.viewport : null;
  const vpSize = vp && Number.isFinite(vp.width) && Number.isFinite(vp.height)
    ? `${Math.round(vp.width)}×${Math.round(vp.height)}${vp.orientation === 'landscape' ? ' 横屏' : ' 竖屏'}`
    : '';
  if (deviceLabel || vpSize) {
    headerLines.push(`当前机型与视口：${[deviceLabel, vpSize ? `(${vpSize})` : ''].filter(Boolean).join(' ')}`);
  }
  const nativeApp = env.nativeApp && typeof env.nativeApp === 'object' ? env.nativeApp : null;
  if (nativeApp) {
    const nativeParts = [
      typeof nativeApp.bundleId === 'string' && nativeApp.bundleId ? `bundleId=${clipPaneText(nativeApp.bundleId, 120)}` : '',
      typeof nativeApp.appId === 'string' && nativeApp.appId ? `appId=${clipPaneText(nativeApp.appId, 120)}` : '',
      typeof nativeApp.entryRoute === 'string' && nativeApp.entryRoute ? `entryRoute=${clipPaneText(nativeApp.entryRoute, 160)}` : '',
      typeof nativeApp.entryScheme === 'string' && nativeApp.entryScheme ? `entryScheme=${clipPaneText(nativeApp.entryScheme, 160)}` : '',
    ].filter(Boolean);
    if (nativeParts.length) headerLines.push(`端侧原生目标：${nativeParts.join(' · ')}`);
  }
  if (env.authState === 'logged-in') headerLines.push('当前登录态：已登录');
  else if (env.authState === 'login-required') headerLines.push('当前登录态：未登录（停留在登录页）');
}

/**
 * 注入「组件库」面板实时上下文与服务端安全解析的本地组件源码路径。
 * @param {{
 *   headerLines: string[],
 *   env: Record<string, unknown> | null,
 *   descDir: string | null,
 *   profileDir: string | null,
 *   miyooHomeDir: string | undefined,
 *   onWarning: ((scope: string, error: unknown) => void) | null,
 * }} ctx
 */
async function appendComponentLibraryPromptContext({ headerLines, env, descDir, profileDir, miyooHomeDir, onWarning }) {
  const view = typeof env?.view === 'string' ? clipPaneText(env.view, 40) : '';
  const componentId = typeof env?.componentId === 'string' ? clipPaneText(env.componentId, 80) : '';
  const componentName = typeof env?.componentName === 'string' ? clipPaneText(env.componentName, 120) : '';
  const category = typeof env?.category === 'string' ? clipPaneText(env.category, 80) : '';
  if (view) headerLines.push(`当前视图：${view}`);
  if (category) headerLines.push(`当前分类：${category}`);
  if (componentId || componentName) {
    headerLines.push(`当前聚焦组件：${[componentName, componentId ? `(${componentId})` : ''].filter(Boolean).join(' ')}`);
  }

  const mount = profileDir ? await readLocalMount(profileDir).catch((/** @type {unknown} */ error) => { onWarning?.('async-op', error); return null; }) : null;
  if (mount?.repoPath) {
    headerLines.push(`组件库源码仓路径：${mount.repoPath}`);
    if (descDir && componentId) {
      const state = await readComponentLibraryState({
        descDir, profileDir, miyooHomeDir, isPublicReview: false,
      }).catch((/** @type {unknown} */ error) => { onWarning?.('async-op', error); return null; });
      const comp = state?.library?.components?.find((/** @type {{ id?: string }} */ c) => c?.id === componentId) ?? null;
      if (comp?.sourceFile) headerLines.push(`目标组件源码：${comp.sourceFile}`);
      if (comp?.docFile) headerLines.push(`目标组件文档：${comp.docFile}`);
    }
  }
}

/**
 * 注入「需求看板」面板实时上下文。
 * @param {{ headerLines: string[], env: Record<string, unknown> | null }} ctx
 */
function appendRequirementBoardPromptContext({ headerLines, env }) {
  const boardTitle = typeof env?.boardTitle === 'string' ? clipPaneText(env.boardTitle, 120) : '';
  const tab = typeof env?.tab === 'string' ? clipPaneText(env.tab, 40) : '';
  const sceneTitle = typeof env?.sceneTitle === 'string' ? clipPaneText(env.sceneTitle, 120) : '';
  const sceneId = typeof env?.sceneId === 'string' ? clipPaneText(env.sceneId, 80) : '';
  if (boardTitle) headerLines.push(`当前需求看板：${boardTitle}`);
  if (tab) headerLines.push(`当前页签：${tab}`);
  if (sceneTitle || sceneId) {
    headerLines.push(`当前画布场景：${[sceneTitle, sceneId ? `(${sceneId})` : ''].filter(Boolean).join(' ')}`);
  }
}

/**
 * 按面板 ID 分发上下文格式化器（键与 `@miyoo/schema` 的 `WORKSPACE_PANE_IDS` 同源）。
 * @type {Readonly<Record<string, (ctx: {
 *   headerLines: string[],
 *   env: Record<string, unknown> | null,
 *   descDir: string | null,
 *   profileDir: string | null,
 *   miyooHomeDir: string | undefined,
 *   onWarning: ((scope: string, error: unknown) => void) | null,
 * }) => Promise<void> | void>>}
 */
export const PANE_ENVELOPE_FORMATTERS = Object.freeze({
  [WORKSPACE_PANE_IDS.COMPONENT_LIBRARY]: appendComponentLibraryPromptContext,
  [WORKSPACE_PANE_IDS.REQUIREMENT_BOARD]: appendRequirementBoardPromptContext,
  [WORKSPACE_PANE_IDS.MULTI_DEVICE_RUNNER]: ({ headerLines, env }) => appendRunnerPromptContext(headerLines, env),
});

/**
 * 仅在服务端安全读取可选的本机 `repoPath` 与目标组件文件路径，绝不接受客户端传入宿主机路径。
 * @param {{
 *   threadKey: string,
 *   displayText: string,
 *   contextEnvelope?: any,
 *   selectedSkills?: string[],
 *   selectedMcps?: string[],
 *   descDir?: string | null,
 *   profileDir?: string | null,
 *   miyooHomeDir?: string,
 *   onWarning?: ((scope: string, error: unknown) => void) | null,
 * }} input
 */
export async function buildPanePromptEnvelope({
  threadKey,
  displayText,
  contextEnvelope = null,
  selectedSkills = [],
  selectedMcps = [],
  descDir = null,
  profileDir = null,
  miyooHomeDir = undefined,
  onWarning = null,
}) {
  const env = contextEnvelope && typeof contextEnvelope === 'object' && !Array.isArray(contextEnvelope)
    ? contextEnvelope
    : null;
  const headerLines = [
    `[MiYoo 面板直连会话 · ${threadKey}]`,
    '说明：本消息来自右侧功能面板底部对话，请直接回复用户（勿写入 canvas/changes.json 或画布大头针）',
  ];

  const paneId = parsePaneThreadKey(threadKey);
  const formatter = paneId ? PANE_ENVELOPE_FORMATTERS[paneId] : null;
  if (formatter) {
    await formatter({ headerLines, env, descDir, profileDir, miyooHomeDir, onWarning });
  }

  if (typeof env?.summary === 'string' && env.summary.trim()) {
    headerLines.push(`上下文摘要：${clipPaneText(env.summary, MAX_CONTEXT_TEXT_CHARS)}`);
  }
  if (selectedSkills.length) headerLines.push(`用户指定技能：${selectedSkills.join(', ')}`);
  if (selectedMcps.length) headerLines.push(`用户指定 MCP：${selectedMcps.join(', ')}`);

  return `${headerLines.join('\n')}\n\n用户请求：\n${displayText}`;
}
