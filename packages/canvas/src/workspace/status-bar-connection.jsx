// @ts-check
import React, { useState } from 'react';
import {
  Avatar as RawAvatar,
  AvatarGroup as RawAvatarGroup,
  AvatarGroupOverflow as RawAvatarGroupOverflow,
  Divider as RawDivider,
  HStack,
  Popover as RawPopover,
  Text as RawText,
  VStack,
} from '../ui/controls';
import { ListRow as RawListRow } from '../ui';
import { Glyph as RawGlyph, getBrandAvatarDataUrl } from '../ui/icons';
import { resolveAgentBrand } from '../agents/agent-target.mjs';

const Avatar = /** @type {import('react').ComponentType<any>} */ (RawAvatar);
const AvatarGroup = /** @type {import('react').ComponentType<any>} */ (RawAvatarGroup);
const AvatarGroupOverflow = /** @type {import('react').ComponentType<any>} */ (RawAvatarGroupOverflow);
const Divider = /** @type {import('react').ComponentType<any>} */ (RawDivider);
const Popover = /** @type {import('react').ComponentType<any>} */ (RawPopover);
const Text = /** @type {import('react').ComponentType<any>} */ (RawText);
const ListRow = /** @type {import('react').ComponentType<any>} */ (RawListRow);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);

/** @param {any} agent */
function resolveAgentAvatarSrc(agent) {
  const raw = typeof agent?.avatarUrl === 'string' && agent.avatarUrl.trim()
    ? agent.avatarUrl.trim()
    : (typeof agent?.avatar === 'string' && agent.avatar.trim() ? agent.avatar.trim() : '');
  if (raw) return raw;
  const brand = agent?.brand ?? resolveAgentBrand(agent)?.brand;
  return getBrandAvatarDataUrl(brand);
}

/** @param {any} agent */
function isAgentWorking(agent) {
  return Boolean(agent?.status === 'working' || agent?.status === 'busy' || agent?.active || agent?.working);
}

/** @param {any} props */
function ServiceConnectionMenu({ open, setOpen, connected, onReload }) {
  const tone = connected ? 'success' : 'error';
  const icon = connected ? 'Wifi' : 'WifiOff';
  const statusText = connected ? '服务正常' : '服务断开';
  const statusTitle = connected ? '本地画布服务正常' : '本地画布服务断开';
  const noteText = connected
    ? '本地服务运行正常，当前暂无已连接 Agent'
    : '无法连接本地服务，请确认进程正常运行后刷新';

  return (
    <Popover
      label="本地画布服务状态"
      placement="above"
      alignment="end"
      width={260}
      padding={2}
      isOpen={open}
      onOpenChange={setOpen}
      content={open && (
        <VStack gap={1.5} className="workspace-status-popover" data-testid="workspace-connection-popover">
          <HStack align="center" justify="between" gap={2} className="workspace-status-popover-head">
            <HStack align="center" gap={1.5}>
              <span className="workspace-status-icon" data-status-tone={tone}>
                <Glyph name={icon} size={14} />
              </span>
              <VStack gap={0}>
                <Text size="sm" weight="medium">本地画布服务</Text>
                <Text size="xs" color={connected ? 'secondary' : 'danger'}>{statusText}</Text>
              </VStack>
            </HStack>
          </HStack>
          <Text size="xs" color="secondary" className="workspace-status-popover-note">{noteText}</Text>
          <Divider />
          <VStack gap={0.5} className="workspace-status-menu-list">
            <ListRow
              compact
              className="workspace-status-menu-row"
              data-testid="workspace-connection-refresh"
              icon={<Glyph name="RefreshCw" size={13} />}
              text="刷新页面连接"
              onClick={onReload}
            />
          </VStack>
        </VStack>
      )}
    >
      <button
        type="button"
        className="workspace-status-connection"
        data-connected={connected ? 'true' : 'false'}
        data-testid="workspace-status-connection"
        role="status"
        aria-label={statusText}
        aria-expanded={open}
        title={statusTitle}
      >
        <span className="workspace-status-icon" data-status-tone={tone}>
          <Glyph name={icon} size={13} />
        </span>
        <span className="workspace-status-label">{statusText}</span>
      </button>
    </Popover>
  );
}

/** @param {any} props */
function AgentConnectionMenu({ open, setOpen, list, activeCount }) {
  const visible = list.slice(0, 3);
  const overflow = list.length > 3 ? list.length - 3 : 0;
  const names = list.map((/** @type {any} */ a) => a?.displayName || a?.name || a?.agentId).filter(Boolean);
  const label = activeCount > 0
    ? (list.length > 1 ? `${activeCount} Agent 处理中` : `${names[0] || 'Agent'} 处理中`)
    : (list.length > 1 ? `${list.length} Agent 已连接` : 'Agent 已连接');
  const title = names.length > 0 ? names.join('、') : label;

  return (
    <Popover
      label="已连接 Agent 列表"
      placement="above"
      alignment="end"
      width={260}
      padding={2}
      isOpen={open}
      onOpenChange={setOpen}
      content={open && (
        <VStack gap={1.5} className="workspace-status-popover" data-testid="workspace-connection-popover">
          <HStack align="center" justify="between" gap={2} className="workspace-status-popover-head">
            <Text size="xs" color="tertiary" className="workspace-status-popover-group-label">已连接 Agent</Text>
            <Text size="xs" color="secondary">{list.length > 0 ? `${list.length} 个` : '在线'}</Text>
          </HStack>
          <Divider />
          <VStack gap={0.5} className="workspace-status-menu-list" data-testid="workspace-connection-agent-list">
            {list.length > 0 ? list.map((/** @type {any} */ agent, /** @type {number} */ idx) => {
              const name = agent?.displayName || agent?.name || agent?.agentId || 'Agent';
              const src = resolveAgentAvatarSrc(agent);
              const working = isAgentWorking(agent);
              return (
                <ListRow
                  key={agent?.agentId || agent?.id || `${name}-${idx}`}
                  compact
                  className="workspace-status-menu-row workspace-status-agent-row"
                  data-testid="workspace-connection-agent-row"
                  icon={<Avatar size={20} name={name} src={src || undefined} />}
                  text={name}
                  meta={(
                    <Text
                      size="xs"
                      color={working ? undefined : 'tertiary'}
                      className="workspace-status-agent-state"
                      data-working={working ? 'true' : undefined}
                    >
                      {working ? '处理中' : '空闲'}
                    </Text>
                  )}
                />
              );
            }) : (
              <Text size="xs" color="secondary" className="workspace-status-popover-note">Agent 已连接</Text>
            )}
          </VStack>
        </VStack>
      )}
    >
      <button
        type="button"
        className="workspace-status-connection"
        data-connected="true"
        data-active={activeCount > 0 ? 'true' : undefined}
        data-testid="workspace-status-connection"
        role="status"
        aria-label={label}
        aria-expanded={open}
        title={title}
      >
        {visible.length > 0 && (
          <AvatarGroup size={16}>
            {visible.map((/** @type {any} */ agent, /** @type {number} */ idx) => {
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
      </button>
    </Popover>
  );
}

/** @param {{ connected?: boolean, hasAgents?: boolean, agents?: any[], activeCount?: number }} props */
export function ConnectionStatus({ connected, hasAgents = false, agents = [], activeCount = 0 }) {
  const [open, setOpen] = useState(false);
  const isConnected = Boolean(connected);
  const list = Array.isArray(agents) ? agents : [];
  const showAgents = isConnected && (list.length > 0 || hasAgents);

  const handleReload = () => {
    setOpen(false);
    if (typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
      window.location.reload();
    }
  };

  if (!isConnected || !showAgents) {
    return <ServiceConnectionMenu open={open} setOpen={setOpen} connected={isConnected} onReload={handleReload} />;
  }
  return <AgentConnectionMenu open={open} setOpen={setOpen} list={list} activeCount={activeCount} />;
}
