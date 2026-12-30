// @ts-check
import React from 'react';
import { PanelHeader, PanelShell, SectionHeader } from '../ui';
import { Dialog, KbdCombo, Tooltip } from '../ui/controls';
import { Glyph } from '../ui/icons';
import { filterShortcutGroups } from '../workspace/capabilities.mjs';
import {
  SHORTCUT_GROUPS,
  composingEvent,
  detectMacPlatform,
  dispatchCanvasDeleteKeydown,
  dispatchReviewKeydown,
  editingEvent,
  isTextInputEvent,
  openLayer,
  resolvePlatformShortcutGroups,
  useReviewShortcuts,
} from './review-shortcuts.mjs';

export {
  SHORTCUT_GROUPS,
  composingEvent,
  detectMacPlatform,
  dispatchCanvasDeleteKeydown,
  dispatchReviewKeydown,
  editingEvent,
  isTextInputEvent,
  openLayer,
  resolvePlatformShortcutGroups,
  useReviewShortcuts,
};

export function ShortcutRowList(/** @type {any} */ { shortcuts, className = 'ui-shortcut-list' }) {
  return <div className={className}>
    {shortcuts.map((/** @type {any} */ { keys, label, hint }) => <div className="ui-shortcut-row" key={label}>
      <span className="ui-shortcut-label">
        <span>{label}</span>
        {hint && <Tooltip content={hint} placement="above" alignment="start" focusTrigger="always" hasHoverIndication={false}>
          <button type="button" className="ui-shortcut-hint" aria-label={`${label}说明：${hint}`}>
            <Glyph name="Info" size={12} />
          </button>
        </Tooltip>}
      </span>
      <KbdCombo keys={keys} />
    </div>)}
  </div>;
}

export function ShortcutGroupsList(/** @type {any} */ { groups, className = 'ui-shortcut-grid', testId }) {
  return <div className={className} data-testid={testId}>
    {groups.map((/** @type {any} */ [group, shortcuts]) => <section className="ui-shortcut-group" key={group}>
      <SectionHeader title={group} />
      <ShortcutRowList shortcuts={shortcuts} />
    </section>)}
  </div>;
}

export function ShortcutGuide(/** @type {any} */ { open, setOpen, capabilities = null, isMac = detectMacPlatform() }) {
  const visibleGroups = filterShortcutGroups(/** @type {Array<[string, any[]]>} */ (resolvePlatformShortcutGroups(isMac)), capabilities);
  return <Dialog className="ui-shortcut-guide" data-state={open ? 'open' : 'closing'} isOpen={open} onOpenChange={setOpen} aria-label="快捷键一览"
    width="min(760px, calc(100vw - 32px))" maxHeight="min(72dvh, 560px)" padding={0}>
    <PanelShell header={<PanelHeader title="快捷键一览" onClose={() => setOpen(false)} />}>
      <ShortcutGroupsList groups={visibleGroups} />
    </PanelShell>
  </Dialog>;
}
