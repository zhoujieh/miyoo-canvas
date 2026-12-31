// @ts-check
import React from 'react';
import { Button as AstryxButton } from '@astryxdesign/core/Button';
import { IconButton as AstryxIconButton } from '@astryxdesign/core/IconButton';
import { TextInput as AstryxTextInput } from '@astryxdesign/core/TextInput';
import { MiYooProvider, OverlayPortal, SearchInput as MiyooSearchInput } from '@zhoujieh/miyoo-design';
import { Glyph } from './icons';

export { Badge } from '@astryxdesign/core/Badge';
export { Card as SurfaceCard } from '@astryxdesign/core/Card';
export {
  HStack as AstryxHStack,
  VStack as AstryxVStack,
  Layout,
  LayoutContent,
  LayoutHeader,
  LayoutPanel,
} from '@astryxdesign/core/Layout';
export { Text as AstryxText, Heading as AstryxHeading } from '@astryxdesign/core/Text';
export { MoreMenu } from '@astryxdesign/core/MoreMenu';
export { InfoTip } from '@astryxdesign/core/InfoTip';
export { Toolbar } from '@astryxdesign/core/Toolbar';
export { Section } from '@astryxdesign/core/Section';
export { Divider as AstryxDivider } from '@astryxdesign/core/Divider';
export { EmptyState as LibraryEmptyState } from '@astryxdesign/core/EmptyState';
export { StatusDot } from '@astryxdesign/core/StatusDot';
export { DropdownMenu } from '@astryxdesign/core/DropdownMenu';
export { Tooltip } from '@astryxdesign/core/Tooltip';
export { MiYooProvider, OverlayPortal };
export { canvasTheme } from '@zhoujieh/miyoo-design/themes/canvas';

/** @param {any} props */
export function SearchInput(/** @type {any} */ {
  shape = 'rounded',
  controlClassName,
  startIcon,
  hasClear = true,
  type = 'search',
  ...props
}) {
  const shapeClass = shape === 'pill' ? 'ui-search-pill' : 'ui-search-rounded';
  const merged = [shapeClass, controlClassName].filter(Boolean).join(' ');
  return (
    <MiyooSearchInput
      shape={shape}
      type={type}
      startIcon={startIcon === undefined ? <Glyph name="Search" size={14} /> : startIcon}
      hasClear={hasClear}
      {...props}
      controlClassName={merged}
    />
  );
}

/** @param {any} props */
export function SearchPillInput(/** @type {any} */ props) {
  return <SearchInput {...props} shape="pill" />;
}

/** @param {any} Component @param {string} base @param {boolean} [control] @returns {React.ComponentType<any>} */
export function skin(Component, base, control = false) {
  return function Control(/** @type {any} */ { className, disabled, isDisabled, ...props }) {
    const merged = [base, className].filter(Boolean).join(' ');
    const normalizedDisabled = isDisabled ?? disabled;
    return (
      <Component
        {...props}
        {...(normalizedDisabled !== undefined ? { isDisabled: normalizedDisabled } : null)}
        {...(control ? { controlClassName: merged } : { className: merged })}
      />
    );
  };
}

export const Button = /* @__PURE__ */ skin(AstryxButton, 'ui-button');
const StyledIconButton = /* @__PURE__ */ skin(AstryxIconButton, 'ui-icon-button');

/** @param {any} props */
export function IconButton(/** @type {any} */ { tool, className, icon, label, ...props }) {
  if (tool) {
    return (
      <button
        type="button"
        className={['ui-tool-button', className].filter(Boolean).join(' ')}
        aria-label={label}
        {...props}
      >
        {icon}
      </button>
    );
  }
  return <StyledIconButton className={className} icon={icon} label={label} {...props} />;
}

export const TextInput = /* @__PURE__ */ skin(AstryxTextInput, 'ui-input', true);

/** @type {Record<number, string>} */
const gapValue = { 0: 'none', 0.5: 'xs', 1: 'sm', 1.5: 'md', 2: 'lg', 3: 'xl' };
/** @type {Record<string, string>} */
const alignment = { start: 'start', end: 'end', center: 'center', baseline: 'baseline', between: 'space-between' };

/** @param {any} props */
function Stack(/** @type {any} */ { direction, gap, padding, align, vAlign, justify, wrap, width, className, ...props }) {
  return (
    <div
      className={['ui-stack', className].filter(Boolean).join(' ')}
      data-direction={direction}
      data-gap={gapValue[gap]}
      data-padding={gapValue[padding]}
      data-align={alignment[align ?? vAlign]}
      data-justify={alignment[justify]}
      data-wrap={wrap || undefined}
      data-fill={width === '100%' || undefined}
      {...props}
    />
  );
}

/** @param {any} props */
export const HStack = props => <Stack direction="row" {...props} />;
/** @param {any} props */
export const VStack = props => <Stack direction="column" {...props} />;
/** @param {any} props */
export const StackItem = (/** @type {any} */ { size, ...props }) => (
  <div className={size === 'fill' ? 'ui-stack-fill' : undefined} {...props} />
);

/** @param {any} props */
export function Text(/** @type {any} */ { as: Element = 'span', className, type, size, weight, color, maxLines, ...props }) {
  const tone = color === 'secondary' ? 'secondary' : color === 'tertiary' ? 'tertiary' : color === 'danger' ? 'danger' : undefined;
  return (
    <Element
      className={['ui-text', className].filter(Boolean).join(' ')}
      data-tone={tone}
      data-type={type ?? (size === 'sm' ? 'body-sm' : undefined)}
      data-weight={weight}
      data-lines={maxLines}
      {...props}
    />
  );
}

/** @public @param {any} props */
export const Code = props => <Text as="code" type="mono" {...props} />;
/** @param {any} props */
export const Card = (/** @type {any} */ { className, padding, ...props }) => (
  <VStack className={['ui-card', className].filter(Boolean).join(' ')} padding={padding} {...props} />
);
/** @param {any} [props] */
export const Divider = (/** @type {any} */ { className } = {}) => (
  <hr className={['ui-divider astryx-divider', className].filter(Boolean).join(' ')} data-orientation="horizontal" />
);
/** @param {any} props */
export const Center = (/** @type {any} */ { axis: _axis, minHeight: _minHeight, padding, ...props }) => (
  <VStack className="ui-loading" align="center" justify="center" padding={padding} {...props} />
);
