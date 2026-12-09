// 场景名称与导航图标的映射。
const defaultIcons = { section: 'guidang', page: 'mulu', flow: 'lianjie' };
const glyphs = {
  daohang: '\ue798', ren: '\ue659', duoren: '\ue638', xiaochuanghuifu: '\ue73b',
  suo: '\ue66d', fenxiangjiu: '\ue6f6', zhuangxiu: '\ue6b1', renwu: '\ue6ed',
  guidang: '\ue60f', mulu: '\ue747', lianjie: '\ue654', shijian: '\ue68a',
  biji: '\ue789', biaoqianfenzu: '\ue756', bijiheji: '\ue78f', fabushangpin: '\ue748',
};

export function sceneNavGlyph(kind, configuredIcon) {
  const configured = typeof configuredIcon === 'string' ? configuredIcon.replace(/^icon-/, '') : '';
  return Object.hasOwn(glyphs, configured) ? configured : defaultIcons[kind];
}

export function sceneNavCharacter(kind, configuredIcon) {
  return glyphs[sceneNavGlyph(kind, configuredIcon)];
}
