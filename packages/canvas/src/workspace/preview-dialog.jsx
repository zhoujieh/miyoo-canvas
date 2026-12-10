import React from 'react';
import { Dialog, HStack } from '../ui/controls';
import { PanelHeader, PanelShell } from '../ui';

export function PreviewDialog({ title, onClose, purpose, width, children, footer }) {
  return <Dialog isOpen onOpenChange={onClose} aria-label={title} purpose={purpose} width={width} padding={0}>
    <PanelShell header={<PanelHeader title={title} onClose={onClose} />}>
      {children}
      {footer && <HStack className="ui-dialog-actions" gap={2} justify="end" wrap="wrap">{footer}</HStack>}
    </PanelShell>
  </Dialog>;
}
