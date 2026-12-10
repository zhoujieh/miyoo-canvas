const defaultIcons = { flow: 'Workflow', page: 'FileText', section: 'Folder' };

export const sceneNavIcons = Object.freeze({
  daohang: 'Navigation',
  ren: 'User',
  duoren: 'Users',
  xiaochuanghuifu: 'PictureInPicture2',
  suo: 'LockKeyhole',
  fenxiangjiu: 'Share',
  zhuangxiu: 'PaintbrushVertical',
  renwu: 'ClipboardCheck',
  guidang: 'FolderOpen',
  mulu: 'List',
  lianjie: 'Link',
  shijian: 'Clock',
  biji: 'FileText',
  biaoqianfenzu: 'Tags',
  bijiheji: 'Layers',
  fabushangpin: 'ShoppingBag',
});

export function sceneNavGlyph(kind, configuredIcon) {
  const configured = typeof configuredIcon === 'string' ? configuredIcon.replace(/^icon-/, '') : '';
  return Object.hasOwn(sceneNavIcons, configured) ? sceneNavIcons[configured] : defaultIcons[kind] ?? defaultIcons.section;
}
