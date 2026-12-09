import React from 'react';
import { Dialog, DialogHeader, HStack, Layout, LayoutContent, LayoutFooter } from './ui/controls';

export function PreviewDialog({ title, onClose, purpose, width, children, footer }) {
  return <Dialog isOpen onOpenChange={onClose} purpose={purpose} width={width}>
    <Layout
      header={<DialogHeader title={title} onOpenChange={onClose} />}
      content={<LayoutContent>{children}</LayoutContent>}
      footer={footer && <LayoutFooter><HStack gap={2} justify="end" wrap="wrap">{footer}</HStack></LayoutFooter>}
    />
  </Dialog>;
}
