// @ts-check
import React from 'react';
import { ContextMenu as RawContextMenu, SideNavItem as RawSideNavItem, Tooltip as RawTooltip } from '../ui/controls';
import { Glyph as RawGlyph } from '../ui/icons';
import {
  RUNNER_ENTRY_ID,
  RUNNER_ICON,
  RUNNER_TITLE,
  shouldShowRunnerEntry,
} from './runner-model.mjs';
import './runner.css';

const ContextMenu = /** @type {import('react').ComponentType<any>} */ (RawContextMenu);
const SideNavItem = /** @type {import('react').ComponentType<any>} */ (RawSideNavItem);
const Tooltip = /** @type {import('react').ComponentType<any>} */ (RawTooltip);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);

export const RUNNER_MENU_ITEM = Object.freeze({
  id: RUNNER_ENTRY_ID,
  kind: RUNNER_ENTRY_ID,
  section: 'pane',
  label: RUNNER_TITLE,
  icon: RUNNER_ICON,
  order: 7,
});

/**
 * 左栏「组件库」正下方的「多端体验」入口（支持展开态、48px 窄条图标态 + Tooltip、本地模式右键隐藏）。
 * @param {{
 *   collapsed?: boolean,
 *   isPublicReview?: boolean,
 *   onOpen?: (() => void) | null,
 *   onHide?: (() => void) | null,
 * }} props
 */
export function MultiDeviceRunnerNavEntry({
  collapsed = false,
  isPublicReview = false,
  onOpen,
  onHide,
}) {
  const item = (
    <SideNavItem
      className={['runner-nav-entry', collapsed && 'runner-nav-entry-rail'].filter(Boolean).join(' ')}
      data-testid="left-nav-multi-device-runner-btn"
      icon={<Glyph name={RUNNER_ICON} size={16} />}
      label={RUNNER_TITLE}
      onClick={() => onOpen?.()}
    />
  );

  const wrapped = collapsed
    ? (
      <Tooltip content={RUNNER_TITLE} placement="after" alignment="center" hasHoverIndication={false}>
        {item}
      </Tooltip>
    )
    : item;

  if (isPublicReview || typeof onHide !== 'function') {
    return wrapped;
  }

  return (
    <ContextMenu
      items={[
        {
          id: 'hide-multi-device-runner',
          label: '隐藏多端体验',
          icon: <Glyph name="EyeOff" size={14} />,
          onClick: () => onHide(),
        },
      ]}
    >
      <div className={collapsed ? 'runner-nav-entry-wrap runner-nav-entry-wrap--rail' : 'runner-nav-entry-wrap'}>
        {wrapped}
      </div>
    </ContextMenu>
  );
}

/**
 * 构建左栏顶部扩展槽条目（`order: 7`，紧跟组件库 `order: 6` 之下）。
 * @param {{
 *   isPublicReview?: boolean,
 *   hidden?: boolean,
 *   hasContent?: boolean,
 *   onOpen?: (() => void) | null,
 *   onHide?: (() => void) | null,
 * }} params
 */
export function createMultiDeviceRunnerSlotEntry({
  isPublicReview = false,
  hidden = false,
  hasContent = false,
  onOpen,
  onHide,
}) {
  const visible = shouldShowRunnerEntry({ isPublicReview, hidden, hasContent });
  if (!visible) return null;
  return {
    id: RUNNER_ENTRY_ID,
    order: 7,
    showInPublicReview: isPublicReview && hasContent,
    render: (/** @type {{ collapsed: boolean }} */ { collapsed }) => (
      <MultiDeviceRunnerNavEntry
        collapsed={collapsed}
        isPublicReview={isPublicReview}
        onOpen={onOpen}
        onHide={isPublicReview ? null : onHide}
      />
    ),
  };
}
