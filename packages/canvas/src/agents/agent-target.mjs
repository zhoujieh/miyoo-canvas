/**
 * 根据当前已连接 Agent、在场光标及修改单条目自动选择发送对象。
 * 优先级：正在处理该画板的 > 上次处理该画板的 > 唯一连接的 > 弹出左下角头像点选；
 * 若无可用连接且未配置传统 agentBindings，则降级为「复制修改说明」。
 */
export function selectChangeSheetTarget({
  agents = [],
  items = [],
  bindingSummary = null,
} = {}) {
  if (bindingSummary?.bound && bindingSummary?.explicit) {
    return { mode: 'legacy_binding', agentId: bindingSummary.agentId ?? null, candidates: [] };
  }
  if (bindingSummary?.explicitConflict) {
    return { mode: 'legacy_binding', agentId: null, candidates: [] };
  }
  const wakeable = agents.filter(agent => agent && agent.canWake);
  if (!wakeable.length) {
    if (bindingSummary?.bound) {
      return { mode: 'legacy_binding', agentId: null, candidates: [] };
    }
    return { mode: 'copy', agentId: null, candidates: [] };
  }

  const itemSceneIds = new Set(items.map(item => item.sceneId).filter(Boolean));
  const itemBoardIds = new Set(items.map(item => item.boardId ?? item.sceneId).filter(Boolean));

  const workingMatch = wakeable.filter(agent =>
    agent.working && (
      (agent.boardId && itemBoardIds.has(agent.boardId))
      || (agent.sceneId && itemSceneIds.has(agent.sceneId))
    ),
  );
  if (workingMatch.length === 1) {
    return { mode: 'auto', agentId: workingMatch[0].agentId, agent: workingMatch[0], candidates: wakeable };
  }

  const lastMatch = wakeable.filter(agent =>
    (agent.lastBoardId && itemBoardIds.has(agent.lastBoardId))
    || (agent.lastSceneId && itemSceneIds.has(agent.lastSceneId)),
  );
  if (lastMatch.length === 1) {
    return { mode: 'auto', agentId: lastMatch[0].agentId, agent: lastMatch[0], candidates: wakeable };
  }

  if (wakeable.length === 1) {
    return { mode: 'auto', agentId: wakeable[0].agentId, agent: wakeable[0], candidates: wakeable };
  }

  return { mode: 'pick', agentId: null, candidates: wakeable };
}

/**
 * 合并已连接 Agent 登记列表与实时在场光标状态。
 */
export function mergeConnectedAndPresence(connectedAgents = [], presenceAgents = []) {
  const presenceById = new Map(presenceAgents.map(agent => [agent.agentId, agent]));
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
      canWake: Boolean(conn.canWake),
      working: Boolean(live && live.action !== 'idle'),
    });
  }

  for (const live of presenceAgents) {
    if (!live?.agentId || seen.has(live.agentId)) continue;
    merged.push({
      ...live,
      agentType: live.agentType ?? null,
      canWake: false,
      working: live.action !== 'idle',
    });
  }

  return merged;
}

/**
 * 为同名多会话 Agent 补充区分用序号与当前/最近处理目标。
 */
export function formatAgentSessionLabels(agents = []) {
  const nameCounts = new Map();
  for (const agent of agents) {
    const base = agent?.name || agent?.agentId || 'Agent';
    nameCounts.set(base, (nameCounts.get(base) ?? 0) + 1);
  }
  const seen = new Map();
  return agents.map(agent => {
    const base = agent?.name || agent?.agentId || 'Agent';
    const count = nameCounts.get(base) ?? 0;
    const nextIndex = (seen.get(base) ?? 0) + 1;
    seen.set(base, nextIndex);
    const displayName = count > 1 ? `${base} #${nextIndex}` : base;
    const activeTarget = agent?.boardTitle || agent?.sceneTitle || null;
    const recentTarget = agent?.lastBoardTitle || agent?.lastSceneTitle || null;
    return {
      ...agent,
      displayName,
      sessionIndex: count > 1 ? nextIndex : null,
      activeTarget,
      recentTarget,
    };
  });
}

/**
 * 提取头像显示用的类型首字母（不使用第三方品牌 Logo）。
 */
export function agentAvatarInitial(agent) {
  const source = (agent?.agentType || agent?.name || agent?.agentId || 'A').trim();
  const match = /[A-Za-z0-9\u4e00-\u9fa5]/.exec(source);
  return match ? match[0].toUpperCase() : 'A';
}

/**
 * 生成任何 Agent 都能直接看懂并执行的完整修改说明文本。
 */
export function formatChangeSheetCopyText({
  projectName = '',
  projectId = '',
  items = [],
} = {}) {
  const activeItems = items.filter(item =>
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
    group.forEach((item, index) => {
      const target = item.elementText || item.selector || '页面元素';
      if (item.kind === 'style') {
        const tokenPart = item.token ? ` [token: ${item.token.reference ?? item.token}]` : '';
        const notePart = item.note ? `；说明：${item.note}` : '';
        lines.push(`${index + 1}. [样式] ${target} (${item.selector || '-'})：${item.label || item.prop} ${item.before ?? '—'} → ${item.after ?? '—'}${tokenPart}${notePart}`);
      } else if (item.kind === 'comment') {
        const replies = (item.replies ?? []).map(r => r.text).filter(Boolean);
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
