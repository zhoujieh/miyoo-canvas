// @ts-check
import React from 'react';

/** @type {Array<[string, RegExp]>} */
const SPECIMEN_MATCHERS = [
  ['button', /按钮|button|action(?!bar|sheet|area)/],
  ['switch', /开关|switch|toggle/],
  ['input', /输入框|文本框|搜索|数字|计数器|表单|input|textarea|search|number|counter|field|form/],
  ['select', /多选|单选|选择|下拉|日期|日历|checkbox|radio|select|picker|date|calendar|popview/],
  ['tag', /标签(?!页)|徽标|红点|链接|tag|badge|chip|pill|link/],
  ['media', /图片|照片|头像|图标|媒体|image|photo|avatar|icon|glyph|media/],
  ['typography', /字体|排版|颜色|色彩|间距|分割|font|typography|text|color|token|palette|spacer|divider/],
  ['navigation', /选项卡|标签页|分段|导航|顶栏|面包屑|侧边栏|菜单|操作栏|tab|segment|navbar|header|breadcrumb|sidebar|menu|nav|actionbar/],
  ['overlay', /弹窗|对话框|半屏|抽屉|操作面板|气泡|分享面板|dialog|modal|sheet|drawer|popover|tooltip|share/],
  ['feedback', /轻提示|消息条|通知|加载|骨架|结果|空状态|步骤|进度|toast|snackbar|push|notice|alert|loading|spinner|skeleton|result|empty|stepper|step|progress/],
  ['list', /单元格|列表|底栏|卡片|cell|list|footer|card/],
];

/**
 * 根据组件元信息匹配对应的极简几何封面类型（未命中统一回落 default）
 * @param {any} comp
 * @returns {string}
 */
export function resolveComponentSpecimenKind(comp) {
  if (!comp || typeof comp !== 'object') return 'default';
  const haystack = [comp.id, comp.name, comp.zhName]
    .filter(part => typeof part === 'string' && part.trim())
    .join(' ')
    .toLowerCase();
  for (const [kind, pattern] of SPECIMEN_MATCHERS) {
    if (pattern.test(haystack)) return kind;
  }
  return 'default';
}

/** @type {Record<string, () => React.ReactNode>} */
const SPECIMEN_RENDERERS = {
  button: () => (
    <div className="comp-spec-button comp-spec-t2">
      <span className="comp-spec-button-line comp-spec-t3" />
    </div>
  ),
  switch: () => (
    <div className="comp-spec-switch comp-spec-t2">
      <span className="comp-spec-switch-knob comp-spec-t3" />
    </div>
  ),
  input: () => (
    <div className="comp-spec-input comp-spec-t1">
      <span className="comp-spec-input-caret comp-spec-t3" />
      <span className="comp-spec-input-ph comp-spec-t2" />
    </div>
  ),
  select: () => (
    <div className="comp-spec-stack">
      <div className="comp-spec-inline">
        <span className="comp-spec-check comp-spec-t3" />
        <span className="comp-spec-bar comp-spec-w-lg comp-spec-t2" />
      </div>
      <div className="comp-spec-inline">
        <span className="comp-spec-check comp-spec-t1" />
        <span className="comp-spec-bar comp-spec-w-md comp-spec-t1" />
      </div>
    </div>
  ),
  tag: () => (
    <div className="comp-spec-row">
      <span className="comp-spec-pill comp-spec-pill--lg comp-spec-t3" />
      <span className="comp-spec-pill comp-spec-pill--sm comp-spec-t1" />
    </div>
  ),
  media: () => (
    <div className="comp-spec-media comp-spec-t1">
      <span className="comp-spec-media-sun comp-spec-t3" />
      <span className="comp-spec-media-hills comp-spec-t2" />
    </div>
  ),
  typography: () => (
    <div className="comp-spec-typo">
      <span className="comp-spec-typo-head comp-spec-t3" />
      <span className="comp-spec-bar comp-spec-w-full comp-spec-t2" />
      <span className="comp-spec-bar comp-spec-w-lg comp-spec-t1" />
    </div>
  ),
  navigation: () => (
    <div className="comp-spec-nav comp-spec-t1">
      <span className="comp-spec-nav-thumb comp-spec-t3" />
      <span className="comp-spec-nav-item">
        <span className="comp-spec-bar comp-spec-w-xs comp-spec-t2" />
      </span>
    </div>
  ),
  overlay: () => (
    <div className="comp-spec-overlay comp-spec-t1">
      <span className="comp-spec-bar comp-spec-w-sm comp-spec-t3" />
      <span className="comp-spec-bar comp-spec-w-full comp-spec-t2" />
      <div className="comp-spec-overlay-actions">
        <span className="comp-spec-overlay-pill comp-spec-t3" />
      </div>
    </div>
  ),
  feedback: () => (
    <div className="comp-spec-feedback comp-spec-t2">
      <span className="comp-spec-dot comp-spec-t3" />
      <span className="comp-spec-bar comp-spec-w-md comp-spec-t3" />
    </div>
  ),
  list: () => (
    <div className="comp-spec-list">
      <div className="comp-spec-list-row comp-spec-t1">
        <span className="comp-spec-dot comp-spec-dot--sm comp-spec-t3" />
        <span className="comp-spec-bar comp-spec-w-md comp-spec-t2" />
      </div>
      <div className="comp-spec-list-row comp-spec-t1">
        <span className="comp-spec-dot comp-spec-dot--sm comp-spec-t2" />
        <span className="comp-spec-bar comp-spec-w-sm comp-spec-t1" />
      </div>
    </div>
  ),
  default: () => (
    <div className="comp-spec-default">
      <span className="comp-spec-tile comp-spec-t3" />
      <span className="comp-spec-tile comp-spec-t1" />
      <span className="comp-spec-tile comp-spec-t1" />
      <span className="comp-spec-tile comp-spec-t2" />
    </div>
  ),
};

/**
 * 无样图组件卡片的极简低对比几何封面（纯 HTML/CSS、零边框、零彩色、零文字、亮暗自适应）
 * @param {{ comp: any }} props
 */
export function ComponentSpecimenThumb({ comp }) {
  const kind = resolveComponentSpecimenKind(comp);
  const renderSpecimen = SPECIMEN_RENDERERS[kind] || SPECIMEN_RENDERERS.default;
  return (
    <div className="comp-spec-stage" data-specimen-kind={kind} aria-hidden="true">
      {renderSpecimen()}
    </div>
  );
}
