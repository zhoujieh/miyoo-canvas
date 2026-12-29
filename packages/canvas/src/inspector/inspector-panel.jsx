// @ts-check
import React from 'react';
import { Text } from '../ui/controls';
import { PanelShell, PanelHeader } from '../ui';

export function InspectorPanel(/** @type {any} */ { title, subtitle, actions, notice, footer, className, children }) {
  return <PanelShell className={['ui-inspector', className].filter(Boolean).join(' ')} bodyClassName="inspector-content"
    header={<PanelHeader title={title} subtitle={subtitle} actions={actions} className="inspector-title" titleClassName="inspector-title-label" />}>
    {notice && <Text className="inspector-fields" role="status">{notice}</Text>}
    {children}
    {footer}
  </PanelShell>;
}
