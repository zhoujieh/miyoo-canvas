// @ts-check
import React from 'react';
import { ContextMenu as AstryxContextMenu } from '@astryxdesign/core/ContextMenu';
import { Popover as AstryxPopover } from '@astryxdesign/core/Popover';

export {
  AstryxDivider,
  AstryxHeading,
  AstryxHStack,
  AstryxText,
  AstryxTextInput,
  AstryxVStack,
  Badge,
  Button,
  Card,
  Center,
  Code,
  Divider,
  DropdownMenu,
  HStack,
  IconButton,
  InfoTip,
  Layout,
  LayoutContent,
  LayoutFooter,
  LayoutHeader,
  LayoutPanel,
  LibraryEmptyState,
  MiYooProvider,
  MoreMenu,
  OverlayPortal,
  SearchPillInput,
  Section,
  SizeProvider,
  StackItem,
  StatusDot,
  SurfaceCard,
  Text,
  TextInput,
  Toolbar,
  Tooltip,
  VStack,
  skin,
  useMiYooTheme,
} from './core-controls';
export { Avatar } from '@astryxdesign/core/Avatar';
export { Switch } from '@astryxdesign/core/Switch';
/** @public */
export { SideNav, SideNavCollapseButton, SideNavHeading, SideNavItem, SideNavSection } from '@astryxdesign/core/SideNav';
/** @public */
export { Tab, TabList, TabMenu } from '@astryxdesign/core/TabList';
export { canvasUiTheme as canvasTheme } from './icons';

/** @param {any} props */
export function Popover(/** @type {any} */ { placement = 'below', alignment = 'start', className, ...props }) {
  const merged = [
    'ui-popover-motion',
    `ui-popover-motion--${placement}`,
    `ui-popover-motion--align-${alignment}`,
    className,
  ].filter(Boolean).join(' ');
  return <AstryxPopover {...props} placement={placement} alignment={alignment} className={merged} />;
}

function hideNestedPopovers(/** @type {any} */ root) {
  if (!root) return;
  const flyouts = [...root.querySelectorAll('[popover]')].reverse();
  for (const flyout of flyouts) {
    if (typeof flyout.hidePopover === 'function') {
      if (flyout.matches(':popover-open')) flyout.hidePopover();
    } else if (flyout.style.display === 'block') {
      flyout.style.display = 'none';
      const toggle = new Event('toggle', { bubbles: false });
      Object.defineProperty(toggle, 'newState', { value: 'closed', configurable: true });
      flyout.dispatchEvent(toggle);
    }
  }
}

function sweepContextMenuFlyouts(/** @type {any} */ { onlyWhenRootClosed = true } = {}) {
  if (typeof document === 'undefined') return;
  for (const menu of document.querySelectorAll('.astryx-context-menu')) {
    const rootPopover = menu.closest('[popover]');
    if (onlyWhenRootClosed && rootPopover?.matches(':popover-open')) continue;
    hideNestedPopovers(menu);
  }
}

/**
 * 兜底清扫 ContextMenu 关闭或重开时残留的嵌套 [popover] 子菜单
 * @param {any} props
 */
export function ContextMenu(/** @type {any} */ { onOpenChange, onContextMenu, ...props }) {
  const handleOpenChange = React.useCallback((/** @type {any} */ nextOpen) => {
    if (!nextOpen) sweepContextMenuFlyouts({ onlyWhenRootClosed: true });
    onOpenChange?.(nextOpen);
  }, [onOpenChange]);
  const handleContextMenu = React.useCallback((/** @type {any} */ event) => {
    sweepContextMenuFlyouts({ onlyWhenRootClosed: false });
    onContextMenu?.(event);
  }, [onContextMenu]);
  return <AstryxContextMenu {...props} onOpenChange={handleOpenChange} onContextMenu={handleContextMenu} />;
}

/** @type {Record<string, string>} */
const keyNames = {
  '⌘': 'Command', '⇧': 'Shift', '⌥': 'Option', '⌃': 'Control',
  '⌫': '退格', '⏎': '回车', '⎋': 'Escape', '⇥': 'Tab', '␣': '空格',
  '+': '加号', '−': '减号', '↑': '上箭头', '↓': '下箭头', '←': '左箭头', '→': '右箭头',
};

export const undoKeys = [['⌘', 'Z'], ['⌃', 'Z']];
export const redoKeys = [['⌘', '⇧', 'Z'], ['⌃', '⇧', 'Z']];

/** @param {any} props */
export function Kbd(/** @type {any} */ { children }) {
  return <kbd className="ui-shortcut-key" aria-hidden="true">{children}</kbd>;
}

/** @param {any} props */
export function KbdCombo(/** @type {any} */ { keys }) {
  const combinations = Array.isArray(keys[0]) ? keys : [keys];
  const label = combinations.map((/** @type {string[]} */ combo) => combo.map(key => keyNames[key] ?? key).join(' ')).join(' 或 ');
  return (
    <span className="ui-shortcut-keys" role="group" aria-label={label}>
      {combinations.map((/** @type {string[]} */ combo, /** @type {number} */ index) => (
        <React.Fragment key={combo.join(' ')}>
          {index > 0 && <span aria-hidden="true">/</span>}
          {combo.map((key, i) => <Kbd key={i}>{key}</Kbd>)}
        </React.Fragment>
      ))}
    </span>
  );
}
