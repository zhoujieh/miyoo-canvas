/** @typedef {{x: number, y: number, s: number}} Camera 世界坐标下的视口左上角与缩放。 */
/** @typedef {{id: string, x: number, y: number, w: number, h: number, title: string, url?: string, thumb?: string|number, device?: string}} Board */
/** @typedef {{boards: Board[], edges: {from: string, to: string, type: string, label?: string}[], groups?: {id: string, boardIds: string[]}[]}} Scene 板坐标均为世界坐标。 */
/** @typedef {{id: string, x: number, y: number}} BoardDrop 世界坐标下的板左上角。 */
/** @typedef {() => void} Unsubscribe */
/** @typedef {(host: HTMLElement, state: {camera: Camera, visibleBoards: Board[], scene: Scene}) => void} LayerRender
 * host 的原点及缩放由引擎同步。渲染函数自行维护自己的 DOM，取消注册时引擎移除 host。
 */

/**
 * @typedef {Object} EngineAdapter
 * @property {(scene: Scene) => void} setScene 替换当前场景。
 * @property {() => Camera} getCamera
 * @property {(camera: Camera) => Camera} setCamera
 * @property {(boardId: string) => Camera} focus
 * @property {() => Camera} fitView
 * @property {(cb: (camera: Camera) => void) => Unsubscribe} onViewportChange
 * @property {(cb: (drop: BoardDrop) => void) => Unsubscribe} onBoardDrop
 * @property {() => Board[]} getVisibleBoards 按板矩形与视口相交判定。
 * @property {(name: string, render: LayerRender) => Unsubscribe} registerLayer
 */

// B 将 Camera 映射到 Konva Stage position/scale，dragend 给出板落点。
// B 用板矩形裁剪结果提供可见板，并同步 DOM 世界层。
// D 用 Canvas2D 变换与 Pointer Events 提供相机和落点。
// D 用 rbush 提供可见板，并将同一世界变换应用到 DOM 层。
