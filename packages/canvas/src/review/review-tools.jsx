import React, { useEffect, useRef } from 'react';
import { PanelHeader, PanelShell, SectionHeader } from '../ui';
import { Dialog, KbdCombo, redoKeys, undoKeys } from '../ui/controls';

const shortcutGroups = [
  ['编辑', [
    [['V'], '进入／切换元素编辑模式'],
    [['T'], '进入／切换文本工具'],
    [[['⌘', '点击'], ['⌃', '点击']], '进入属性编辑，点选画板内元素'],
    [undoKeys, '撤销当前的属性或样式修改（输入框外）'],
    [redoKeys, '重做当前的属性或样式修改（输入框外）'],
    [[['Delete'], ['⌫']], '删除选中的画板、分组、自由元素或辅助线'],
    [[['⌘', '⇧', 'G'], ['⌃', '⇧', 'G']], '将选中画板成组，或解散选中分组'],
    [['⇧', 'S'], '进入／退出框选绘制分组模式'],
    [[...undoKeys, ...redoKeys], '撤销／重做移动（输入框外）'],
  ]],
  ['标注', [
    [['C'], '添加标注'],
    [['⏎'], '交给 Agent（或提交属性／回复）'],
    [[['⌘', '⏎'], ['⌃', '⏎']], '仅保存评论到修改单'],
    [['⇧', '⏎'], '在评论中换行'],
  ]],
  ['视图', [
    [['⌘', '0'], '显示全部'],
    [[['⌘', '+'], ['⌘', '=']], '放大画布'],
    [['⌘', '−'], '缩小画布'],
    [['␣'], '按住空格并拖动以平移画布'],
  ]],
  ['场景', [
    [['⌥'], '拖动画板：也可拖动选中边框，触摸长按标题带，按住修饰键关闭吸附'],
    [[['⌘', '.'], ['⇥']], '收放场景菜单（使用跳格键时，焦点须位于画布或空白处）'],
    [[['⌥', '↑'], ['⌥', '↓']], '场景栏内上移或下移场景'],
  ]],
  ['其他', [
    [['⎋'], '逐层关闭弹窗、元素点选、评论与检查器'],
    [[['ContextMenu'], ['⇧', 'F10']], '在焦点左下角打开画板操作菜单'],
    [[['↑'], ['↓'], ['Home'], ['End']], '在菜单内移动焦点'],
    [[['⏎'], ['␣']], '选择菜单项或激活聚焦按钮'],
    [['?'], '打开快捷键一览'],
  ]],
];

const editableSelector = 'input,textarea,select,[role="textbox"],[role="searchbox"],[role="combobox"],[role="spinbutton"]';

export function editingEvent(event) {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : null;
  if (path?.length) {
    const primary = path.find(node => node && (typeof node.matches === 'function' || typeof node.closest === 'function' || typeof node.isContentEditable === 'boolean'));
    if (primary) {
      if (typeof primary.isContentEditable === 'boolean') {
        if (primary.isContentEditable) return true;
        return path.some(node => Boolean(node?.matches?.(editableSelector))) || Boolean(primary.closest?.(editableSelector));
      }
      return path.some(node => Boolean(node?.matches?.(editableSelector + ',[contenteditable]:not([contenteditable="false"])'))) ||
        Boolean(primary.closest?.(editableSelector + ',[contenteditable]:not([contenteditable="false"])'));
    }
  }
  const target = (typeof window !== 'undefined' && event.target === window) || (typeof document !== 'undefined' && event.target === document)
    ? document.activeElement
    : event.target;
  if (typeof target?.isContentEditable === 'boolean') {
    if (target.isContentEditable) return true;
    return Boolean(target.closest?.(editableSelector));
  }
  return Boolean(target?.closest?.(editableSelector + ',[contenteditable]:not([contenteditable="false"])'));
}

export function composingEvent(event) {
  return event.isComposing || event.keyCode === 229;
}

function openLayer() {
  const role = ':is([role="menu"],[role="dialog"],[role="listbox"])';
  return document.querySelector('dialog[open], [popover]:popover-open' + role + ', [popover]:popover-open ' + role + ', [data-agent-picker-popover]:not([data-motion-exit])');
}

export function dispatchReviewKeydown(event, actions, hasOpenLayer = () => Boolean(openLayer())) {
  if (event.defaultPrevented || composingEvent(event) || event.repeat || event.altKey || hasOpenLayer()) return false;
  const { active, mode, changeMode, togglePanels, openHelp, dismissExpanded, dismissInspector, restore } = actions;
  const key = event.key.toLowerCase();
  const editable = editingEvent(event);
  let handled = true;
  if (active && event.metaKey !== event.ctrlKey && key === 'z' && mode === 'edit' && !editable) {
    handled = restore(event.shiftKey);
  } else if (event.metaKey && !event.ctrlKey && key === '.' && !event.shiftKey) {
    togglePanels();
  } else if (event.metaKey || event.ctrlKey) return false;
  else if (key === 'tab' && !event.shiftKey && !editable && !event.target.closest?.('button,a,summary,[tabindex]:not([tabindex="-1"])')) {
    togglePanels();
  } else if (!active) return false;
  else if (key === 'escape' && !event.shiftKey) {
    if (!dismissExpanded() && !dismissInspector()) {
      if (mode === 'preview') return false;
      changeMode('preview');
    }
  } else if (editable) return false;
  else if (key === '?') openHelp();
  else if (event.shiftKey) return false;
  else if (key === 'v') changeMode(mode === 'edit' ? 'preview' : 'edit');
  else if (key === 't') changeMode(mode === 'text' ? 'preview' : 'text');
  else if (key === 'c') changeMode('comment');
  else handled = false;
  if (handled) event.preventDefault();
  return handled;
}

export function dispatchCanvasDeleteKeydown(event, { active, mode, hasGuideSelection, selectedCount, canDeleteSingle = false, onDelete }) {
  if (!active || mode !== 'preview' || hasGuideSelection || (selectedCount < 2 && !(canDeleteSingle && selectedCount >= 1))) return false;
  if (event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return false;
  if (event.key !== 'Delete' && event.key !== 'Backspace') return false;
  if (composingEvent(event) || editingEvent(event)) return false;
  if (typeof document !== 'undefined' && openLayer()) return false;
  event.preventDefault();
  onDelete?.();
  return true;
}

export function useReviewShortcuts(actions) {
  const latest = useRef(actions);
  latest.current = actions;
  useEffect(() => {
    const keydown = event => dispatchReviewKeydown(event, latest.current);
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, []);
}

export function ShortcutGuide({ open, setOpen }) {
  return <Dialog className="ui-shortcut-guide" isOpen={open} onOpenChange={setOpen} aria-label="快捷键一览"
    width="min(480px, calc(100vw - 32px))" maxHeight="calc(100dvh - 64px)" padding={0}>
    <PanelShell header={<PanelHeader title="快捷键一览" onClose={() => setOpen(false)} />}>
      {shortcutGroups.map(([group, shortcuts]) => <section className="ui-shortcut-group" key={group}>
        <SectionHeader title={group} />
        {shortcuts.map(([keys, label]) => <div className="ui-shortcut-row" key={label}>
          <span>{label}</span>
          <KbdCombo keys={keys} />
        </div>)}
      </section>)}
    </PanelShell>
  </Dialog>;
}
