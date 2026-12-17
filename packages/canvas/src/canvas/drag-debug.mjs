// 仅调试：localStorage.setItem('miyoo.debugDrag', '1') 后刷新页面才启用，默认关闭、不挂任何监听。
// 记录拖动相关的指针/焦点事件时间线，以及谁调用了 setPointerCapture/releasePointerCapture（含调用栈），
// 用于定位「快速拖动松手回原位」之类问题；在控制台过滤 "[drag]" 即可复制。
export function installDragDebug(plane) {
  let enabled = false;
  try { enabled = globalThis.localStorage?.getItem('miyoo.debugDrag') === '1'; } catch { /* 无存储 */ }
  if (!enabled || !plane) return () => {};
  const start = performance.now();
  const name = node => {
    if (!node) return '';
    const cls = typeof node.className === 'string' ? node.className : node.className?.baseVal ?? '';
    return (node.tagName ?? '') + '.' + cls.split(' ').slice(0, 2).join('.');
  };
  const log = (...args) => console.debug('[drag]', Math.round(performance.now() - start), ...args);
  const state = () => ({
    press: plane.hasAttribute('data-board-press'),
    moving: plane.hasAttribute('data-board-moving'),
    focus: document.hasFocus(),
  });
  const types = ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'lostpointercapture', 'gotpointercapture', 'dragstart', 'click', 'contextmenu'];
  const onPointer = event => {
    if (event.type === 'pointermove' && !state().press) return;
    log(event.type, { id: event.pointerId, buttons: event.buttons, trusted: event.isTrusted, type: event.pointerType, x: Math.round(event.clientX), y: Math.round(event.clientY), target: name(event.target), ...state() });
  };
  const onOther = event => log(event.type, name(event.target), state());
  for (const type of types) document.addEventListener(type, onPointer, true);
  for (const type of ['blur', 'focus']) window.addEventListener(type, onOther, true);
  for (const type of ['focusin', 'focusout', 'visibilitychange']) document.addEventListener(type, onOther, true);
  const proto = Element.prototype;
  const originals = { set: proto.setPointerCapture, release: proto.releasePointerCapture };
  const stack = () => (new Error().stack ?? '').split('\n').slice(2, 7).map(line => line.trim()).join(' <- ');
  proto.setPointerCapture = function patchedSet(id) {
    log('setPointerCapture', name(this), id, stack());
    return originals.set.call(this, id);
  };
  proto.releasePointerCapture = function patchedRelease(id) {
    log('releasePointerCapture', name(this), id, stack());
    return originals.release.call(this, id);
  };
  log('debugDrag 已启用', navigator.userAgent);
  return () => {
    for (const type of types) document.removeEventListener(type, onPointer, true);
    for (const type of ['blur', 'focus']) window.removeEventListener(type, onOther, true);
    for (const type of ['focusin', 'focusout', 'visibilitychange']) document.removeEventListener(type, onOther, true);
    proto.setPointerCapture = originals.set;
    proto.releasePointerCapture = originals.release;
  };
}
