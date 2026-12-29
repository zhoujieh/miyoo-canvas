// @ts-check
import React, { Suspense, lazy } from 'react';
import { DOCS_BROWSER_DEFAULT_TITLE, DOCS_BROWSER_PANE_KIND } from './docs-browser-model.mjs';

const DocsBrowserPane = lazy(() => import('./docs-browser-pane').then(m => ({ default: m.DocsBrowserPane })));

export const DOCS_BROWSER_MENU_ITEM = Object.freeze({
  id: DOCS_BROWSER_PANE_KIND,
  kind: DOCS_BROWSER_PANE_KIND,
  paneKind: DOCS_BROWSER_PANE_KIND,
  section: 'pane',
  label: DOCS_BROWSER_DEFAULT_TITLE,
  icon: 'Globe',
  order: 10,
});

/**
 * @param {{
 *   projectSlug?: string,
 *   storage?: Storage | null,
 *   viewportAdapter?: any,
 *   onRenameTab?: ((id: string, nextTitle: string) => void) | null,
 *   onNotify?: ((msg: any) => void) | null,
 * }} [options]
 */
export function createDocsBrowserPaneDefinition({
  projectSlug = 'default',
  storage = null,
  viewportAdapter = null,
  onRenameTab = null,
  onNotify = null,
} = {}) {
  return Object.freeze({
    kind: DOCS_BROWSER_PANE_KIND,
    label: DOCS_BROWSER_DEFAULT_TITLE,
    icon: 'Globe',
    singleton: false,
    addable: true,
    defaultWidth: 560,
    minWidth: 360,
    maxWidth: 960,
    render: (/** @type {{ tab: any, active: boolean }} */ { tab, active }) => (
      <Suspense fallback={null}>
        <DocsBrowserPane
          tab={tab}
          active={active}
          projectSlug={projectSlug}
          storage={storage}
          viewportAdapter={viewportAdapter}
          onTitleChange={(/** @type {string} */ nextTitle) => onRenameTab?.(tab.id, nextTitle)}
          onNotify={onNotify}
        />
      </Suspense>
    ),
  });
}

/**
 * 按声明式挂载口注册通用「网页文档 / 内置浏览器」扩展。
 * 严格受 enabled（!isPublicReview && capabilities.canUseDocsBrowser）门控。
 * @param {{
 *   newMenu?: any,
 *   rightPanes?: any,
 *   enabled?: boolean,
 *   projectSlug?: string,
 *   storage?: Storage | null,
 *   viewportAdapter?: any,
 *   onRenameTab?: ((id: string, nextTitle: string) => void) | null,
 *   onNotify?: ((msg: any) => void) | null,
 * }} [options]
 */
export function registerDocsBrowserExtension({
  newMenu = null,
  rightPanes = null,
  enabled = true,
  projectSlug = 'default',
  storage = null,
  viewportAdapter = null,
  onRenameTab = null,
  onNotify = null,
} = {}) {
  if (!enabled) return false;
  if (newMenu && !newMenu.paneItems().some((/** @type {any} */ item) => item.id === DOCS_BROWSER_MENU_ITEM.id)) {
    newMenu.register(DOCS_BROWSER_MENU_ITEM);
  }
  if (rightPanes && !rightPanes.get(DOCS_BROWSER_PANE_KIND)) {
    rightPanes.register(createDocsBrowserPaneDefinition({
      projectSlug,
      storage,
      viewportAdapter,
      onRenameTab,
      onNotify,
    }));
  }
  return true;
}

/**
 * 汇总左栏「+ 新建」下段与右栏 `+` 菜单项，并按能力门控过滤内置浏览器入口。
 * @param {{ newMenu: any, rightPaneRegistry: any, canUseDocsBrowser?: boolean }} params
 */
export function resolveAddablePaneItems({ newMenu, rightPaneRegistry, canUseDocsBrowser = false }) {
  const fromMenu = (newMenu?.paneItems?.() ?? []).filter(
    (/** @type {any} */ item) => canUseDocsBrowser || (item.paneKind ?? item.kind ?? item.id) !== DOCS_BROWSER_PANE_KIND,
  );
  const registeredIds = new Set(fromMenu.map((/** @type {any} */ item) => item.paneKind ?? item.kind ?? item.id));
  const defaultDocsItem = canUseDocsBrowser && !registeredIds.has(DOCS_BROWSER_PANE_KIND)
    ? [DOCS_BROWSER_MENU_ITEM]
    : [];
  if (defaultDocsItem.length > 0) registeredIds.add(DOCS_BROWSER_PANE_KIND);
  const fromPanes = rightPaneRegistry.addable()
    .filter((/** @type {any} */ type) => !registeredIds.has(type.kind) && (canUseDocsBrowser || type.kind !== DOCS_BROWSER_PANE_KIND))
    .map((/** @type {any} */ type) => ({ id: type.kind, kind: type.kind, paneKind: type.kind, label: type.label, icon: type.icon }));
  return [...fromMenu, ...defaultDocsItem, ...fromPanes];
}
