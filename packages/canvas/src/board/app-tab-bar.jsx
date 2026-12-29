// @ts-check
import React from 'react';
import { Glyph } from '../ui/icons';

export function AppTabBar(/** @type {any} */ { tabBar, activeId, interactive, mode, theme, bottomInset = 0, onSelectTab }) {
  if (!tabBar?.items?.length) return null;
  const canInteract = Boolean(interactive && mode === 'preview');
  const safeBottom = Number.isFinite(bottomInset) && bottomInset > 0 ? bottomInset : 0;
  return (
    <nav
      className="device-tabbar"
      aria-label="应用标签栏"
      data-board-theme={theme}
      data-interactive={canInteract}
      style={safeBottom > 0 ? { '--device-safe-bottom': `${safeBottom}px` } : undefined}
    >
      {tabBar.items.map((/** @type {any} */ item, /** @type {any} */ index) => {
        const isActive = item.id === activeId;
        return (
          <button
            key={item.id + ':' + index}
            type="button"
            className="device-tab nodrag"
            data-tab-id={item.id}
            data-tab-active={isActive ? 'true' : undefined}
            aria-current={isActive ? 'page' : undefined}
            tabIndex={canInteract ? 0 : -1}
            onClick={() => onSelectTab?.(item)}
          >
            <Glyph name={item.icon} size={20} className="" ref={undefined} />
            <span className="device-tab-label">{item.label}</span>
          </button>
        );
      })}
    </nav>
  );
}
