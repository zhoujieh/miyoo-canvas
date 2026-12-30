// @ts-check
import React, { Suspense, lazy } from 'react';
import { ComponentLibraryNavEntry } from './component-library-entry';
import {
  COMPONENT_LIBRARY_DEFAULT_WIDTH,
  COMPONENT_LIBRARY_MAX_WIDTH,
  COMPONENT_LIBRARY_MIN_WIDTH,
  COMPONENT_LIBRARY_PANE_KIND,
  COMPONENT_LIBRARY_TITLE,
  shouldShowComponentLibraryEntry,
} from './component-library-model.mjs';

const ComponentLibraryPane = lazy(() => import('./component-library-pane').then(m => ({ default: m.ComponentLibraryPane })));

export const COMPONENT_LIBRARY_MENU_ITEM = Object.freeze({
  id: COMPONENT_LIBRARY_PANE_KIND,
  kind: COMPONENT_LIBRARY_PANE_KIND,
  paneKind: COMPONENT_LIBRARY_PANE_KIND,
  section: 'pane',
  label: COMPONENT_LIBRARY_TITLE,
  icon: 'Component',
  order: 6,
});

/** @param {{ renderPane: (ctx: { tab: any, active: boolean, paneActive: boolean }) => any }} params */
export function createComponentLibraryPaneDefinition({ renderPane }) {
  return Object.freeze({
    kind: COMPONENT_LIBRARY_PANE_KIND,
    label: COMPONENT_LIBRARY_TITLE,
    icon: 'Component',
    singleton: true,
    addable: false,
    defaultWidth: COMPONENT_LIBRARY_DEFAULT_WIDTH,
    minWidth: COMPONENT_LIBRARY_MIN_WIDTH,
    maxWidth: COMPONENT_LIBRARY_MAX_WIDTH,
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
export function createComponentLibrarySlotEntry({
  isPublicReview = false,
  hidden = false,
  hasContent = false,
  onOpen,
  onHide,
}) {
  const visible = shouldShowComponentLibraryEntry({ isPublicReview, hidden, hasContent });
  if (!visible) return null;
  return {
    id: COMPONENT_LIBRARY_PANE_KIND,
    order: 6,
    showInPublicReview: isPublicReview && hasContent,
    render: (/** @type {{ collapsed: boolean }} */ { collapsed }) => (
      <ComponentLibraryNavEntry
        collapsed={collapsed}
        isPublicReview={isPublicReview}
        onOpen={onOpen}
        onHide={isPublicReview ? null : onHide}
      />
    ),
  };
}

/** @param {any} props */
export function ComponentLibraryPaneContainer(props) {
  return (
    <Suspense fallback={null}>
      <ComponentLibraryPane {...props} />
    </Suspense>
  );
}
