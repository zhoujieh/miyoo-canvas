// @ts-check
import React, { useState } from 'react';
import {
  Avatar as RawAvatar,
  Divider as RawDivider,
  HStack,
  Popover as RawPopover,
  VStack,
} from '../ui/workspace-controls';
import { ListRow as RawListRow } from '../ui/workspace-ui';
import { SlidingHighlightList } from '../ui/sliding-highlight';
import { Glyph as RawGlyph, getBrandAvatarDataUrl } from '../ui/icons';
import { resolveBotAvatarUrl } from '../agents/agent-launch-model.mjs';
import { resolveAgentBrand } from '../agents/agent-target.mjs';

const Avatar = /** @type {import('react').ComponentType<any>} */ (RawAvatar);
const Divider = /** @type {import('react').ComponentType<any>} */ (RawDivider);
const Popover = /** @type {import('react').ComponentType<any>} */ (RawPopover);
const ListRow = /** @type {import('react').ComponentType<any>} */ (RawListRow);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);

const STATUS_POPOVER_WIDTH = 228;

/** @param {any} agent @param {any} [pathname] */
export function resolveAgentAvatarSrc(agent, pathname = undefined) {
  const botOrCustom = resolveBotAvatarUrl(agent, pathname);
  if (botOrCustom) return botOrCustom;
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

  return (
    <Popover
      label="本地画布服务状态"
      placement="above"
      alignment="end"
      width={STATUS_POPOVER_WIDTH}
      padding={1.5}
      isOpen={open}
      onOpenChange={setOpen}
      content={(
        <VStack gap={1} className="workspace-status-popover" data-testid="workspace-connection-popover">
          <HStack align="center" justify="between" gap={1} className="workspace-status-popover-head">
            <HStack align="center" gap={1} className="workspace-status-popover-title-wrap">
              <span className="workspace-status-icon" data-status-tone={tone}>
                <Glyph name={icon} size={12} />
              </span>
              <span className="workspace-status-popover-group-label">本地画布服务</span>
            </HStack>
            <span className="workspace-status-popover-meta" data-status-tone={tone}>
              {statusText}
            </span>
          </HStack>
          {!connected && (
            <span className="workspace-status-popover-note">未连接本地服务，确认进程运行后刷新</span>
          )}
          <Divider />
          <SlidingHighlightList className="workspace-status-menu-list" itemSelector=".ui-list-row">
            <ListRow
              compact
              className="workspace-status-menu-row"
              data-testid="workspace-connection-refresh"
              icon={<Glyph name="RefreshCw" size={14} />}
              text="刷新页面连接"
              onClick={onReload}
            />
          </SlidingHighlightList>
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
function AgentConnectionMenu({ open, setOpen, list, activeCount, failedSrcs = {}, onAvatarError }) {
  const visible = list.slice(0, 3);
  const overflow = list.length > 3 ? list.length - 3 : 0;
  const workingList = list.filter(isAgentWorking);
  const effectiveActiveCount = activeCount > 0 ? activeCount : workingList.length;
  const names = list.map((/** @type {any} */ a) => a?.displayName || a?.name || a?.agentId).filter(Boolean);
  const workingNames = workingList.map((/** @type {any} */ a) => a?.displayName || a?.name || a?.agentId).filter(Boolean);
  const singleWorkingName = effectiveActiveCount > 0 && list.length === 1
    ? (workingNames[0] || names[0] || 'Agent')
    : '';
  const label = effectiveActiveCount > 0
    ? (list.length > 1 ? `${effectiveActiveCount} Agent 处理中` : `${singleWorkingName} 处理中`)
    : (list.length > 1 ? `${list.length} Agent 已连接` : 'Agent 已连接');
  const title = names.length > 0 ? names.join('、') : label;

  return (
    <Popover
      label="已连接 Agent 列表"
      placement="above"
      alignment="end"
      width={STATUS_POPOVER_WIDTH}
      padding={1.5}
      isOpen={open}
      onOpenChange={setOpen}
      content={(
        <VStack gap={1} className="workspace-status-popover" data-testid="workspace-connection-popover">
          <HStack align="center" justify="between" gap={1} className="workspace-status-popover-head">
            <span className="workspace-status-popover-group-label">已连接 Agent</span>
            <span className="workspace-status-popover-meta">{list.length > 0 ? `${list.length} 个` : '在线'}</span>
          </HStack>
          <Divider />
          <VStack gap={0} className="workspace-status-menu-list" data-testid="workspace-connection-agent-list">
            {list.length > 0 ? list.map((/** @type {any} */ agent, /** @type {number} */ idx) => {
              const name = agent?.displayName || agent?.name || agent?.agentId || 'Agent';
              const rawSrc = resolveAgentAvatarSrc(agent);
              const src = rawSrc && !failedSrcs[rawSrc] ? rawSrc : '';
              const working = isAgentWorking(agent);
              return (
                <HStack
                  key={agent?.agentId || agent?.id || `${name}-${idx}`}
                  align="center"
                  justify="between"
                  gap={1}
                  className="workspace-status-agent-row"
                  data-testid="workspace-connection-agent-row"
                >
                  <HStack align="center" gap={1} className="workspace-status-agent-identity">
                    <Avatar size={20} name={name} src={src || undefined} />
                    <span className="workspace-status-agent-name" title={name}>{name}</span>
                  </HStack>
                  <span
                    className="workspace-status-agent-state"
                    data-working={working ? 'true' : undefined}
                  >
                    {working ? '处理中' : '空闲'}
                  </span>
                </HStack>
              );
            }) : (
              <span className="workspace-status-popover-note">Agent 已连接</span>
            )}
          </VStack>
        </VStack>
      )}
    >
      <button
        type="button"
        className="workspace-status-connection"
        data-connected="true"
        data-active={effectiveActiveCount > 0 ? 'true' : undefined}
        data-testid="workspace-status-connection"
        role="status"
        aria-label={label}
        aria-expanded={open}
        title={title}
      >
        {visible.length > 0 && (
          <span className="workspace-status-avatar-stack" aria-hidden="true">
            {visible.map((/** @type {any} */ agent, /** @type {number} */ idx) => {
              const name = agent?.displayName || agent?.name || agent?.agentId || 'Agent';
              const rawSrc = resolveAgentAvatarSrc(agent);
              const src = rawSrc && !failedSrcs[rawSrc] ? rawSrc : '';
              return (
                <span key={agent?.agentId || agent?.id || `${name}-${idx}`} className="workspace-status-avatar">
                  {src
                    ? (
                      <img
                        src={src}
                        alt=""
                        className="workspace-status-avatar-img"
                        onError={() => onAvatarError?.(rawSrc)}
                      />
                    )
                    : <span className="workspace-status-avatar-fallback">{name.slice(0, 1).toUpperCase()}</span>}
                </span>
              );
            })}
            {overflow > 0 && (
              <span className="workspace-status-avatar workspace-status-avatar-overflow">+{overflow}</span>
            )}
          </span>
        )}
        <span className="workspace-status-label">
          {singleWorkingName ? (
            <>
              <span className="workspace-status-label-name">{singleWorkingName}</span>
              <span className="workspace-status-label-suffix"> 处理中</span>
            </>
          ) : label}
        </span>
      </button>
    </Popover>
  );
}

/** @param {{ connected?: boolean, hasAgents?: boolean, agents?: any[], activeCount?: number }} props */
export function ConnectionStatus({ connected, hasAgents = false, agents = [], activeCount = 0 }) {
  const [open, setOpen] = useState(false);
  const [failedSrcs, setFailedSrcs] = useState(/** @type {Record<string, boolean>} */ ({}));
  const isConnected = Boolean(connected);
  const list = Array.isArray(agents) ? agents : [];
  const showAgents = isConnected && (list.length > 0 || hasAgents);

  const handleAvatarError = (/** @type {string} */ rawSrc) => {
    if (!rawSrc) return;
    setFailedSrcs(prev => (prev[rawSrc] ? prev : { ...prev, [rawSrc]: true }));
  };

  const handleReload = () => {
    setOpen(false);
    if (typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
      window.location.reload();
    }
  };

  if (!isConnected || !showAgents) {
    return <ServiceConnectionMenu open={open} setOpen={setOpen} connected={isConnected} onReload={handleReload} />;
  }
  return (
    <AgentConnectionMenu
      open={open}
      setOpen={setOpen}
      list={list}
      activeCount={activeCount}
      failedSrcs={failedSrcs}
      onAvatarError={handleAvatarError}
    />
  );
}
