// @ts-check
import React, { Suspense, lazy } from 'react';
import { RequirementBoardNavEntry } from './requirement-board-entry';
import {
  REQUIREMENT_BOARD_PANE_KIND,
  REQUIREMENT_BOARD_TITLE,
  shouldShowRequirementBoardEntry,
} from './requirement-board-model.mjs';

const RequirementBoardPane = lazy(() => import('./requirement-board-pane').then(m => ({ default: m.RequirementBoardPane })));

export const REQUIREMENT_BOARD_MENU_ITEM = Object.freeze({
  id: REQUIREMENT_BOARD_PANE_KIND,
  kind: REQUIREMENT_BOARD_PANE_KIND,
  paneKind: REQUIREMENT_BOARD_PANE_KIND,
  section: 'pane',
  label: REQUIREMENT_BOARD_TITLE,
  icon: 'FileText',
  order: 5,
});

/** @param {{ renderPane: (ctx: { tab: any, active: boolean, paneActive: boolean }) => any }} params */
export function createRequirementBoardPaneDefinition({ renderPane }) {
  return Object.freeze({
    kind: REQUIREMENT_BOARD_PANE_KIND,
    label: REQUIREMENT_BOARD_TITLE,
    icon: 'FileText',
    singleton: true,
    addable: false,
    defaultWidth: 680,
    minWidth: 420,
    maxWidth: 1120,
    render: (/** @type {{ tab: any, active: boolean, paneActive?: boolean }} */ { tab, active, paneActive }) => (
      renderPane({ tab, active, paneActive: paneActive ?? Boolean(active) })
    ),
  });
}

/**
 * @param {{
 *   isPublicReview?: boolean,
 *   hidden?: boolean,
 *   hasContent?: boolean,
 *   active?: boolean,
 *   onOpen?: (() => void) | null,
 *   onHide?: (() => void) | null,
 * }} params
 */
export function createRequirementBoardSlotEntry({
  isPublicReview = false,
  hidden = false,
  hasContent = false,
  onOpen,
  onHide,
}) {
  const visible = shouldShowRequirementBoardEntry({ isPublicReview, hidden, hasContent });
  if (!visible) return null;
  return {
    id: REQUIREMENT_BOARD_PANE_KIND,
    order: 5,
    showInPublicReview: isPublicReview && hasContent,
    render: (/** @type {{ collapsed: boolean }} */ { collapsed }) => (
      <RequirementBoardNavEntry
        collapsed={collapsed}
        isPublicReview={isPublicReview}
        onOpen={onOpen}
        onHide={isPublicReview ? null : onHide}
      />
    ),
  };
}

/** @param {any} props */
export function RequirementBoardPaneContainer(props) {
  return (
    <Suspense fallback={null}>
      <RequirementBoardPane {...props} />
    </Suspense>
  );
}
