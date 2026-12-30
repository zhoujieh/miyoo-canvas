// @ts-check
import { projectUrl } from '../canvas/project-path.mjs';
import { resolveAgentBrand } from './agent-target.mjs';

export const AGENT_LAUNCH_PREF_KEY = 'miyoo:agent-launch-pref:v1';
export const BOT_PICKER_PREF_KEY = 'miyoo:bot-picker-pref:v1';

const BOT_STATUS_META = /** @type {Record<string, any>} */ (Object.freeze({
  available: { status: 'available', variant: 'success', label: '在线' },
  online: { status: 'online', variant: 'success', label: '在线' },
  ready: { status: 'online', variant: 'success', label: '在线' },
  active: { status: 'online', variant: 'success', label: '在线' },
  idle: { status: 'idle', variant: 'neutral', label: '空闲' },
  busy: { status: 'busy', variant: 'accent', label: '忙碌' },
  working: { status: 'busy', variant: 'accent', label: '工作中' },
  away: { status: 'away', variant: 'warning', label: '离开' },
  paused: { status: 'away', variant: 'warning', label: '暂停' },
  error: { status: 'error', variant: 'error', label: '异常' },
  offline: { status: 'offline', variant: 'neutral', label: '离线' },
  unavailable: { status: 'offline', variant: 'neutral', label: '不可用' },
}));

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
const BOT_AGENT_ID_RE = /^bot:([a-z0-9_-]+):([a-zA-Z0-9._-]+)$/i;

/**
 * 解析 `bot:<host>:<id>` 形式的 Bot agentId。
 */
export function parseBotAgentId(/** @type {any} */ agentId) {
  if (typeof agentId !== 'string') return null;
  const match = BOT_AGENT_ID_RE.exec(agentId.trim());
  if (!match) return null;
  return { host: match[1].toLowerCase(), id: match[2] };
}

/**
 * 根据 `bot:<host>:<id>` 或 `kind === 'bot' && botId` 推导头像 API 相对路径。
 */
export function deriveBotAvatarApiPath(/** @type {any} */ agent) {
  const parsed = parseBotAgentId(agent?.agentId);
  if (parsed) {
    return `/api/agents/bots/avatar?host=${encodeURIComponent(parsed.host)}&id=${encodeURIComponent(parsed.id)}`;
  }
  if ((agent?.kind === 'bot' || agent?.connectionMode === 'bot') && typeof agent?.botId === 'string' && agent.botId.trim()) {
    const host = typeof agent?.host === 'string' && agent.host.trim()
      ? agent.host.trim().toLowerCase()
      : (typeof agent?.agentType === 'string' && agent.agentType.trim() ? agent.agentType.trim().toLowerCase() : 'orca');
    return `/api/agents/bots/avatar?host=${encodeURIComponent(host)}&id=${encodeURIComponent(agent.botId.trim())}`;
  }
  return null;
}

/**
 * 统一解析 Agent / Bot 头像地址：优先 avatarUrl/avatar，其次自动推导 Bot 头像接口，并补齐 `/<slug>` 前缀。
 */
export function resolveBotAvatarUrl(/** @type {any} */ agent, /** @type {any} */ pathname = undefined) {
  const raw = typeof agent?.avatarUrl === 'string' && agent.avatarUrl.trim()
    ? agent.avatarUrl.trim()
    : (typeof agent?.avatar === 'string' && agent.avatar.trim() ? agent.avatar.trim() : '');
  const candidate = raw || deriveBotAvatarApiPath(agent);
  if (!candidate) return '';
  return sanitizeBotAvatarUrl(candidate, pathname) || '';
}

/**
 * 校验 Bot 头像地址，仅放行同源相对路径（/api/ 自动补全项目 slug）、http(s) URL 与安全的位图 data URL。
 */
export function sanitizeBotAvatarUrl(/** @type {any} */ rawUrl, /** @type {any} */ pathname) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (trimmed.startsWith('/api/')) return projectUrl(trimmed, pathname);
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
  if (SAFE_DATA_IMAGE_RE.test(trimmed)) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return trimmed;
  } catch {
    return null;
  }
  return null;
}

/**
 * 规整 adapter.fetchBots() 返回载荷，兼容数组与 { ok, bots, selectedBot, sceneBots } 结构。
 */
export function normalizeFetchBotsResult(/** @type {any} */ result) {
  if (Array.isArray(result)) return { bots: result, selectedBot: null, sceneBots: null };
  if (!result || result.ok === false) return { bots: [], selectedBot: null, sceneBots: null };
  return {
    bots: Array.isArray(result.bots) ? result.bots : [],
    selectedBot: result.selectedBot && typeof result.selectedBot === 'object' ? result.selectedBot : null,
    sceneBots: result.sceneBots && typeof result.sceneBots === 'object' && !Array.isArray(result.sceneBots)
      ? result.sceneBots
      : null,
  };
}

/**
 * 从服务端返回的 sceneBots / selectedBot 解析当前场景默认 Bot ID。
 */
export function resolveServerBotId(/** @type {any} */ { sceneBots = null, selectedBot = null, groupId = null } = {}) {
  const sceneEntry = groupId && sceneBots ? sceneBots[groupId] : null;
  const sceneId = typeof sceneEntry === 'string'
    ? sceneEntry.trim()
    : (typeof sceneEntry?.botId === 'string' ? sceneEntry.botId.trim() : '');
  if (sceneId) return sceneId;
  const defaultId = typeof selectedBot === 'string'
    ? selectedBot.trim()
    : (typeof selectedBot?.botId === 'string' ? selectedBot.botId.trim() : '');
  return defaultId || null;
}

/**
 * 构造调用 adapter.selectBot() 时的标准请求载荷。
 */
export function buildSelectBotPayload(/** @type {any} */ bot, /** @type {any} */ groupId = null) {
  return {
    host: bot?.host ?? '',
    botId: bot?.id ?? '',
    targetAddress: bot?.targetAddress ?? null,
    ...(groupId ? { groupId } : {}),
  };
}

/**
 * 将宿主无关的 Bot 状态映射为语义 StatusDot 变体与无障碍文案。
 */
export function resolveBotStatusMeta(/** @type {any} */ status) {
  const key = typeof status === 'string' ? status.trim().toLowerCase() : '';
  return BOT_STATUS_META[key] ?? { status: 'offline', variant: 'neutral', label: '未知' };
}

/**
 * 规整宿主无关的 BotDescriptor 列表并去重。
 */
export function normalizeBotDescriptors(/** @type {any} */ bots = [], /** @type {any} */ { pathname } = {}) {
  if (!Array.isArray(bots)) return [];
  const seen = new Set();
  const normalized = [];
  for (const raw of bots) {
    if (!raw || typeof raw !== 'object') continue;
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id;
    const host = typeof raw.host === 'string' ? raw.host.trim() : '';
    const description = typeof raw.description === 'string' ? raw.description.trim() : '';
    const avatarUrl = sanitizeBotAvatarUrl(raw.avatarUrl, pathname);
    const statusMeta = resolveBotStatusMeta(raw.status);
    const initialMatch = /[A-Za-z0-9\u4e00-\u9fa5]/.exec(name);
    normalized.push({
      id,
      host,
      name,
      avatarUrl,
      description,
      status: statusMeta.status,
      statusMeta,
      targetAddress: raw.targetAddress ?? null,
      initial: initialMatch ? initialMatch[0].toUpperCase() : 'B',
      raw,
    });
  }
  return normalized;
}

/**
 * 解析 Bot 选中偏好的项目/场景作用域键。
 */
export function resolveBotScopeKey(/** @type {any} */ projectId = null, /** @type {any} */ currentGroupId = null) {
  const proj = typeof projectId === 'string' && projectId.trim() ? projectId.trim() : ':default';
  const group = !currentGroupId || currentGroupId === ':overview' || currentGroupId === ':ungrouped'
    ? ':project'
    : String(currentGroupId).trim();
  return `${proj}::${group || ':project'}`;
}

/**
 * 读取指定项目/场景下上次选中的 Bot ID。
 */
export function loadSelectedBotPreference(/** @type {any} */ storage, scopeKey = ':default:::project') {
  if (!storage || typeof storage.getItem !== 'function') return null;
  try {
    const raw = storage.getItem(BOT_PICKER_PREF_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const value = parsed[scopeKey];
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}

/**
 * 记住指定项目/场景下用户选中的 Bot ID。
 */
export function saveSelectedBotPreference(/** @type {any} */ storage, scopeKey = ':default:::project', /** @type {any} */ botId = null) {
  if (!storage || typeof storage.setItem !== 'function' || !botId) return null;
  let prev = {};
  try {
    const raw = typeof storage.getItem === 'function' ? storage.getItem(BOT_PICKER_PREF_KEY) : null;
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) prev = parsed;
  } catch { /* 损坏缓存忽略并覆写 */ }
  const next = { ...prev, [scopeKey]: botId };
  try {
    storage.setItem(BOT_PICKER_PREF_KEY, JSON.stringify(next));
  } catch { /* 存储不可用时静默忽略 */ }
  return botId;
}

export function isOnlineBot(/** @type {any} */ bot) {
  if (!bot || typeof bot !== 'object' || bot.paused === true || bot.raw?.paused === true) return false;
  const raw = String(bot.raw?.status ?? bot.status ?? '').trim().toLowerCase();
  const norm = String(bot.status ?? '').trim().toLowerCase();
  return raw !== 'offline' && raw !== 'paused' && raw !== 'unavailable'
    && norm !== 'offline' && norm !== 'paused' && norm !== 'unavailable';
}

export function filterOnlineBots(/** @type {any} */ bots = []) {
  return Array.isArray(bots) ? bots.filter(isOnlineBot) : [];
}

/** 按与后端 wakeup-message.mjs 一致的优先级解析当前默认在线 Bot：受控 > 本地记忆 > 服务端记忆 > 首个在线可用 Bot。 */
export function resolveDefaultBot(/** @type {any} */ { bots = [], controlledBotId = null, storedBotId = null, sceneBots = null, selectedBot = null, groupId = null, pathname } = {}) {
  const onlineBots = filterOnlineBots(normalizeBotDescriptors(bots, { pathname }));
  if (!onlineBots.length) return null;
  const matchedId = resolveSelectedBotId(onlineBots, controlledBotId, storedBotId, resolveServerBotId({ sceneBots, selectedBot, groupId }));
  return (matchedId ? onlineBots.find(bot => bot.id === matchedId) : null) ?? onlineBots[0];
}

/** 解析当前生效的选中 Bot ID（受控 selectedBotId > 当前项目/场景本地记忆 > 服务端默认）。 */
export function resolveSelectedBotId(/** @type {any} */ bots = [], /** @type {any} */ controlledBotId = null, /** @type {any} */ storedBotId = null, /** @type {any} */ serverBotId = null) {
  if (!Array.isArray(bots) || !bots.length) return null;
  for (const candidate of [controlledBotId, storedBotId, serverBotId]) {
    const id = typeof candidate === 'string' ? candidate.trim() : '';
    const match = id ? bots.find(bot => bot.id === id) : null;
    if (match) return match.id;
  }
  return null;
}

const EFFORT_LABELS = /** @type {Record<string, any>} */ (Object.freeze({
  off: '关闭',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高',
}));

/**
 * 读取用户上次新建 Agent 会话的偏好（Agent + 模型 + 思考深度）。
 */
export function loadAgentLaunchPreference(/** @type {any} */ storage) {
  if (!storage || typeof storage.getItem !== 'function') {
    return { agentId: null, modelId: null, effort: null, byAgent: {} };
  }
  try {
    const raw = storage.getItem(AGENT_LAUNCH_PREF_KEY);
    if (!raw) return { agentId: null, modelId: null, effort: null, byAgent: {} };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { agentId: null, modelId: null, effort: null, byAgent: {} };
    }
    const byAgent = parsed.byAgent && typeof parsed.byAgent === 'object' && !Array.isArray(parsed.byAgent)
      ? parsed.byAgent
      : {};
    return {
      agentId: typeof parsed.agentId === 'string' && parsed.agentId.trim() ? parsed.agentId.trim() : null,
      modelId: typeof parsed.modelId === 'string' && parsed.modelId.trim() ? parsed.modelId.trim() : null,
      effort: typeof parsed.effort === 'string' && parsed.effort.trim() ? parsed.effort.trim() : null,
      byAgent,
    };
  } catch {
    return { agentId: null, modelId: null, effort: null, byAgent: {} };
  }
}

/**
 * 持久化用户最近一次选择的 Agent、模型与思考深度偏好（同时按 Agent 记住各自最近模型）。
 */
export function saveAgentLaunchPreference(/** @type {any} */ storage, /** @type {any} */ { agentId = null, modelId = null, effort = null } = {}) {
  if (!storage || typeof storage.setItem !== 'function' || !agentId) return null;
  const prev = loadAgentLaunchPreference(storage);
  const nextByAgent = {
    ...(prev.byAgent ?? {}),
    [agentId]: {
      modelId: modelId || null,
      effort: effort || null,
    },
  };
  const next = {
    agentId,
    modelId: modelId || null,
    effort: effort || null,
    byAgent: nextByAgent,
  };
  try {
    storage.setItem(AGENT_LAUNCH_PREF_KEY, JSON.stringify(next));
  } catch { /* 存储不可用时静默忽略 */ }
  return next;
}

export const EXCLUDED_LAUNCH_AGENT_IDS = new Set(['claude-agent-teams']);

/**
 * 过滤掉不允许从画布新建会话的 Agent（如 claude-agent-teams）以及明确标记不支持的 Agent。
 */
export function filterLaunchableAgents(/** @type {any} */ agents = []) {
  if (!Array.isArray(agents)) return [];
  return agents.filter(item => {
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    if (!id) return false;
    if (EXCLUDED_LAUNCH_AGENT_IDS.has(id.toLowerCase())) return false;
    if (item.unsupported === true || item.launchable === false) return false;
    return true;
  });
}

/**
 * 根据已安装 Agent 列表与上次偏好解析默认选中的 Agent。
 */
export function resolveSelectedLaunchAgent(/** @type {any} */ installedAgents = [], /** @type {any} */ preference = null, /** @type {any} */ defaultAgentId = null) {
  const list = filterLaunchableAgents(installedAgents);
  if (!list.length) return null;
  const prefId = preference?.agentId ?? null;
  if (prefId) {
    const hit = list.find(item => item.id === prefId);
    if (hit) return hit;
  }
  if (defaultAgentId) {
    const hit = list.find(item => item.id === defaultAgentId);
    if (hit) return hit;
  }
  return list.find(item => item.isDefault) ?? list[0];
}

/**
 * 根据当前 Agent 的动态模型清单与用户偏好解析默认选中的模型。
 */
export function resolveSelectedLaunchModel(/** @type {any} */ models = [], /** @type {any} */ preference = null, /** @type {any} */ agentId = null) {
  const list = Array.isArray(models) ? models.filter(item => item?.id) : [];
  if (!list.length) return null;
  const agentPrefModel = agentId ? preference?.byAgent?.[agentId]?.modelId : null;
  const fallbackPrefModel = preference?.agentId === agentId ? preference?.modelId : null;
  const preferredId = agentPrefModel || fallbackPrefModel;
  if (preferredId) {
    const hit = list.find(item => item.id === preferredId);
    if (hit) return hit;
  }
  return list.find(item => item.isDefault) ?? list[0];
}

/**
 * 根据所选模型支持的思考深度列表解析默认挡位；模型不支持思考深度时返回 null（前端隐藏滑块）。
 */
export function resolveSelectedLaunchEffort(/** @type {any} */ model, /** @type {any} */ preference = null, /** @type {any} */ agentId = null) {
  const efforts = Array.isArray(model?.efforts) ? model.efforts.filter((/** @type {any} */ item) => item?.value) : [];
  if (!efforts.length) return null;
  const agentPrefEffort = agentId ? preference?.byAgent?.[agentId]?.effort : null;
  const fallbackPrefEffort = preference?.agentId === agentId ? preference?.effort : null;
  const preferredEffort = agentPrefEffort || fallbackPrefEffort;
  if (preferredEffort && efforts.some((/** @type {any} */ item) => item.value === preferredEffort)) {
    return preferredEffort;
  }
  if (model?.defaultEffort && efforts.some((/** @type {any} */ item) => item.value === model.defaultEffort)) {
    return model.defaultEffort;
  }
  const medium = efforts.find((/** @type {any} */ item) => item.value === 'medium');
  if (medium) return medium.value;
  const high = efforts.find((/** @type {any} */ item) => item.value === 'high');
  if (high) return high.value;
  return efforts[0].value;
}

/**
 * 将 Orca CLI 返回的思考深度挡位转换为中文短标签。
 */
export function formatEffortLabel(/** @type {any} */ effort) {
  const value = typeof effort === 'string' ? effort.trim() : String(effort?.value ?? '').trim();
  const key = value.toLowerCase();
  if (EFFORT_LABELS[key]) return EFFORT_LABELS[key];
  const rawLabel = typeof effort === 'object' && effort ? String(effort.label ?? '').trim() : '';
  return rawLabel || value || '默认';
}

/**
 * 解析已安装 Agent 的品牌图标与兜底首字母。
 */
export function resolveInstalledAgentVisual(/** @type {any} */ agent) {
  const { brand, label } = resolveAgentBrand({
    agentType: agent?.id,
    name: agent?.name,
    agentId: agent?.id,
  });
  const displayName = agent?.name || label || agent?.id || 'Agent';
  const initialMatch = /[A-Za-z0-9\u4e00-\u9fa5]/.exec(displayName);
  return {
    brand,
    displayName,
    initial: initialMatch ? initialMatch[0].toUpperCase() : 'A',
  };
}

/**
 * 规整新建会话要绑定的场景分组（总览与未分组统一落到项目默认 null）。
 */
export function normalizeLaunchGroupTarget(/** @type {any} */ groupId, /** @type {any} */ groupTitle = null) {
  if (!groupId || groupId === ':overview' || groupId === ':ungrouped') {
    return { groupId: null, groupTitle: null, displayLabel: '项目默认' };
  }
  const cleanTitle = typeof groupTitle === 'string' && groupTitle.trim() ? groupTitle.trim() : groupId;
  return { groupId, groupTitle: cleanTitle, displayLabel: cleanTitle };
}

/**
 * 计算贴边轻量悬浮面板的视口防裁切 fixed 定位坐标。
 * 支持 left / above / below 三种主锚点方向，空间不足时自动翻转并钳制在视口安全边距内。
 */
export function computeAnchoredPopoverStyle(/** @type {any} */ anchorRect, /** @type {any} */ {
  placement = 'above',
  alignment = 'end',
  popoverWidth = 280,
  popoverHeight = 260,
  viewportWidth = 1280,
  viewportHeight = 800,
  gap = 8,
  margin = 8,
  anchorEdges = false,
  matchAnchorWidth = false,
} = {}) {
  if (!anchorRect) return null;
  const vw = Math.max(200, Number(viewportWidth) || 1280);
  const vh = Math.max(200, Number(viewportHeight) || 800);
  const anchorWidth = matchAnchorWidth && Number.isFinite(anchorRect.width) && anchorRect.width > 0
    ? Math.round(anchorRect.width)
    : null;
  const width = Math.min(Math.max(180, anchorWidth ?? (Number(popoverWidth) || 280)), vw - margin * 2);
  const height = Math.min(Math.max(80, Number(popoverHeight) || 260), vh - margin * 2);

  let resolvedPlacement = placement;
  let left = margin;
  let top = margin;

  if (placement === 'left') {
    const spaceLeft = anchorRect.left - gap - margin;
    const spaceRight = vw - anchorRect.right - gap - margin;
    if (spaceLeft < width && spaceRight > spaceLeft) {
      resolvedPlacement = 'right';
      left = anchorRect.right + gap;
    } else {
      left = anchorRect.left - gap - width;
    }
    if (alignment === 'center') {
      top = anchorRect.top + anchorRect.height / 2 - height / 2;
    } else if (alignment === 'end') {
      top = anchorRect.bottom - height;
    } else {
      top = anchorRect.top;
    }
  } else {
    const spaceAbove = anchorRect.top - gap - margin;
    const spaceBelow = vh - anchorRect.bottom - gap - margin;
    if (placement === 'above') {
      if (spaceAbove < height && spaceBelow > spaceAbove) {
        resolvedPlacement = 'below';
        top = anchorRect.bottom + gap;
      } else {
        resolvedPlacement = 'above';
        top = anchorRect.top - gap - height;
      }
    } else {
      if (spaceBelow < height && spaceAbove > spaceBelow) {
        resolvedPlacement = 'above';
        top = anchorRect.top - gap - height;
      } else {
        resolvedPlacement = 'below';
        top = anchorRect.bottom + gap;
      }
    }
    if (alignment === 'start') {
      left = anchorRect.left;
    } else if (alignment === 'center') {
      left = anchorRect.left + anchorRect.width / 2 - width / 2;
    } else {
      left = anchorRect.right - width;
    }
  }

  const clampedLeft = Math.round(Math.max(margin, Math.min(vw - width - margin, left)));
  const clampedTop = Math.round(Math.max(margin, Math.min(vh - height - margin, top)));

  if (anchorEdges) {
    const anchorBottom = resolvedPlacement === 'above'
      || ((resolvedPlacement === 'left' || resolvedPlacement === 'right') && alignment === 'end');
    const anchorRight = resolvedPlacement === 'left'
      || ((resolvedPlacement === 'above' || resolvedPlacement === 'below') && alignment === 'end');
    const clampedBottom = Math.max(margin, Math.round(vh - (clampedTop + height)));
    const clampedRight = Math.max(margin, Math.round(vw - (clampedLeft + width)));
    return {
      resolvedPlacement,
      style: {
        position: 'fixed',
        left: anchorRight ? 'auto' : `${clampedLeft}px`,
        right: anchorRight ? `${clampedRight}px` : 'auto',
        top: anchorBottom ? 'auto' : `${clampedTop}px`,
        bottom: anchorBottom ? `${clampedBottom}px` : 'auto',
        ...(anchorWidth !== null ? { width: `${width}px` } : null),
        zIndex: 420,
      },
    };
  }

  return {
    resolvedPlacement,
    style: {
      position: 'fixed',
      left: `${clampedLeft}px`,
      top: `${clampedTop}px`,
      right: 'auto',
      bottom: 'auto',
      ...(anchorWidth !== null ? { width: `${width}px` } : null),
      zIndex: 420,
    },
  };
}

/**
 * 判定事件目标是否落在 AgentPickerPopover 自身、Tooltip 或触发按钮内：
 * - 若显式传入 `triggerEl` 或 `triggerSelector`，仅豁免真实触发按钮（绝不误吞整个输入框外壳 `anchorEl`）；
 * - 未显式指定触发器时（如工具栏/修改单按钮本身即 `anchorRef`），向后兼容回退到 `anchorEl`。
 */
export function isAgentPickerTargetInside(
  /** @type {any} */ target,
  /** @type {any} */ { popoverEl = null, triggerEl = null, anchorEl = null, triggerSelector = null, allowTooltip = true } = {},
) {
  if (!target) return false;
  if (popoverEl?.contains?.(target)) return true;
  if (allowTooltip && target?.closest?.('[role="tooltip"]')) return true;
  if (triggerEl) return Boolean(triggerEl.contains?.(target));
  if (triggerSelector) return Boolean(target?.closest?.(triggerSelector));
  return Boolean(anchorEl?.contains?.(target));
}

/**
 * 统一绑定 AgentPickerPopover 外部关闭监听：
 * 覆盖外部 `pointerdown` / `contextmenu`、`focusin`、画板 iframe 点击导致的 `window blur`、
 * 非弹窗内部 `wheel` 缩放/平移，以及 `Escape` 键。仅在 `trapOutsideClick` 时拦截外部 `pointerdown`，
 * 其余场景绝不阻止输入框聚焦。
 */
export function bindAgentPickerDismissListeners(/** @type {any} */ {
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null,
  anchorRef = null,
  triggerRef = null,
  triggerSelector = null,
  popoverRef = null,
  matchAnchorWidth = false,
  trapOutsideClick = false,
  onClose = null,
  onEscapeClose = null,
  onOutsideClose = null,
  onViewportChange = null,
} = {}) {
  if (!doc || !win) return () => {};
  const isInside = (/** @type {any} */ target, allowTooltip = true) => isAgentPickerTargetInside(target, {
    popoverEl: popoverRef?.current,
    triggerEl: triggerRef?.current,
    anchorEl: anchorRef?.current,
    triggerSelector,
    allowTooltip,
  });
  const closeOutside = () => {
    onClose?.('outside');
    onOutsideClose?.();
  };
  const onOutsidePointer = (/** @type {any} */ event) => {
    if (isInside(event?.target, true)) return;
    if (trapOutsideClick && event?.type === 'pointerdown') {
      event.preventDefault?.();
      event.stopPropagation?.();
    }
    closeOutside();
  };
  const onFocusIn = (/** @type {any} */ event) => {
    if (isInside(event?.target, true)) return;
    closeOutside();
  };
  const onWindowBlur = () => closeOutside();
  const onWheel = (/** @type {any} */ event) => {
    if (popoverRef?.current?.contains?.(event?.target)) return;
    closeOutside();
  };
  const onKeyDown = (/** @type {any} */ event) => {
    if (event?.key === 'Escape') {
      event.preventDefault?.();
      event.stopPropagation?.();
      onClose?.('escape');
      onEscapeClose?.();
    }
  };
  let anchorObserver = null;
  if (matchAnchorWidth && anchorRef?.current && typeof ResizeObserver === 'function' && onViewportChange) {
    anchorObserver = new ResizeObserver(onViewportChange);
    anchorObserver.observe(anchorRef.current);
  }
  doc.addEventListener('pointerdown', onOutsidePointer, true);
  doc.addEventListener('contextmenu', onOutsidePointer, true);
  doc.addEventListener('focusin', onFocusIn, true);
  doc.addEventListener('keydown', onKeyDown, true);
  win.addEventListener('blur', onWindowBlur);
  win.addEventListener('wheel', onWheel, true);
  if (onViewportChange) {
    win.addEventListener('resize', onViewportChange);
    win.addEventListener('scroll', onViewportChange, true);
  }
  return () => {
    anchorObserver?.disconnect?.();
    doc.removeEventListener('pointerdown', onOutsidePointer, true);
    doc.removeEventListener('contextmenu', onOutsidePointer, true);
    doc.removeEventListener('focusin', onFocusIn, true);
    doc.removeEventListener('keydown', onKeyDown, true);
    win.removeEventListener('blur', onWindowBlur);
    win.removeEventListener('wheel', onWheel, true);
    if (onViewportChange) {
      win.removeEventListener('resize', onViewportChange);
      win.removeEventListener('scroll', onViewportChange, true);
    }
  };
}

/**
 * 循环计算列表键盘导航（ArrowDown / ArrowUp）的下一个高亮索引。
 */
export function resolveNextListIndex(/** @type {any} */ currentIndex, /** @type {any} */ key, /** @type {any} */ count) {
  if (!Number.isFinite(count) || count <= 0) return 0;
  if (!Number.isFinite(currentIndex) || currentIndex < 0) {
    if (key === 'ArrowDown') return 0;
    if (key === 'ArrowUp') return count - 1;
    return 0;
  }
  const safe = currentIndex < count ? currentIndex : 0;
  if (key === 'ArrowDown') return (safe + 1) % count;
  if (key === 'ArrowUp') return (safe - 1 + count) % count;
  return safe;
}

/**
 * 判断列表高亮背景胶囊是否应跳过位移动画直接 `jump`（根治边缘滚动与首尾回绕抖动）：
 * - 首次定位或 reduced-motion → jump；
 * - 列表发生了滚动（`Math.abs(nextScrollTop - prevScrollTop) > 0.5`）→ jump；
 * - 跨首尾回绕或非相邻跳转（`|nextIndex - prevIndex| > 1`）→ jump；
 * - 屏幕坐标相对变化极小（`<= 2px`）→ jump；
 * - 仅在列表未滚动且可视区内相邻移动时播放平滑滑移动画。
 */
export function shouldJumpHighlightPill(/** @type {any} */ {
  prevIndex = null,
  nextIndex = 0,
  prevTop = null,
  nextTop = 0,
  prevScrollTop = 0,
  nextScrollTop = 0,
  reduced = false,
} = {}) {
  if (reduced || prevIndex === null || prevTop === null) return true;
  if (Math.abs(nextScrollTop - prevScrollTop) > 0.5) return true;
  if (Math.abs(nextIndex - prevIndex) > 1) return true;
  if (Math.abs((nextTop - nextScrollTop) - (prevTop - prevScrollTop)) <= 2) return true;
  return false;
}

/**
 * 公共列表滚动定位：确保高亮项完全处于滚动容器可视区内，并返回滚动前后 `scrollTop`。
 */
export function scrollListActiveItemIntoView(/** @type {any} */ listEl, activeIndex = 0, /** @type {any} */ { selector = '[data-active="true"]', pad = 4 } = {}) {
  const prevScrollTop = Number.isFinite(listEl?.scrollTop) ? listEl.scrollTop : 0;
  if (!listEl) return { scrolled: false, prevScrollTop, nextScrollTop: prevScrollTop };
  if (activeIndex <= 0) {
    const changed = prevScrollTop !== 0;
    if (changed) listEl.scrollTop = 0;
    return { scrolled: changed, prevScrollTop, nextScrollTop: 0 };
  }
  const activeEl = listEl.querySelector?.(selector);
  if (!activeEl) return { scrolled: false, prevScrollTop, nextScrollTop: prevScrollTop };
  let scrolled = false;
  if (
    activeEl.offsetParent === listEl
    && Number.isFinite(activeEl.offsetTop)
    && Number.isFinite(activeEl.offsetHeight)
    && activeEl.offsetHeight > 0
    && Number.isFinite(listEl.clientHeight)
    && listEl.clientHeight > 0
  ) {
    const itemTop = activeEl.offsetTop;
    const itemBottom = itemTop + activeEl.offsetHeight;
    if (itemTop < listEl.scrollTop + pad) {
      listEl.scrollTop = Math.max(0, itemTop - pad);
      scrolled = true;
    } else if (itemBottom > listEl.scrollTop + listEl.clientHeight - pad) {
      listEl.scrollTop = itemBottom - listEl.clientHeight + pad;
      scrolled = true;
    }
  } else {
    const listRect = listEl.getBoundingClientRect?.();
    const itemRect = activeEl.getBoundingClientRect?.();
    if (listRect && itemRect && listRect.height > 0 && itemRect.height > 0) {
      const scale = (Number.isFinite(listEl.clientHeight) && listEl.clientHeight > 0)
        ? (listRect.height / listEl.clientHeight)
        : 1;
      const scaledPad = pad * scale;
      if (itemRect.top < listRect.top + scaledPad) {
        listEl.scrollTop -= (listRect.top + scaledPad - itemRect.top) / scale;
        scrolled = true;
      } else if (itemRect.bottom > listRect.bottom - scaledPad) {
        listEl.scrollTop += (itemRect.bottom - (listRect.bottom - scaledPad)) / scale;
        scrolled = true;
      }
    } else if (typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      scrolled = true;
    }
  }
  const nextScrollTop = Number.isFinite(listEl.scrollTop) ? listEl.scrollTop : prevScrollTop;
  return { scrolled: scrolled || Math.abs(nextScrollTop - prevScrollTop) > 0.5, prevScrollTop, nextScrollTop };
}

/** 统一解析 AgentPickerPopover / AgentPickerPanel 的实际生效视图。 */
export function resolveEffectivePickerView(/** @type {any} */ { view = 'create', linkOpen = false, hasActions = false, sessionCount = 0, botCount = 0, hasBots = false, canCreate = true } = {}) {
  if (view === 'link' || (linkOpen && hasActions)) return 'link';
  const hasTargets = sessionCount > 0 || Boolean(hasBots) || Number(botCount) > 0;
  if (view === 'sessions' && !hasTargets && canCreate) return 'create';
  return view;
}

/** 统一解析打开面板的初始视图：暂存新建配置进 create；存在在线 Bot 或会话永远进 sessions；全空且可新建进 create。 */
export function resolveInitialPickerView(/** @type {any} */ { agents = [], launchAvailable = false, pendingLaunchConfig = null, hasBots = false } = {}) {
  if (pendingLaunchConfig?.agent) return 'create';
  if (Boolean(hasBots) || (Array.isArray(agents) && agents.length > 0)) return 'sessions';
  return launchAvailable ? 'create' : 'sessions';
}

export function isSameLaunchConfig(/** @type {any} */ a, /** @type {any} */ b) {
  return (a?.agent ?? null) === (b?.agent ?? null) && (a?.model ?? null) === (b?.model ?? null) && (a?.effort ?? null) === (b?.effort ?? null);
}

/** 统一解析某 Agent 下的生效模型与思考深度（兼顾显式选中、已暂存配置与本地偏好）。 */
export function resolveCommittedLaunchSelection(/** @type {any} */ { agentId = null, modelId = null, effort = null, models = [], preference = null } = {}) {
  const list = Array.isArray(models) ? models.filter(item => item?.id) : [];
  const resolvedModel = (modelId ? list.find(item => item.id === modelId) : null) ?? resolveSelectedLaunchModel(list, preference, agentId);
  const effortOptions = (resolvedModel?.efforts ?? []).map((/** @type {any} */ item) => ({ value: item.value, label: formatEffortLabel(item) }));
  const resolvedEffort = effortOptions.length > 0
    ? (effort && effortOptions.some((/** @type {any} */ item) => item.value === effort) ? effort : resolveSelectedLaunchEffort(resolvedModel, preference, agentId))
    : null;
  return { agent: agentId ?? null, model: resolvedModel?.id ?? null, effort: resolvedEffort, resolvedModel: resolvedModel ?? null, effortOptions };
}

/** 处理列表鼠标悬停与键盘导航交接去重。 */
export function resolveListPointerHover(/** @type {any} */ prevPtr, /** @type {any} */ nextPtr, kbNav = false) {
  const x = nextPtr?.x ?? null, y = nextPtr?.y ?? null;
  if (prevPtr && prevPtr.x === x && prevPtr.y === y) return { ignore: true, nextPtr: prevPtr, clearKbNav: false };
  const hadPrev = Boolean(prevPtr && prevPtr.x !== null && prevPtr.y !== null);
  const updated = { x, y };
  if (kbNav && !hadPrev) return { ignore: true, nextPtr: updated, clearKbNav: false };
  return { ignore: false, nextPtr: updated, clearKbNav: true };
}

/** 统一处理第一层对话目标列表（在线 Bot + 已连接会话 + 底部动作）的键盘导航。 */
export function handleSessionListKeyDown(/** @type {any} */ event, /** @type {any} */ { activeIndex = 0, bots = [], sessions = [], canCreate = false, hasActions = false, onMove = null, onSelectBot = null, onSelectSession = null, onCreate = null, onOpenLink = null } = {}) {
  if (!event || event.defaultPrevented || event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229) return false;
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  const botCount = Array.isArray(bots) ? bots.length : 0;
  const sessionCount = Array.isArray(sessions) ? sessions.length : 0;
  const targetCount = botCount + sessionCount;
  const navCount = targetCount + (canCreate ? 1 : 0) + (hasActions ? 1 : 0);
  if (navCount <= 0) return false;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault?.(); event.stopPropagation?.();
    onMove?.(resolveNextListIndex(activeIndex, event.key, navCount));
    return true;
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault?.(); event.stopPropagation?.();
    const safeIdx = Math.max(0, Math.min(activeIndex, navCount - 1));
    if (safeIdx < botCount) onSelectBot?.(bots[safeIdx]);
    else if (safeIdx < targetCount) onSelectSession?.(sessions[safeIdx - botCount]);
    else if (canCreate && safeIdx === targetCount) onCreate?.();
    else if (hasActions) onOpenLink?.();
    return true;
  }
  return false;
}
