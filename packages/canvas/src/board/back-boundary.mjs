// @ts-check
// 首层返回边界：页面在层内无历史可退且处于首层时，桥会拦截原生返回并上报边界事件。
// 画布收到后只做轻提示，不改变镜头与选中状态。
export const BACK_BOUNDARY_NOTICE = '已是流程起点';

export function createBackBoundaryHub() {
  const listeners = new Set();
  return {
    subscribe(/** @type {any} */ listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(/** @type {any} */ boardId) {
      for (const listener of listeners) listener(boardId);
    },
  };
}
