import React from 'react';
import { MiYooProvider } from '@zhoujieh/miyoo-design';
import { stoneTheme } from '@astryxdesign/theme-stone/built';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Divider } from '@astryxdesign/core/Divider';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Icon } from '@astryxdesign/core/Icon';
import { Link } from '@astryxdesign/core/Link';
import { RadioList, RadioListItem } from '@astryxdesign/core/RadioList';
import { Stack } from '@astryxdesign/core/Stack';
import { Heading, Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';

export function makeLinkAs(extraClass = '') {
  return function ShopAnchor({ to: _to, className = '', ...props }) {
    return <a {...props} className={`${className} ${extraClass}`.trim()} />;
  };
}

export function ShopButton({
  label,
  href,
  variant = 'primary',
  size = 'md',
  extraClass = '',
  grow = false,
  block = false,
  ...rest
}) {
  const classes = [
    'btn',
    variant === 'destructive' ? 'danger' : '',
    variant === 'secondary' || variant === 'ghost' ? 'ghost' : '',
    grow ? 'grow' : '',
    block ? 'block' : '',
    extraClass,
  ].filter(Boolean).join(' ');

  if (href) {
    return (
      <Button
        label={label}
        variant={variant}
        size={size}
        href={href}
        as={makeLinkAs(classes)}
        width={block ? '100%' : undefined}
        {...rest}
      />
    );
  }

  return (
    <Button
      label={label}
      variant={variant}
      size={size}
      width={block ? '100%' : undefined}
      {...rest}
    />
  );
}

export function ShopShell({
  title,
  back = false,
  action = null,
  headerContent = null,
  narrow = false,
  mainStyle = undefined,
  dock = null,
  children,
}) {
  return (
    <MiYooProvider theme={stoneTheme} mode="system">
      <div className="shop-root">
        <header className="bar">
          {headerContent ?? (
            <>
              {back ? (
                <button className="back" type="button" data-back="" aria-label="返回">
                  <Icon name="chevronLeft" size="sm" />
                </button>
              ) : null}
              <Heading level={1} size="lg" weight="bold">{title}</Heading>
              {action ? (
                <Link href={action.href} as={makeLinkAs('action')} weight="semibold">
                  {action.label}
                </Link>
              ) : null}
            </>
          )}
        </header>
        <main className={narrow ? 'page narrow' : 'page'} style={mainStyle}>
          {children}
        </main>
        {dock ? <footer className="dock">{dock}</footer> : null}
      </div>
    </MiYooProvider>
  );
}

export function ShopCard({ title = null, centered = false, variant = 'default', children }) {
  return (
    <Card padding={3} elevation="none" variant={variant}>
      <VStack gap={2.5} align={centered ? 'center' : 'stretch'}>
        {title ? <Heading level={2} size="base" weight="bold">{title}</Heading> : null}
        {children}
      </VStack>
    </Card>
  );
}

export function Price({ value, size = undefined }) {
  return (
    <span className="price" style={size ? { fontSize: size } : undefined}>
      {value}
    </span>
  );
}

export function StepperControl({ value = 1 }) {
  return (
    <span className="stepper">
      <button type="button" data-step="-1" aria-label="减少">−</button>
      <output>{value}</output>
      <button type="button" data-step="1" aria-label="增加">+</button>
    </span>
  );
}

export function ProductLine({
  image,
  alt,
  name,
  spec = null,
  price = null,
  trailing = null,
  href = null,
  clampName = false,
  ellipsisSpec = false,
  testId = undefined,
}) {
  const inner = (
    <>
      <img className="thumb" src={image} alt={alt ?? name} />
      <div className="info">
        <div className={clampName ? 'name clamp2' : 'name'}>{name}</div>
        {spec ? (
          <div className={ellipsisSpec ? 'muted ellipsis' : 'muted'}>{spec}</div>
        ) : null}
        {price !== null && !href ? (
          <div className="row between">
            <Price value={price} />
            {trailing}
          </div>
        ) : price !== null ? (
          <Price value={price} />
        ) : null}
      </div>
      {href ? trailing : null}
    </>
  );

  if (href) {
    return (
      <a className="line" href={href} data-testid={testId}>
        {inner}
      </a>
    );
  }

  return <div className="line">{inner}</div>;
}

export function KeyValueRow({ label, value, mutedLabel = false, boldLabel = false, isPrice = false }) {
  return (
    <div className="kv">
      {boldLabel ? (
        <Text weight="bold">{label}</Text>
      ) : mutedLabel ? (
        <Text color="secondary" size="sm">{label}</Text>
      ) : (
        <Text>{label}</Text>
      )}
      {isPrice ? <Price value={value} /> : typeof value === 'string' ? <Text>{value}</Text> : value}
    </div>
  );
}

export function StatusBlock({ iconName, tone = 'success', title, description = undefined, extra = null, actions = null }) {
  return (
    <section className="state">
      <EmptyState
        headingLevel={2}
        icon={
          <span className={`state-mark ${tone}`}>
            <Icon name={iconName} size="lg" />
          </span>
        }
        title={title}
        description={description}
        actions={actions}
      />
      {extra}
    </section>
  );
}

export function ShopRadioGroup({ name, value, options }) {
  return (
    <div className="shop-radio-group" data-radio-group={name}>
      <RadioList name={name} value={value} onChange={() => {}}>
        {options.map(opt => (
          <RadioListItem
            key={opt.value}
            value={opt.value}
            label={opt.label}
            description={opt.description}
            endContent={opt.endContent}
          />
        ))}
      </RadioList>
    </div>
  );
}

export { Badge, Button, Card, Divider, EmptyState, Heading, Icon, Link, Stack, Text, VStack };
