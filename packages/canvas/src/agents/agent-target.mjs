// @ts-check
export const AGENT_BRAND_RULES = Object.freeze([
  Object.freeze({ brand: 'claude', label: 'Claude', pattern: /claude|anthropic/i }),
  Object.freeze({ brand: 'antigravity', label: 'Antigravity', pattern: /antigravity|\bagy\b/i }),
  Object.freeze({ brand: 'codex', label: 'Codex', pattern: /codex|openai/i }),
  Object.freeze({ brand: 'cursor', label: 'Cursor', pattern: /cursor/i }),
  Object.freeze({ brand: 'copilot', label: 'Copilot', pattern: /copilot/i }),
  Object.freeze({ brand: 'grok', label: 'Grok', pattern: /grok|\bxai\b/i }),
  Object.freeze({ brand: 'pi', label: 'Pi', pattern: /(?:^|[\s/:_-])pi(?:$|[\s/:_-])/i }),
]);

const BRAND_RULES = AGENT_BRAND_RULES;

function sanitizeAgentLabel(/** @type {any} */ raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
}

function sanitizeSessionTitle(/** @type {any} */ raw, maxLen = 60) {
  const cleaned = sanitizeAgentLabel(raw).replace(/\s+/g, ' ');
  if (!cleaned) return null;
  return [...cleaned].slice(0, maxLen).join('');
}

/**
 * 根据 MCP clientInfo.name / agentType / name 识别 Agent 品牌，认不出时返回清洗后的名称兜底。
 */
export function resolveAgentBrand(/** @type {any} */ agent) {
  const candidates = [
    agent?.clientInfo?.name,
    agent?.agentType,
    agent?.name,
  ].map(sanitizeAgentLabel).filter(Boolean);

  for (const candidate of candidates) {
    const matched = BRAND_RULES.find(rule => rule.pattern.test(candidate));
    if (matched) {
      return { brand: matched.brand, label: matched.label };
    }
  }

  const fallback = candidates[0] || sanitizeAgentLabel(agent?.agentId) || 'Agent';
  return { brand: null, label: fallback };
}

function collectIdSet(/** @type {any} */ primary, /** @type {any} */ extraList) {
  const set = new Set();
  if (primary) set.add(primary);
  if (Array.isArray(extraList)) {
    for (const value of extraList) {
      if (value) set.add(value);
    }
  }
  return set;
}

function setsIntersect(/** @type {any} */ a, /** @type {any} */ b) {
  for (const value of a) {
    if (b.has(value)) return true;
  }
  return false;
}

/**
 * 根据当前已连接 Agent、场景分组绑定、在场光标及修改单条目自动选择发送对象。
 * 优先级：正在处理该画板的 > 分组绑定 > 持久化/最近处理该画板的 > 唯一连接的 > 在右侧工具栏 Agent 面板中指定；
 * 若跨分组条目分别命中多个已绑定会话，则返回 mode: 'split' 由服务端自动拆批派发；
 * 若无可用连接且未配置传统 agentBindings，则降级为「复制修改说明」。
 */
export function selectChangeSheetTarget(/** @type {any} */ {
  agents = [],
  items = [],
  bindingSummary = null,
  boardOwners = null,
  groupOf = null,
} = {}) {
  if (bindingSummary?.bound && bindingSummary?.explicit) {
    return { mode: 'legacy_binding', agentId: bindingSummary.agentId ?? null, candidates: [] };
  }
  if (bindingSummary?.explicitConflict) {
    return { mode: 'legacy_binding', agentId: null, candidates: [] };
  }
  const wakeable = agents.filter((/** @type {any} */ agent) => agent && agent.canWake);
  if (!wakeable.length) {
    if (bindingSummary?.bound) {
      return { mode: 'legacy_binding', agentId: null, candidates: [] };
    }
    return { mode: 'copy', agentId: null, candidates: [] };
  }

  if (typeof groupOf === 'function' && items.length > 0) {
    const matchedGroupAgents = new Map();
    let allMatched = true;
    for (const item of items) {
      const rawGroup = item?.sceneId ? groupOf(item.sceneId) : null;
      const normalizedGroup = !rawGroup || rawGroup === ':ungrouped' || rawGroup === ':overview' ? null : rawGroup;
      const hit = wakeable.find((/** @type {any} */ agent) => Array.isArray(agent.groupIds) && agent.groupIds.includes(normalizedGroup));
      if (hit) matchedGroupAgents.set(hit.agentId, hit);
      else allMatched = false;
    }
    if (allMatched && matchedGroupAgents.size === 1) {
      const only = [...matchedGroupAgents.values()][0];
      return { mode: 'auto', agentId: only.agentId, agent: only, candidates: wakeable };
    }
    if (allMatched && matchedGroupAgents.size > 1) {
      return { mode: 'split', agentId: null, targetCount: matchedGroupAgents.size, candidates: wakeable };
    }
  }

  const itemSceneIds = new Set(items.map((/** @type {any} */ item) => item.sceneId).filter(Boolean));
  const itemBoardIds = new Set(items.map((/** @type {any} */ item) => item.boardId ?? item.sceneId).filter(Boolean));

  const workingMatch = wakeable.filter((/** @type {any} */ agent) =>
    agent.working && (
      (agent.boardId && itemBoardIds.has(agent.boardId))
      || (agent.sceneId && itemSceneIds.has(agent.sceneId))
    ),
  );
  if (workingMatch.length === 1) {
    return { mode: 'auto', agentId: workingMatch[0].agentId, agent: workingMatch[0], candidates: wakeable };
  }

  if (boardOwners && typeof boardOwners === 'object') {
    const ownerIds = new Set();
    for (const id of [...itemBoardIds, ...itemSceneIds]) {
      const owner = boardOwners[id];
      const ownerAgentId = typeof owner === 'string' ? owner : owner?.agentId;
      if (ownerAgentId) ownerIds.add(ownerAgentId);
      if (typeof owner === 'object' && owner?.sessionAgentId) ownerIds.add(owner.sessionAgentId);
    }
    const persistedMatches = wakeable.filter((/** @type {any} */ agent) => ownerIds.has(agent.agentId));
    if (persistedMatches.length === 1) {
      return { mode: 'auto', agentId: persistedMatches[0].agentId, agent: persistedMatches[0], candidates: wakeable };
    }
  }

  const ownedMatch = wakeable.filter((/** @type {any} */ agent) =>
    setsIntersect(collectIdSet(null, agent.ownedBoardIds), itemBoardIds)
    || setsIntersect(collectIdSet(null, agent.ownedSceneIds), itemSceneIds),
  );
  if (ownedMatch.length === 1) {
    return { mode: 'auto', agentId: ownedMatch[0].agentId, agent: ownedMatch[0], candidates: wakeable };
  }

  const lastMatch = wakeable.filter((/** @type {any} */ agent) =>
    setsIntersect(collectIdSet(agent.lastBoardId, agent.recentBoardIds), itemBoardIds)
    || setsIntersect(collectIdSet(agent.lastSceneId, agent.recentSceneIds), itemSceneIds),
  );
  if (lastMatch.length === 1) {
    return { mode: 'auto', agentId: lastMatch[0].agentId, agent: lastMatch[0], candidates: wakeable };
  }

  if (wakeable.length === 1) {
    const only = wakeable[0];
    const hasExplicitGroups = Array.isArray(only.groupIds) && only.groupIds.length > 0;
    if (typeof groupOf === 'function' && items.length > 0) {
      const normalizedItemGroups = items.map((/** @type {any} */ item) => {
        const raw = item?.sceneId ? groupOf(item.sceneId) : null;
        return !raw || raw === ':ungrouped' || raw === ':overview' ? null : raw;
      });
      const boundToOtherScene = hasExplicitGroups
        && normalizedItemGroups.some((/** @type {any} */ group) => !only.groupIds.includes(group));
      const hasUnboundNamedScene = normalizedItemGroups.some((/** @type {any} */ group) => group !== null)
        && (!hasExplicitGroups || normalizedItemGroups.some((/** @type {any} */ group) => !only.groupIds.includes(group)));
      if (boundToOtherScene || hasUnboundNamedScene) {
        return { mode: 'pick', agentId: null, candidates: wakeable };
      }
    }
    return { mode: 'auto', agentId: only.agentId, agent: only, candidates: wakeable };
  }

  return { mode: 'pick', agentId: null, candidates: wakeable };
}

/**
 * 解析当前明确将接单的 Agent（含品牌与会话序号展示信息）；未知或需多选时返回 null。
 */
export function resolveDispatchTargetAgent(/** @type {any} */ {
  agents = [],
  items = [],
  bindingSummary = null,
  boardOwners = null,
  selectedAgentId = null,
  sceneId = null,
  boardId = null,
  groupOf = null,
} = {}) {
  const labeledAgents = formatAgentSessionLabels(agents);
  const findOrSynthesizeBound = () => {
    if (!bindingSummary?.bound) return null;
    if (bindingSummary.agentId) {
      const matched = labeledAgents.find((/** @type {any} */ agent) => agent.agentId === bindingSummary.agentId);
      if (matched) return matched;
    }
    if (!bindingSummary.agentId && !bindingSummary.label && !bindingSummary.agentLabel) return null;
    return formatAgentSessionLabels([{
      agentId: bindingSummary.agentId || 'bound-agent',
      name: bindingSummary.agentLabel || bindingSummary.label || bindingSummary.agentId,
      canWake: true,
    }])[0];
  };

  if (bindingSummary?.bound && bindingSummary?.explicit) {
    return findOrSynthesizeBound();
  }
  if (bindingSummary?.explicitConflict) {
    return null;
  }

  const wakeable = labeledAgents.filter((/** @type {any} */ agent) => agent && agent.canWake);
  if (selectedAgentId) {
    const selected = wakeable.find((/** @type {any} */ agent) => agent.agentId === selectedAgentId);
    if (selected) return selected;
  }

  const scopedItems = items.length
    ? items
    : (sceneId || boardId ? [{ sceneId: sceneId ?? boardId, boardId: boardId ?? sceneId }] : []);
  const resolution = selectChangeSheetTarget({
    agents: labeledAgents,
    items: scopedItems,
    bindingSummary,
    boardOwners,
    groupOf,
  });
  if (resolution.mode === 'auto' && resolution.agent) {
    return resolution.agent;
  }
  if (resolution.mode === 'legacy_binding') {
    return findOrSynthesizeBound();
  }
  return null;
}

/**
 * 合并已连接 Agent 登记列表与实时在场光标状态。
 */
export function mergeConnectedAndPresence(/** @type {any} */ connectedAgents = [], /** @type {any} */ presenceAgents = []) {
  const presenceById = new Map(presenceAgents.map((/** @type {any} */ agent) => [agent.agentId, agent]));
  const seen = new Set();
  const merged = [];

  for (const conn of connectedAgents) {
    if (!conn?.agentId) continue;
    seen.add(conn.agentId);
    const live = presenceById.get(conn.agentId);
    merged.push({
      ...conn,
      ...(live ?? {}),
      agentId: conn.agentId,
      agentType: conn.agentType ?? live?.agentType ?? null,
      name: conn.name || live?.name || conn.agentId,
      color: conn.color ?? live?.color,
      sessionTitle: live?.sessionTitle || conn.sessionTitle || null,
      canWake: Boolean(conn.canWake),
      launching: Boolean(conn.launching) && !live,
      working: Boolean(live ? live.action !== 'idle' : (conn.working || conn.launching)),
    });
  }

  for (const live of presenceAgents) {
    if (!live?.agentId || seen.has(live.agentId)) continue;
    merged.push({
      ...live,
      agentType: live.agentType ?? null,
      sessionTitle: live.sessionTitle ?? null,
      canWake: false,
      working: live.action !== 'idle',
    });
  }

  return merged;
}

/**
 * 为同品牌多会话 Agent 补充区分用序号，并保留品牌名、会话标题与精简画板/状态目标。
 */
export function formatAgentSessionLabels(/** @type {any} */ agents = []) {
  const resolved = agents.map((/** @type {any} */ agent) => resolveAgentBrand(agent));
  const labelCounts = new Map();
  for (const item of resolved) {
    labelCounts.set(item.label, (labelCounts.get(item.label) ?? 0) + 1);
  }
  const seen = new Map();
  return agents.map((/** @type {any} */ agent, /** @type {any} */ index) => {
    const { brand, label } = resolved[index];
    const count = labelCounts.get(label) ?? 0;
    const nextIndex = (seen.get(label) ?? 0) + 1;
    seen.set(label, nextIndex);
    const displayName = count > 1 ? `${label} #${nextIndex}` : label;
    const activeTarget = agent?.boardTitle || agent?.sceneTitle || null;
    const recentTarget = agent?.lastBoardTitle || agent?.lastSceneTitle || null;
    const sessionTitle = sanitizeSessionTitle(agent?.sessionTitle);
    return {
      ...agent,
      brand,
      brandLabel: label,
      displayName,
      sessionIndex: count > 1 ? nextIndex : null,
      sessionTitle,
      activeTarget,
      recentTarget,
    };
  });
}

/**
 * 提取头像显示用的类型首字母（不使用第三方品牌 Logo）。
 */
export function agentAvatarInitial(/** @type {any} */ agent) {
  const source = (agent?.agentType || agent?.name || agent?.agentId || 'A').trim();
  const match = /[A-Za-z0-9\u4e00-\u9fa5]/.exec(source);
  return match ? match[0].toUpperCase() : 'A';
}

/**
 * 生成任何 Agent 都能直接看懂并执行的完整修改说明文本。
 */
export function formatChangeSheetCopyText(/** @type {any} */ {
  projectName = '',
  projectId = '',
  items = [],
} = {}) {
  const activeItems = items.filter((/** @type {any} */ item) =>
    !item.removedFromSource
    && !item.legacyResolved
    && item.status !== 'verified',
  );
  const title = projectName ? `${projectName}${projectId ? ` (${projectId})` : ''}` : (projectId || '当前项目');
  const lines = [
    `[MiYoo 修改单] 项目：${title}`,
    `共有 ${activeItems.length} 项待修改：`,
  ];

  const byScene = new Map();
  for (const item of activeItems) {
    const key = `${item.sceneTitle || item.sceneId || '未命名画板'}|${item.route || ''}`;
    if (!byScene.has(key)) byScene.set(key, []);
    byScene.get(key).push(item);
  }

  for (const [key, group] of byScene) {
    const [sceneTitle, route] = key.split('|');
    lines.push('');
    lines.push(`## 画板：${sceneTitle}${route ? ` (${route})` : ''}`);
    group.forEach((/** @type {any} */ item, /** @type {any} */ index) => {
      const target = item.elementText || item.selector || '页面元素';
      if (item.kind === 'style') {
        const tokenPart = item.token ? ` [token: ${item.token.reference ?? item.token}]` : '';
        const isShared = item.scopeMode === 'rule' || item.scopeMode === 'fallback';
        const sharedPart = isShared
          ? `；改共享源头（组件/样式类/设计变量，勿硬写元素；若备注/说明要求只改这一个，以说明为准），命中规则：${item.ruleSelector || '同类降级匹配'}，受影响个数：${item.affectedCount ?? 1}，涉及画板：${(item.affectedScenes ?? [item.sceneId]).join('、')}`
          : '';
        const notePart = item.note ? `；说明：${item.note}` : '';
        lines.push(`${index + 1}. [样式] ${target} (${item.selector || '-'})：${item.label || item.prop} ${item.before ?? '—'} → ${item.after ?? '—'}${tokenPart}${sharedPart}${notePart}`);
      } else if (item.kind === 'comment') {
        const replies = (item.replies ?? []).map((/** @type {any} */ r) => r.text).filter(Boolean);
        const replyPart = replies.length ? `（补充：${replies.join(' / ')}）` : '';
        lines.push(`${index + 1}. [评论] ${target}：${item.text || ''}${replyPart}`);
      } else {
        lines.push(`${index + 1}. [${item.kind || '修改'}] ${item.title || item.summary || item.id}`);
      }
    });
  }

  lines.push('');
  lines.push('请查看项目中的 canvas/changes.json 与对应页面源码完成修改，并在完成后同步更新画板。');
  return lines.join('\n');
}
