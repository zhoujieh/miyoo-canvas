function truncateText(value, maxLen = 40) {
  const cleaned = String(value ?? '').replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function sanitizeProjectLabel(projectName) {
  return truncateText(projectName, 60);
}

function describeChangeItem(item) {
  if (!item || typeof item !== 'object') return '一处画板修改';
  const board = truncateText(item.sceneTitle || item.sceneId || '画板', 24);
  const target = truncateText(item.elementText || '', 18);
  const where = target ? `${board}「${target}」` : board;
  if (item.kind === 'style') {
    const prop = truncateText(item.label || item.prop || '样式', 20);
    const before = truncateText(item.before ?? '原值', 16);
    const after = truncateText(item.after ?? '新值', 16);
    const note = truncateText(item.note || '', 30);
    return `${where}：将 ${prop} 从 ${before} 改为 ${after}${note ? `（${note}）` : ''}`;
  }
  const comment = truncateText(item.text || item.note || '按评论要求修改', 50);
  return `${where}：${comment}`;
}

export function isAgentIdleFromPreflight(preflight) {
  const data = preflight?.data;
  if (!data || typeof data !== 'object') return false;
  const status = String(
    data.status ?? data.state ?? data.agent?.status ?? data.session?.status ?? '',
  ).trim().toLowerCase();
  return status === 'done' || status === 'idle' || status === 'completed';
}

export async function getCachedPreflight(adapter, routing, preflightCache, sanitizeError) {
  const key = adapter.getTargetCacheKey(routing);
  if (!key || !adapter.canInspectTarget) return null;
  let preflight = preflightCache.get(key);
  if (!preflight) {
    try {
      preflight = await adapter.inspectTarget(routing);
    } catch (err) {
      preflight = {
        ok: false,
        definiteNotSent: true,
        unconfirmed: false,
        reason: 'preflight_failed',
        message: sanitizeError(err?.message, '宿主会话预检异常，消息尚未发出'),
      };
    }
    if (preflight && !preflight.ok) {
      preflight = { ...preflight, definiteNotSent: preflight.definiteNotSent !== false, unconfirmed: false };
    }
    preflightCache.set(key, preflight);
  }
  return preflight;
}

/**
 * 生成面向 Agent 的自然中文唤醒消息：
 * - 先写改哪里、怎么改（最多列 3 条，超出写「等 N 处」）；
 * - 不包含 batchId、agentId、payloadHash 等机器字段，不暴露 canvas/changes.json 路径；
 * - 明确要求通过 MiYoo MCP 工具领取并逐项回报。
 */
export function formatWakeupBatchMessage({
  projectName = null,
  frozenItems = [],
  sharedGuidances = [],
  isReminder = false,
} = {}) {
  const items = Array.isArray(frozenItems) ? frozenItems : [];
  const safeName = sanitizeProjectLabel(projectName);
  const prefix = safeName ? `「${safeName}」` : '当前项目';
  const header = isReminder
    ? `${prefix}还有 ${items.length || 1} 处待处理的画板修改：`
    : `${prefix}有新的画板修改需求：`;

  const lines = items.slice(0, 3).map((item, idx) => `${idx + 1}. ${describeChangeItem(item)}`);
  if (items.length > 3) {
    lines.push(`……等 ${items.length} 处修改。`);
  }

  const sharedPart = Array.isArray(sharedGuidances) && sharedGuidances.length
    ? `其中含 ${sharedGuidances.length} 项共享样式，请优先改共享源头（若说明要求只改当前元素则以说明为准）。`
    : '';

  const toolPart = '请使用 MiYoo 工具（miyoo_get_changes / miyoo_ack_changes / miyoo_report_changes）领取修改单并逐项回报进度，不要直接读取或修改修改单文件，否则画板无法显示进度、光效与完成态。';

  return [header, ...lines, sharedPart, toolPart].filter(Boolean).join('\n');
}

export function resolveAutoBatchIdForAck(batches, agentId) {
  const mine = (batches ?? []).filter(b => b && b.agentId === agentId);
  const pending = mine.find(b => ['notified', 'sending', 'unconfirmed'].includes(b.status));
  if (pending) return pending.batchId;
  const acked = mine.find(b => b.status === 'acked');
  return acked ? acked.batchId : null;
}

export function resolveAutoBatchIdForReport(batches, agentId, results = []) {
  const mine = (batches ?? []).filter(b => b && b.agentId === agentId);
  const resultIds = new Set((results ?? []).map(r => r?.id).filter(Boolean));
  const ackedList = mine.filter(b => b.status === 'acked');
  if (ackedList.length) {
    const matched = ackedList.find(b => (b.frozenItems ?? []).some(fi => resultIds.has(fi.id)));
    return (matched ?? ackedList[0]).batchId;
  }
  const doneMatch = mine.find(b => b.status === 'done' && (b.frozenItems ?? []).some(fi => resultIds.has(fi.id)));
  if (doneMatch) return doneMatch.batchId;
  const notified = mine.find(b => ['notified', 'sending', 'unconfirmed'].includes(b.status));
  return notified ? notified.batchId : null;
}
