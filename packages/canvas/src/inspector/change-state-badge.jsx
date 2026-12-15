import React from 'react';
import { AgentBrandGlyph, Glyph } from '../ui/icons';
import { UNIFIED_CHANGE_STATE, UNIFIED_STATE_LABELS, resolveUnifiedChangeItemState } from './change-sheet-model.mjs';
import { agentDisplayColor } from '../agents/agent-palette.mjs';

const ACTIVE_PIN_STATES = new Set([
  UNIFIED_CHANGE_STATE.QUEUED,
  UNIFIED_CHANGE_STATE.PROCESSING,
  UNIFIED_CHANGE_STATE.AWAITING_VERIFY,
]);

/**
 * 读取条目的统一四态视觉元数据（仅包含状态、品牌图标与颜色，不含状态文字）。
 */
export function resolveItemUnifiedDisplay(item) {
  if (!item || typeof item !== 'object') return null;
  if (item.removedFromSource || item.legacyResolved) return null;
  const resolved = item.unifiedState
    ? { unifiedState: item.unifiedState, agent: item.agent ?? null, batch: item.batch ?? null }
    : resolveUnifiedChangeItemState(item);
  const unifiedState = resolved?.unifiedState;
  if (!unifiedState || !ACTIVE_PIN_STATES.has(unifiedState)) return null;

  const agent = resolved?.agent ?? item.agent ?? null;
  const color = unifiedState === UNIFIED_CHANGE_STATE.PROCESSING && agent
    ? agentDisplayColor({
        agentId: agent.agentId,
        name: agent.agentLabel,
        color: agent.color,
      })
    : null;

  return {
    unifiedState,
    agent,
    color,
    batch: resolved?.batch ?? item.batch ?? null,
  };
}

export function UnifiedStateGlyph({ unifiedState, agent = null, size = 12 }) {
  if (unifiedState === UNIFIED_CHANGE_STATE.QUEUED) {
    return <Glyph name="Clock" size={size} />;
  }
  if (unifiedState === UNIFIED_CHANGE_STATE.PROCESSING) {
    if (agent?.brand) {
      return <AgentBrandGlyph brand={agent.brand} size={size} />;
    }
    return <Glyph name="Activity" size={size} />;
  }
  if (unifiedState === UNIFIED_CHANGE_STATE.AWAITING_VERIFY) {
    return <Glyph name="Check" size={size} />;
  }
  return null;
}

/**
 * 统一四态图标徽章（纯图标+颜色，不显示状态文字）。
 */
export function UnifiedStateBadge({ item, className = 'ui-change-state-badge', size = 12 }) {
  const display = resolveItemUnifiedDisplay(item);
  if (!display) return null;
  const label = UNIFIED_STATE_LABELS[display.unifiedState] ?? '';
  return <span
    className={className}
    data-unified-state={display.unifiedState}
    data-agent-brand={display.agent?.brand || undefined}
    style={display.color ? { '--agent-color': display.color } : undefined}
    role="img"
    aria-label={label}>
    <UnifiedStateGlyph unifiedState={display.unifiedState} agent={display.agent} size={size} />
  </span>;
}
