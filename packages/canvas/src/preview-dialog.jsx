import React from 'react';
import { Dialog, HStack, Layout, LayoutContent, LayoutFooter } from './ui/controls';
import { PanelHeader } from './ui';

export function PreviewDialog({ title, onClose, purpose, width, children, footer }) {
  return <Dialog isOpen onOpenChange={onClose} aria-label={title} purpose={purpose} width={width}>
    <Layout
      header={<PanelHeader title={title} onClose={onClose} />}
      content={<LayoutContent>{children}</LayoutContent>}
      footer={footer && <LayoutFooter><HStack gap={2} justify="end" wrap="wrap">{footer}</HStack></LayoutFooter>}
    />
  </Dialog>;
}
