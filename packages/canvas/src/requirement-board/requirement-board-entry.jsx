// @ts-check
import React from 'react';
import { ContextMenu as RawContextMenu, SideNavItem as RawSideNavItem, Tooltip as RawTooltip } from '../ui/controls';
import { Glyph as RawGlyph } from '../ui/icons';
import { REQUIREMENT_BOARD_TITLE } from './requirement-board-model.mjs';

const ContextMenu = /** @type {import('react').ComponentType<any>} */ (RawContextMenu);
const SideNavItem = /** @type {import('react').ComponentType<any>} */ (RawSideNavItem);
const Tooltip = /** @type {import('react').ComponentType<any>} */ (RawTooltip);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);

/**
 * 左栏「新建」下方的「需求看板」固定入口（支持展开态、48px 窄条图标态 + Tooltip、本地模式右键隐藏）。
 * @param {{
 *   collapsed?: boolean,
 *   isPublicReview?: boolean,
 *   onOpen?: (() => void) | null,
 *   onHide?: (() => void) | null,
 * }} props
 */
export function RequirementBoardNavEntry({
  collapsed = false,
  isPublicReview = false,
  onOpen,
  onHide,
}) {
  const item = (
    <SideNavItem
      className={['req-board-entry', collapsed && 'req-board-entry-rail'].filter(Boolean).join(' ')}
      data-testid="left-nav-requirement-board-btn"
      icon={<Glyph name="FileText" size={16} />}
      label={REQUIREMENT_BOARD_TITLE}
      onClick={() => onOpen?.()}
    />
  );

  const wrapped = collapsed
    ? (
      <Tooltip content={REQUIREMENT_BOARD_TITLE} placement="after" alignment="center" hasHoverIndication={false}>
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
          id: 'hide-requirement-board',
          label: '隐藏需求看板',
          icon: <Glyph name="EyeOff" size={14} />,
          onClick: () => onHide(),
        },
      ]}
    >
      <div className={collapsed ? 'req-board-entry-wrap req-board-entry-wrap--rail' : 'req-board-entry-wrap'}>
        {wrapped}
      </div>
    </ContextMenu>
  );
}
