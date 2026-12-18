import React, { useState } from 'react';
import { Button, IconButton } from '../ui/controls';
import { Glyph } from '../ui/icons';

/**
 * 外部直改 `canvas/layout.json` 轻提示条：展示受影响画板数量，提供一键还原与忽略操作。
 */
export function LayoutExternalBanner({ externalChange, onRestore, onDismiss }) {
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState('');

  if (!externalChange?.active || !(externalChange.changedCount > 0)) return null;

  async function handleRestore() {
    if (restoring) return;
    setRestoring(true);
    setError('');
    try {
      const result = await onRestore?.();
      if (result && !result.ok) {
        setError(result.message || '还原失败，请重试');
      }
    } catch {
      setError('还原失败，请检查画板服务连接');
    } finally {
      setRestoring(false);
    }
  }

  async function handleDismiss() {
    if (restoring) return;
    setError('');
    await onDismiss?.();
  }

  return (
    <div
      className="ui-external-layout-banner"
      role="status"
      aria-live="polite"
      data-testid="layout-external-banner"
      data-changed-count={externalChange.changedCount}
    >
      <span className="ui-external-layout-text">
        {error || `外部改动了 ${externalChange.changedCount} 个画板位置`}
      </span>
      <div className="ui-external-layout-actions">
        <IconButton
          size="sm"
          variant="primary"
          label="一键还原"
          tooltip="一键还原"
          isLoading={restoring}
          isDisabled={restoring}
          data-testid="layout-external-restore"
          icon={<Glyph name="RotateCcw" />}
          onClick={handleRestore}
        />
        <Button
          size="sm"
          variant="ghost"
          label="忽略外部布局改动提示"
          isDisabled={restoring}
          data-testid="layout-external-dismiss"
          onClick={handleDismiss}
        >
          <Glyph name="X" />
        </Button>
      </div>
    </div>
  );
}
