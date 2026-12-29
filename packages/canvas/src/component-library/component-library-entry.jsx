// @ts-check
import React from 'react';
import { ContextMenu as RawContextMenu, SideNavItem as RawSideNavItem, Tooltip as RawTooltip } from '../ui/controls';
import { Glyph as RawGlyph } from '../ui/icons';
import { COMPONENT_LIBRARY_TITLE } from './component-library-model.mjs';

const ContextMenu = /** @type {import('react').ComponentType<any>} */ (RawContextMenu);
const SideNavItem = /** @type {import('react').ComponentType<any>} */ (RawSideNavItem);
const Tooltip = /** @type {import('react').ComponentType<any>} */ (RawTooltip);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);

/**
 * 左栏「需求看板」正下方的「组件库」入口（支持展开态、48px 窄条图标态 + Tooltip、本地模式右键隐藏）。
 * @param {{
 *   collapsed?: boolean,
 *   isPublicReview?: boolean,
 *   onOpen?: (() => void) | null,
 *   onHide?: (() => void) | null,
 * }} props
 */
export function ComponentLibraryNavEntry({
  collapsed = false,
  isPublicReview = false,
  onOpen,
  onHide,
}) {
  const item = (
    <SideNavItem
      className={['comp-lib-entry', collapsed && 'comp-lib-entry-rail'].filter(Boolean).join(' ')}
      data-testid="left-nav-component-library-btn"
      icon={<Glyph name="Component" size={16} />}
      label={COMPONENT_LIBRARY_TITLE}
      onClick={() => onOpen?.()}
    />
  );

  const wrapped = collapsed
    ? (
      <Tooltip content={COMPONENT_LIBRARY_TITLE} placement="after" alignment="center" hasHoverIndication={false}>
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
          id: 'hide-component-library',
          label: '隐藏组件库',
          icon: <Glyph name="EyeOff" size={14} />,
          onClick: () => onHide(),
        },
      ]}
    >
      <div className={collapsed ? 'comp-lib-entry-wrap comp-lib-entry-wrap--rail' : 'comp-lib-entry-wrap'}>
        {wrapped}
      </div>
    </ContextMenu>
  );
}
