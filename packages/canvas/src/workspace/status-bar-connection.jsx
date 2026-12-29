// @ts-check
import React from 'react';
import {
  Avatar as RawAvatar,
  AvatarGroup as RawAvatarGroup,
  AvatarGroupOverflow as RawAvatarGroupOverflow,
  StatusDot as RawStatusDot,
} from '../ui/controls';
import { resolveAgentBrand } from '../agents/agent-target.mjs';
import { getBrandAvatarDataUrl } from '../ui/icons';

const Avatar = /** @type {import('react').ComponentType<any>} */ (RawAvatar);
const AvatarGroup = /** @type {import('react').ComponentType<any>} */ (RawAvatarGroup);
const AvatarGroupOverflow = /** @type {import('react').ComponentType<any>} */ (RawAvatarGroupOverflow);
const StatusDot = /** @type {import('react').ComponentType<any>} */ (RawStatusDot);

/** @param {any} agent */
function resolveAgentAvatarSrc(agent) {
  const raw = typeof agent?.avatarUrl === 'string' && agent.avatarUrl.trim()
    ? agent.avatarUrl.trim()
    : (typeof agent?.avatar === 'string' && agent.avatar.trim() ? agent.avatar.trim() : '');
  if (raw) return raw;
  const brand = agent?.brand ?? resolveAgentBrand(agent)?.brand;
  return getBrandAvatarDataUrl(brand);
}

/** @param {{ connected?: boolean, hasAgents?: boolean, agents?: any[], activeCount?: number }} props */
export function ConnectionStatus({ connected, hasAgents = false, agents = [], activeCount = 0 }) {
  const isConnected = Boolean(connected);
  const list = Array.isArray(agents) ? agents : [];
  if (!isConnected) {
    return (
      <span className="workspace-status-connection" data-connected="false"
        role="status" aria-label="服务断开" title="本地画布服务断开">
        <StatusDot variant="error" label="服务断开" />
        <span className="workspace-status-label">服务断开</span>
      </span>
    );
  }
  const showAgents = list.length > 0 || hasAgents;
  if (!showAgents) {
    return (
      <span className="workspace-status-connection" data-connected="true"
        role="status" aria-label="服务正常" title="本地画布服务正常">
        <StatusDot variant="success" label="服务正常" />
        <span className="workspace-status-label">服务正常</span>
      </span>
    );
  }
  const visible = list.slice(0, 3);
  const overflow = list.length > 3 ? list.length - 3 : 0;
  const names = list.map(a => a?.displayName || a?.name || a?.agentId).filter(Boolean);
  const label = activeCount > 0
    ? (list.length > 1 ? `${activeCount} Agent 处理中` : `${names[0] || 'Agent'} 处理中`)
    : (list.length > 1 ? `${list.length} Agent 已连接` : 'Agent 已连接');
  const title = names.length > 0 ? names.join('、') : label;
  return (
    <span className="workspace-status-connection" data-connected="true"
      data-active={activeCount > 0 ? 'true' : undefined}
      role="status" aria-label={label} title={title}>
      {activeCount > 0 && <StatusDot variant="accent" isPulsing label={label} />}
      {visible.length > 0 && (
        <AvatarGroup size={16}>
          {visible.map((agent, idx) => {
            const name = agent?.displayName || agent?.name || agent?.agentId || 'Agent';
            const src = resolveAgentAvatarSrc(agent);
            return (
              <Avatar
                key={agent?.agentId || agent?.id || `${name}-${idx}`}
                size={16}
                name={name}
                src={src || undefined}
                tooltip={name}
              />
            );
          })}
          {overflow > 0 && <AvatarGroupOverflow count={overflow} />}
        </AvatarGroup>
      )}
      <span className="workspace-status-label">{label}</span>
    </span>
  );
}
