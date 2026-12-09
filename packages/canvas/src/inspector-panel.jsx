import React from 'react';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { Layout, LayoutContent, LayoutHeader } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';

export function InspectorPanel({ title, actions, notice, footer, className, children }) {
  return <Layout height="fill" padding={0} className={className}
    header={<LayoutHeader padding={0} className="inspector-title">
      <HStack width="100%" gap={2} align="center" justify="between">
        <Heading level={2} maxLines={1} className="panel-title inspector-title-label">{title}</Heading>
        {actions && <HStack gap={0.5} align="center" className="inspector-header-actions">{actions}</HStack>}
      </HStack>
    </LayoutHeader>}
    content={<LayoutContent padding={0} isScrollable className="inspector-content">
      {notice && <Text className="inspector-fields" role="status">{notice}</Text>}
      {children}
    </LayoutContent>}
    footer={footer} />;
}
