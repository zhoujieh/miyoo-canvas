import React from 'react';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { HStack } from '@astryxdesign/core/HStack';
import { Layout, LayoutContent, LayoutFooter } from '@astryxdesign/core/Layout';

export function PreviewDialog({ title, onClose, purpose, width, children, footer }) {
  return <Dialog isOpen onOpenChange={onClose} purpose={purpose} width={width}>
    <Layout
      header={<DialogHeader title={title} onOpenChange={onClose} />}
      content={<LayoutContent>{children}</LayoutContent>}
      footer={footer && <LayoutFooter><HStack gap={2} justify="end" wrap="wrap">{footer}</HStack></LayoutFooter>}
    />
  </Dialog>;
}
