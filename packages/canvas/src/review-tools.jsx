import React, { useEffect, useRef } from 'react';
import { PanelHeader, PanelShell, SectionHeader } from './ui';
import { Dialog } from './ui/controls';

const shortcutGroups = [
  ['编辑', [
    ['V', '编辑元素，直接在页面内点选'],
    ['⌘ / Ctrl + Z', '撤销当前的属性或样式修改（输入框外）'],
    ['⌘ / Ctrl + ⇧ + Z', '重做当前的属性或样式修改（输入框外）'],
    ['Delete / Backspace', '删除选中的辅助线'],
    ['⌘ / Ctrl + Z / ⌘ / Ctrl + ⇧ + Z', '撤销／重做移动（输入框外）'],
  ]],
  ['标注', [
    ['C', '添加标注'],
    ['Enter', '提交评论或属性修改'],
    ['Shift+Enter', '在评论中换行'],
  ]],
  ['视图', [
    ['Z', '回到预览'],
    ['⌘0', '显示全部'],
    ['⌘+ / ⌘=', '放大画布'],
    ['⌘−', '缩小画布'],
    ['Space + 拖动', '平移画布'],
  ]],
  ['场景', [
    ['拖动标题带', '拖动画板：也可拖动选中边框，触摸长按标题带，按住 Alt 关闭吸附'],
    ['⌘. / Tab', '收放场景菜单（Tab 在画布或空白处）'],
    ['Alt+↑ / Alt+↓', '场景栏内上移或下移场景'],
  ]],
  ['其他', [
    ['Esc', '逐层关闭弹窗、元素点选、评论与检查器'],
    ['ContextMenu / Shift+F10', '在焦点左下角打开画板操作菜单'],
    ['↑ / ↓ / Home / End', '在菜单内移动焦点'],
    ['Enter / Space', '选择菜单项或激活聚焦按钮'],
    ['?', '打开快捷键一览'],
  ]],
];

export function editingEvent(event) {
  return Boolean(event.target.closest?.('input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="combobox"]'));
}

export function composingEvent(event) {
  return event.isComposing || event.keyCode === 229;
}

function openLayer() {
  const role = ':is([role="menu"],[role="dialog"],[role="listbox"])';
  return document.querySelector('dialog[open], [popover]:popover-open' + role + ', [popover]:popover-open ' + role);
}

export function useReviewShortcuts(actions) {
  const latest = useRef(actions);
  latest.current = actions;
  useEffect(() => {
    function keydown(event) {
      if (event.defaultPrevented || composingEvent(event) || event.repeat || event.altKey || openLayer()) return;
      const { active, mode, changeMode, togglePanels, openHelp, dismissExpanded, dismissInspector, restore } = latest.current;
      const key = event.key.toLowerCase();
      const editable = editingEvent(event);
      let handled = true;
      if (active && event.metaKey !== event.ctrlKey && key === 'z' && mode === 'edit' && !editable) {
        handled = restore(event.shiftKey);
      } else if (event.metaKey && !event.ctrlKey && key === '.' && !event.shiftKey) {
        togglePanels();
      } else if (event.metaKey || event.ctrlKey) return;
      else if (key === 'tab' && !event.shiftKey && !editable && !event.target.closest?.('button,a,summary,[tabindex]:not([tabindex="-1"])')) {
        togglePanels();
      } else if (!active) return;
      else if (key === 'escape' && !event.shiftKey) {
        if (!dismissExpanded() && !dismissInspector()) {
          if (mode === 'preview') return;
          changeMode('preview');
        }
      } else if (editable) return;
      else if (key === '?') openHelp();
      else if (event.shiftKey) return;
      else if (key === 'v') changeMode('edit');
      else if (key === 'c') changeMode('comment');
      else if (key === 'z' && mode !== 'preview') changeMode('preview');
      else handled = false;
      if (handled) event.preventDefault();
    }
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
        {shortcuts.map(([keys, label]) => <div className="ui-shortcut-row" key={keys}>
          <span>{label}</span>
          <kbd className="ui-shortcut-keys" aria-label={keys}>
            {keys.split(/( \/ | \+ |(?<=Alt|Shift)\+)/).map((part, index) => {
              const key = part.trim();
              return key === '+' || key === '/' ? <span key={index}>{key}</span> : <span className="ui-shortcut-key" key={index}>{key}</span>;
            })}
          </kbd>
        </div>)}
      </section>)}
    </PanelShell>
  </Dialog>;
}
