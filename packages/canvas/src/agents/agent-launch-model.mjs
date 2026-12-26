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

/**
 * 判定事件目标是否落在 AgentPickerPopover 自身、Tooltip 或触发按钮内：
 * - 若显式传入 `triggerEl` 或 `triggerSelector`，仅豁免真实触发按钮（绝不误吞整个输入框外壳 `anchorEl`）；
 * - 未显式指定触发器时（如工具栏/修改单按钮本身即 `anchorRef`），向后兼容回退到 `anchorEl`。
 */
export function isAgentPickerTargetInside(
  target,
  { popoverEl = null, triggerEl = null, anchorEl = null, triggerSelector = null, allowTooltip = true } = {},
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
export function bindAgentPickerDismissListeners({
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
  const isInside = (target, allowTooltip = true) => isAgentPickerTargetInside(target, {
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
  const onOutsidePointer = event => {
    if (isInside(event?.target, true)) return;
    if (trapOutsideClick && event?.type === 'pointerdown') {
      event.preventDefault?.();
      event.stopPropagation?.();
    }
    closeOutside();
  };
  const onFocusIn = event => {
    if (isInside(event?.target, true)) return;
    closeOutside();
  };
  const onWindowBlur = () => closeOutside();
  const onWheel = event => {
    if (popoverRef?.current?.contains?.(event?.target)) return;
    closeOutside();
  };
  const onKeyDown = event => {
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
export function resolveNextListIndex(currentIndex, key, count) {
  if (!Number.isFinite(count) || count <= 0) return 0;
  const safe = Number.isFinite(currentIndex) && currentIndex >= 0 && currentIndex < count ? currentIndex : 0;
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
export function shouldJumpHighlightPill({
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
export function scrollListActiveItemIntoView(listEl, activeIndex = 0, { selector = '[data-active="true"]', pad = 4 } = {}) {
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

/**
 * 统一解析 AgentPickerPopover / AgentPickerPanel 的实际生效视图：
 * 0 会话且允许新建时自动直进 `create`，避免原始 `view="sessions"` 与 `activeView="create"` 失配。
 */
export function resolveEffectivePickerView({
  view = 'create',
  linkOpen = false,
  hasActions = false,
  sessionCount = 0,
  canCreate = true,
} = {}) {
  if (view === 'link' || (linkOpen && hasActions)) return 'link';
  if (view === 'sessions' && sessionCount === 0 && canCreate) return 'create';
  return view;
}

/**
 * 统一解析打开 Agent 选择面板时的初始视图：
 * 0 会话且支持新建、或已暂存待拉起配置时进入 `create`，其余默认进入 `sessions`。
 */
export function resolveInitialPickerView({
  agents = [],
  launchAvailable = false,
  pendingLaunchConfig = null,
} = {}) {
  if (pendingLaunchConfig?.agent) return 'create';
  if ((!Array.isArray(agents) || agents.length === 0) && launchAvailable) return 'create';
  return 'sessions';
}

/**
 * 值语义比较两份新建会话配置是否一致，避免重复写入引起无意义重渲染。
 */
export function isSameLaunchConfig(a, b) {
  return (a?.agent ?? null) === (b?.agent ?? null)
    && (a?.model ?? null) === (b?.model ?? null)
    && (a?.effort ?? null) === (b?.effort ?? null);
}

/**
 * 统一解析某 Agent 下的生效模型与思考深度（兼顾显式选中、已暂存配置与本地偏好）。
 */
export function resolveCommittedLaunchSelection({
  agentId = null,
  modelId = null,
  effort = null,
  models = [],
  preference = null,
} = {}) {
  const list = Array.isArray(models) ? models.filter(item => item?.id) : [];
  const resolvedModel = (modelId ? list.find(item => item.id === modelId) : null)
    ?? resolveSelectedLaunchModel(list, preference, agentId);
  const activeModelId = resolvedModel?.id ?? null;
  const effortOptions = (resolvedModel?.efforts ?? []).map(item => ({
    value: item.value,
    label: formatEffortLabel(item),
  }));
  let resolvedEffort = null;
  if (effortOptions.length > 0) {
    resolvedEffort = effort && effortOptions.some(item => item.value === effort)
      ? effort
      : resolveSelectedLaunchEffort(resolvedModel, preference, agentId);
  }
  return {
    agent: agentId ?? null,
    model: activeModelId,
    effort: resolvedEffort,
    resolvedModel: resolvedModel ?? null,
    effortOptions,
  };
}

/**
 * 处理列表鼠标悬停与键盘导航交接去重：
 * 忽略键盘滚屏在静止指针下合成的同坐标 mousemove，仅在真实指针移动时接管 hover。
 */
export function resolveListPointerHover(prevPtr, nextPtr, kbNav = false) {
  const x = nextPtr?.x ?? null;
  const y = nextPtr?.y ?? null;
  if (prevPtr && prevPtr.x === x && prevPtr.y === y) {
    return { ignore: true, nextPtr: prevPtr, clearKbNav: false };
  }
  const hadPrev = Boolean(prevPtr && prevPtr.x !== null && prevPtr.y !== null);
  const updated = { x, y };
  if (kbNav && !hadPrev) {
    return { ignore: true, nextPtr: updated, clearKbNav: false };
  }
  return { ignore: false, nextPtr: updated, clearKbNav: true };
}

/**
 * 统一处理 Agent 会话选择列表的键盘导航（ArrowDown / ArrowUp 循环切换，Enter 确认当前高亮项）。
 */
export function handleSessionListKeyDown(event, {
  activeIndex = 0,
  sessions = [],
  canCreate = false,
  hasActions = false,
  onMove = null,
  onSelectSession = null,
  onCreate = null,
  onOpenLink = null,
} = {}) {
  if (!event || event.defaultPrevented || event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229) return false;
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  const navCount = sessions.length + (canCreate ? 1 : 0) + (hasActions ? 1 : 0);
  if (navCount <= 0) return false;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault?.();
    event.stopPropagation?.();
    onMove?.(resolveNextListIndex(activeIndex, event.key, navCount));
    return true;
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault?.();
    event.stopPropagation?.();
    const safeIdx = Math.max(0, Math.min(activeIndex, navCount - 1));
    if (safeIdx < sessions.length) onSelectSession?.(sessions[safeIdx]);
    else if (canCreate && safeIdx === sessions.length) onCreate?.();
    else if (hasActions) onOpenLink?.();
    return true;
  }
  return false;
}
