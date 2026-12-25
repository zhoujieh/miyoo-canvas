import { resolveAgentBrand } from './agent-target.mjs';

export const AGENT_LAUNCH_PREF_KEY = 'miyoo:agent-launch-pref:v1';

const EFFORT_LABELS = Object.freeze({
  off: '关闭',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高',
});

/**
 * 读取用户上次新建 Agent 会话的偏好（Agent + 模型 + 思考深度）。
 */
export function loadAgentLaunchPreference(storage) {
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
export function saveAgentLaunchPreference(storage, { agentId = null, modelId = null, effort = null } = {}) {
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
export function filterLaunchableAgents(agents = []) {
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
export function resolveSelectedLaunchAgent(installedAgents = [], preference = null, defaultAgentId = null) {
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
export function resolveSelectedLaunchModel(models = [], preference = null, agentId = null) {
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
export function resolveSelectedLaunchEffort(model, preference = null, agentId = null) {
  const efforts = Array.isArray(model?.efforts) ? model.efforts.filter(item => item?.value) : [];
  if (!efforts.length) return null;
  const agentPrefEffort = agentId ? preference?.byAgent?.[agentId]?.effort : null;
  const fallbackPrefEffort = preference?.agentId === agentId ? preference?.effort : null;
  const preferredEffort = agentPrefEffort || fallbackPrefEffort;
  if (preferredEffort && efforts.some(item => item.value === preferredEffort)) {
    return preferredEffort;
  }
  if (model?.defaultEffort && efforts.some(item => item.value === model.defaultEffort)) {
    return model.defaultEffort;
  }
  const medium = efforts.find(item => item.value === 'medium');
  if (medium) return medium.value;
  const high = efforts.find(item => item.value === 'high');
  if (high) return high.value;
  return efforts[0].value;
}

/**
 * 将 Orca CLI 返回的思考深度挡位转换为中文短标签。
 */
export function formatEffortLabel(effort) {
  const value = typeof effort === 'string' ? effort.trim() : String(effort?.value ?? '').trim();
  const key = value.toLowerCase();
  if (EFFORT_LABELS[key]) return EFFORT_LABELS[key];
  const rawLabel = typeof effort === 'object' && effort ? String(effort.label ?? '').trim() : '';
  return rawLabel || value || '默认';
}

/**
 * 解析已安装 Agent 的品牌图标与兜底首字母。
 */
export function resolveInstalledAgentVisual(agent) {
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
export function normalizeLaunchGroupTarget(groupId, groupTitle = null) {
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
export function computeAnchoredPopoverStyle(anchorRect, {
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
