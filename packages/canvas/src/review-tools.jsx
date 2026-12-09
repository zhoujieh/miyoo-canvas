import React, { useEffect, useRef } from 'react';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { HStack } from '@astryxdesign/core/HStack';
import { Layout, LayoutContent } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { ShortcutTooltip } from './shortcut-tooltip';

export const shortcutList = [
  ['V', '编辑元素，直接在页面内点选'],
  ['C', '添加标注'],
  ['Z', '回到预览'],
  ['Esc', '逐层关闭弹窗、元素点选、评论与检查器'],
  ['⌘0', '显示全部'],
  ['⌘+ / ⌘=', '放大画布'],
  ['⌘−', '缩小画布'],
  ['Space + 拖动', '平移画布'],
  ['⌘. / Tab', '收放场景菜单（Tab 在画布或空白处）'],
  ['Alt+↑ / Alt+↓', '场景栏内上移或下移场景'],
  ['Enter', '提交评论或属性修改'],
  ['Shift+Enter', '在评论中换行'],
  ['⌘ / Ctrl + Z', '撤销当前的属性或样式修改（输入框外）'],
  ['⌘ / Ctrl + Shift + Z', '重做当前的属性或样式修改（输入框外）'],
  ['Delete / Backspace', '删除选中的辅助线'],
  ['ContextMenu / Shift+F10', '在焦点左下角打开画板操作菜单'],
  ['↑ / ↓ / Home / End', '在菜单内移动焦点'],
  ['Enter / Space', '选择菜单项或激活聚焦按钮'],
  ['?', '打开快捷键一览'],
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
  return <Dialog isOpen={open} onOpenChange={setOpen} aria-label="快捷键一览" width={540}>
    <Layout header={<DialogHeader title="快捷键一览" onOpenChange={setOpen} />}
      content={<LayoutContent padding={3} isScrollable>
        <VStack gap={1}>
          {shortcutList.map(([keys, label]) => <HStack key={keys} align="center" justify="between" gap={2}>
            <Text>{label}</Text>
            <ShortcutTooltip label={label} shortcut={keys}><kbd>{keys}</kbd></ShortcutTooltip>
          </HStack>)}
        </VStack>
      </LayoutContent>} />
  </Dialog>;
}
