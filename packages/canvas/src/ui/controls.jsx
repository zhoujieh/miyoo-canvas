// @ts-check
import React from 'react';
import '@astryxdesign/core/reset.css';
import '@astryxdesign/core/astryx.css';
import '@zhoujieh/miyoo-design/themes/canvas.css';
import '@zhoujieh/miyoo-design/workbench.css';
import { Button as AstryxButton } from '@astryxdesign/core/Button';
import { IconButton as AstryxIconButton } from '@astryxdesign/core/IconButton';
import { TextInput as AstryxTextInput } from '@astryxdesign/core/TextInput';
import { TextArea as AstryxTextArea } from '@astryxdesign/core/TextArea';
import { NumberInput as AstryxNumberInput } from '@astryxdesign/core/NumberInput';
import { Selector as AstryxSelector } from '@astryxdesign/core/Selector';
import { Dialog as AstryxDialog } from '@astryxdesign/core/Dialog';
import { Drawer as AstryxDrawer } from '@astryxdesign/core/Drawer';
import { ContextMenu as AstryxContextMenu } from '@astryxdesign/core/ContextMenu';
import { Popover as AstryxPopover } from '@astryxdesign/core/Popover';

export { Badge } from '@astryxdesign/core/Badge';
export { Card as SurfaceCard } from '@astryxdesign/core/Card';
export { HStack as AstryxHStack, VStack as AstryxVStack } from '@astryxdesign/core/Layout';
export { Text as AstryxText, Heading as AstryxHeading } from '@astryxdesign/core/Text';
export { TextInput as AstryxTextInput } from '@astryxdesign/core/TextInput';
export { Selector as AstryxSelector } from '@astryxdesign/core/Selector';
/** @param {any} props */
export function SearchPillInput(/** @type {any} */ { controlClassName, ...props }) {
  const merged = ['ui-search-pill', controlClassName].filter(Boolean).join(' ');
  return <AstryxTextInput type="search" {...props} controlClassName={merged} />;
}
export { MoreMenu } from '@astryxdesign/core/MoreMenu';
export { InfoTip } from '@astryxdesign/core/InfoTip';
export { Toolbar } from '@astryxdesign/core/Toolbar';
export { Section } from '@astryxdesign/core/Section';
export { Divider as AstryxDivider } from '@astryxdesign/core/Divider';
export { Avatar } from '@astryxdesign/core/Avatar';
/** @public */
export { AvatarGroup, AvatarGroupOverflow } from '@astryxdesign/core/AvatarGroup';
export { Token } from '@astryxdesign/core/Token';
export { ClickableCard } from '@astryxdesign/core/ClickableCard';
export { EmptyState as LibraryEmptyState } from '@astryxdesign/core/EmptyState';
export { Grid } from '@astryxdesign/core/Grid';
export { AspectRatio } from '@astryxdesign/core/AspectRatio';
export { StatusDot } from '@astryxdesign/core/StatusDot';
export { DropdownMenu } from '@astryxdesign/core/DropdownMenu';
/** @public */
export { AlertDialog } from '@astryxdesign/core/AlertDialog';
/** @public */
export { DialogHeader } from '@astryxdesign/core/Dialog';
export { Field as FormField } from '@astryxdesign/core/Field';
export { FormLayout } from '@astryxdesign/core/FormLayout';
export { Tooltip } from '@astryxdesign/core/Tooltip';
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
export { useCombobox } from '@astryxdesign/core/Selector';
export { Slider } from '@astryxdesign/core/Slider';
/** @public */
export { ResizeHandle, useResizable } from '@astryxdesign/core/Resizable';
export { percent, pixel } from '@astryxdesign/core/Resizable/utils';
export { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
export { Switch } from '@astryxdesign/core/Switch';
/** @public */
export { SideNav, SideNavCollapseButton, SideNavHeading, SideNavItem, SideNavSection } from '@astryxdesign/core/SideNav';
/** @public */
export { Tab, TabList, TabMenu } from '@astryxdesign/core/TabList';
/** @public */
export { Layout, LayoutContent, LayoutFooter, LayoutHeader, LayoutPanel } from '@astryxdesign/core/Layout';
/** @public */
export { MiYooProvider, OverlayPortal, useMiYooTheme } from '@zhoujieh/miyoo-design';
export { SizeProvider } from '@astryxdesign/core/SizeContext';
export { canvasUiTheme as canvasTheme } from './icons';

/** @param {any} Component @param {string} base @param {boolean} [control] @returns {React.ComponentType<any>} */
function skin(Component, base, control = false) {
  return function Control(/** @type {any} */ { className, disabled, isDisabled, ...props }) {
    const merged = [base, className].filter(Boolean).join(' ');
    const normalizedDisabled = isDisabled ?? disabled;
    return <Component
      {...props}
      {...(normalizedDisabled !== undefined ? { isDisabled: normalizedDisabled } : null)}
      {...(control ? { controlClassName: merged } : { className: merged })}
    />;
  };
}

export const Button = skin(AstryxButton, 'ui-button');
const StyledIconButton = skin(AstryxIconButton, 'ui-icon-button');

/** @param {any} props */
export function IconButton(/** @type {any} */ { tool, className, icon, label, ...props }) {
  if (tool) return <button type="button" className={['ui-tool-button', className].filter(Boolean).join(' ')}
    aria-label={label} {...props}>{icon}</button>;
  return <StyledIconButton className={className} icon={icon} label={label} {...props} />;
}
export const TextInput = skin(AstryxTextInput, 'ui-input', true);
export const NumberInput = skin(AstryxNumberInput, 'ui-input', true);
export const TextArea = skin(AstryxTextArea, 'ui-input');
export const Selector = skin(AstryxSelector, 'ui-input', true);
export const Dialog = skin(AstryxDialog, 'ui-dialog');
export const Drawer = skin(AstryxDrawer, 'ui-drawer');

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
 * 兜底清扫 ContextMenu 关闭或重开时残留的嵌套 [popover] 子菜单，
 * 避免 keepsMountAfterShow 复用 DOM 时子菜单锚点失效错位到视口左上角。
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

/** @type {Record<number, string>} */
const gapValue = { 0: 'none', 0.5: 'xs', 1: 'sm', 1.5: 'md', 2: 'lg', 3: 'xl' };
/** @type {Record<string, string>} */
const alignment = { start: 'start', end: 'end', center: 'center', baseline: 'baseline', between: 'space-between' };

/** @param {any} props */
function Stack(/** @type {any} */ { direction, gap, padding, align, vAlign, justify, wrap, width, className, ...props }) {
  return <div className={['ui-stack', className].filter(Boolean).join(' ')} data-direction={direction}
    data-gap={gapValue[gap]} data-padding={gapValue[padding]} data-align={alignment[align ?? vAlign]}
    data-justify={alignment[justify]} data-wrap={wrap || undefined} data-fill={width === '100%' || undefined} {...props} />;
}
/** @param {any} props */
export const HStack = props => <Stack direction="row" {...props} />;
/** @param {any} props */
export const VStack = props => <Stack direction="column" {...props} />;
/** @param {any} props */
export const StackItem = (/** @type {any} */ { size, ...props }) => <div className={size === 'fill' ? 'ui-stack-fill' : undefined} {...props} />;

/** @param {any} props */
export function Text(/** @type {any} */ { as: Element = 'span', className, type, size, weight, color, maxLines, ...props }) {
  const tone = color === 'secondary' ? 'secondary' : color === 'tertiary' ? 'tertiary' : color === 'danger' ? 'danger' : undefined;
  return <Element className={['ui-text', className].filter(Boolean).join(' ')} data-tone={tone}
    data-type={type ?? (size === 'sm' ? 'body-sm' : undefined)} data-weight={weight} data-lines={maxLines} {...props} />;
}
/** @param {any} props */
export const Heading = (/** @type {any} */ { level = 2, ...props }) => <Text as={'h' + level} type="title" {...props} />;
/** @public @param {any} props */
export const Code = props => <Text as="code" type="mono" {...props} />;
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
  return <span className="ui-shortcut-keys" role="group" aria-label={label}>
    {combinations.map((/** @type {string[]} */ combo, /** @type {number} */ index) => <React.Fragment key={combo.join(' ')}>
      {index > 0 && <span aria-hidden="true">/</span>}
      {combo.map((key, i) => <Kbd key={i}>{key}</Kbd>)}
    </React.Fragment>)}
  </span>;
}
/** @param {any} props */
export const Card = (/** @type {any} */ { className, padding, ...props }) => <VStack className={['ui-card', className].filter(Boolean).join(' ')} padding={padding} {...props} />;
/** @param {any} [props] */
export const Divider = (/** @type {any} */ { className } = {}) => <hr className={['ui-divider astryx-divider', className].filter(Boolean).join(' ')} data-orientation="horizontal" />;
/** @param {any} props */
export const Center = (/** @type {any} */ { axis: _axis, minHeight: _minHeight, padding, ...props }) => <VStack className="ui-loading" align="center" justify="center" padding={padding} {...props} />;
