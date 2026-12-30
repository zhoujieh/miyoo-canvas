// @ts-check
// 随工作台静态资产发布的 6 款 MiYoo 圆形插画预设头像（扁平拷入 dist/，通过 /ui/ 静态路由加载）
export const PRESET_PORTRAITS = Object.freeze([
  Object.freeze({ id: 'miyoo-1', label: '插画 1 · 奶茶卷发', src: '/ui/portrait-miyoo-1.png' }),
  Object.freeze({ id: 'miyoo-2', label: '插画 2 · 森林短发', src: '/ui/portrait-miyoo-2.png' }),
  Object.freeze({ id: 'miyoo-3', label: '插画 3 · 蜜桃短发', src: '/ui/portrait-miyoo-3.png' }),
  Object.freeze({ id: 'miyoo-4', label: '插画 4 · 晴空马尾', src: '/ui/portrait-miyoo-4.png' }),
  Object.freeze({ id: 'miyoo-5', label: '插画 5 · 柠檬暖发', src: '/ui/portrait-miyoo-5.png' }),
  Object.freeze({ id: 'miyoo-6', label: '插画 6 · 樱粉双丸子', src: '/ui/portrait-miyoo-6.png' }),
]);

export const DEFAULT_PORTRAIT_ID = PRESET_PORTRAITS[0].id;
const portraitMap = new Map(PRESET_PORTRAITS.map(item => [item.id, item]));

export function isPresetPortraitId(/** @type {any} */ id) {
  return typeof id === 'string' && portraitMap.has(/** @type {any} */ (id));
}

/** @returns {any} */
export function portraitById(/** @type {any} */ id) {
  return isPresetPortraitId(id) ? portraitMap.get(/** @type {any} */ (id)) : PRESET_PORTRAITS[0];
}

export function defaultPortraitForName(/** @type {any} */ name) {
  const text = typeof name === 'string' ? name.trim() : '';
  if (!text) return PRESET_PORTRAITS[0];
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  }
  return PRESET_PORTRAITS[hash % PRESET_PORTRAITS.length];
}
