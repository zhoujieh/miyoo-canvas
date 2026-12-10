import React, { cloneElement, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { KbdCombo, Tooltip } from './ui/controls';

export function ShortcutTooltip({ label, shortcut, children, keepFocus = false }) {
  const keys = Array.isArray(shortcut) ? shortcut : [shortcut];
  const content = <span className="canvas-shortcut-tip"><span>{label}</span><KbdCombo keys={keys} /></span>;
  return keepFocus ? <FocusTooltip content={content}>{children}</FocusTooltip>
    : <Tooltip focusTrigger="always" content={content}>{children}</Tooltip>;
}

function FocusTooltip({ content, children }) {
  const id = useId();
  const anchor = useRef(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [position, setPosition] = useState(null);
  function locate() {
    const { left, top, height } = anchor.current.getBoundingClientRect();
    setPosition({ left: left - 8, top: top + height / 2 });
  }
  const opened = (hovered || focused) && position;
  return <span className="ui-tool-tip-trigger" ref={anchor}
    onPointerEnter={event => { if (event.pointerType === 'mouse') { locate(); setHovered(true); } }}
    onPointerLeave={() => setHovered(false)}
    onFocus={() => { locate(); setFocused(true); }} onBlur={() => setFocused(false)}
    onKeyDown={event => { if (event.key === 'Escape') { setFocused(false); setHovered(false); } }}>
    {cloneElement(children, { 'aria-describedby': opened ? id : undefined })}
    {opened && createPortal(<div className="ui-tool-tip" role="tooltip" id={id} style={position}>{content}</div>, document.body)}
  </span>;
}
