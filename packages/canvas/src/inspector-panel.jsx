import React from 'react';
import { Text } from './ui/controls';
import { Panel, PanelHeader } from './ui';

export function InspectorPanel({ title, subtitle, actions, notice, footer, className, children }) {
  return <Panel className={['ui-inspector', className].filter(Boolean).join(' ')}>
    <PanelHeader title={title} subtitle={subtitle} actions={actions} className="inspector-title" titleClassName="inspector-title-label" />
    <div className="inspector-content">
      {notice && <Text className="inspector-fields" role="status">{notice}</Text>}
      {children}
    </div>
    {footer}
  </Panel>;
}
