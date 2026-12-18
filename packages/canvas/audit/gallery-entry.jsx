import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../src/tokens.css';
import '../src/ui/shell.css';
import '../src/workspace.css';
import {
  Badge, Button, IconButton, KbdCombo, MiYooProvider, NumberInput, Selector, Slider, TextArea, TextInput, canvasTheme,
} from '../src/ui/controls';
import {
  EmptyState, Field, ListRow, PanelHeader, PanelShell, Pill, SectionHeader, Segmented, ToolButton, ToolCapsule,
} from '../src/ui';
import { Glyph } from '../src/ui/icons';
import { isLowContrastSwatch } from '../src/workspace/color-contrast.mjs';

const params = new URLSearchParams(location.search);
const initialTheme = params.get('theme') === 'dark' ? 'dark' : 'light';
document.documentElement.dataset.theme = initialTheme;

function Cell({ primitive, state, label, children }) {
  return <div className="gallery-cell" data-primitive={primitive} data-state={state} aria-label={`${primitive} ${state}${label ? ' ' + label : ''}`}>
    {children}
  </div>;
}

function Gallery({ mode }) {
  const [segment, setSegment] = useState('all');
  const [expanded, setExpanded] = useState(true);
  const [collapsed, setCollapsed] = useState(false);

  return <MiYooProvider theme={canvasTheme} mode={mode}>
    <div className="workspace" style={{
      minHeight: '100vh',
      padding: '16px',
      background: 'var(--colors-canvas)',
      display: 'grid',
      gap: '16px',
      alignContent: 'start',
    }}>
      <PanelShell className="ui-glass gallery-panel" style={{ width: '100%', maxWidth: '1320px', marginInline: 'auto' }}
        header={<PanelHeader title="UI" subtitle="gallery" actions={<ToolButton label="关闭" icon="X" size={16} />} />}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: '12px', alignItems: 'center' }}>
          <Cell primitive="Button" state="default"><Button size="sm" variant="secondary" label="保存" /></Cell>
          <Cell primitive="Button" state="primary"><Button size="sm" variant="primary" label="确定" /></Cell>
          <Cell primitive="Button" state="ghost"><Button size="sm" variant="ghost" label="取消" /></Cell>
          <Cell primitive="Button" state="disabled"><Button size="sm" variant="secondary" label="禁用" isDisabled /></Cell>
          <Cell primitive="Button" state="hover"><Button size="sm" variant="secondary" label="悬停" data-gallery-interactive="hover" /></Cell>
          <Cell primitive="Button" state="focus"><Button size="sm" variant="secondary" label="聚焦" data-gallery-interactive="focus" /></Cell>
          <Cell primitive="Button" state="active"><Button size="sm" variant="secondary" label="按下" data-gallery-interactive="active" /></Cell>

          <Cell primitive="IconButton" state="default"><IconButton size="sm" variant="ghost" label="复制" icon={<Glyph name="Copy" />} /></Cell>
          <Cell primitive="IconButton" state="selected"><IconButton size="sm" variant="ghost" label="固定" aria-pressed="true" icon={<Glyph name="Pin" />} /></Cell>
          <Cell primitive="IconButton" state="disabled"><IconButton size="sm" variant="ghost" label="禁用图标" isDisabled icon={<Glyph name="Trash2" />} /></Cell>
          <Cell primitive="ToolCapsule" state="default">
            <ToolCapsule groups={[{
              id: 'tools', label: '工具',
              actions: <>
                <ToolButton label="选择" icon="MousePointer2" selected />
                <ToolButton label="标注" icon="MessageSquarePlus" />
              </>,
            }]} />
          </Cell>

          <Cell primitive="TextInput" state="default"><TextInput label="默认输入" isLabelHidden size="sm" placeholder="14px" /></Cell>
          <Cell primitive="TextInput" state="filled"><TextInput label="有值输入" isLabelHidden size="sm" value="#18181B" onChange={() => {}} /></Cell>
          <Cell primitive="TextInput" state="disabled"><TextInput label="禁用输入" isLabelHidden size="sm" value="16px" isDisabled onChange={() => {}} /></Cell>

          <Cell primitive="NumberInput" state="filled">
            <NumberInput label="字号" isLabelHidden size="sm" value={14} units="px" hasNumberSteppers onChange={() => {}} />
          </Cell>
          <Cell primitive="NumberInput" state="disabled">
            <NumberInput label="禁用数值" isLabelHidden size="sm" value={24} units="px" isDisabled onChange={() => {}} />
          </Cell>

          <Cell primitive="Selector" state="filled">
            <Selector label="字重" isLabelHidden size="sm" value="600" options={[{ label: '400', value: '400' }, { label: '600', value: '600' }]} onChange={() => {}} />
          </Cell>
          <Cell primitive="Selector" state="disabled">
            <Selector label="禁用下拉" isLabelHidden size="sm" value="400" isDisabled options={[{ label: '400', value: '400' }]} onChange={() => {}} />
          </Cell>

          <Cell primitive="TextArea" state="default"><TextArea label="多行输入" isLabelHidden size="sm" placeholder="输入" /></Cell>

          <Cell primitive="Field" state="default"><Field placeholder="100" unit="px" aria-label="默认字段" /></Cell>
          <Cell primitive="Field" state="changed"><Field value="24" unit="px" changed aria-label="已改字段" onChange={() => {}} /></Cell>
          <Cell primitive="Field" state="disabled"><Field value="12" unit="px" disabled aria-label="禁用字段" onChange={() => {}} /></Cell>

          <Cell primitive="Segmented" state="selected">
            <Segmented label="筛选" value={segment} onChange={setSegment} options={[{ value: 'all', label: '全部' }, { value: 'changed', label: '已改' }]} />
          </Cell>
          <Cell primitive="Segmented" state="disabled">
            <Segmented label="禁用分段" value="all" isDisabled onChange={() => {}} options={[{ value: 'all', label: '全部' }, { value: 'open', label: '未处理' }]} />
          </Cell>

          <Cell primitive="ListRow" state="default"><ListRow text="场景" meta="12" icon={<Glyph name="Layers" />} /></Cell>
          <Cell primitive="ListRow" state="selected"><ListRow text="当前" meta="3" selected icon={<Glyph name="LayoutGrid" />} /></Cell>

          <Cell primitive="SectionHeader" state="expanded"><SectionHeader title="分组" count={4} expanded={expanded} onToggle={() => setExpanded(v => !v)} /></Cell>
          <Cell primitive="SectionHeader" state="collapsed"><SectionHeader title="收起" count={2} expanded={collapsed} onToggle={() => setCollapsed(v => !v)} /></Cell>

          <Cell primitive="KbdCombo" state="default"><KbdCombo keys={[['⌘', '⇧', 'Z']]} /></Cell>
          <Cell primitive="Badge" state="default"><div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}><Badge label="12" /><Pill>80%</Pill></div></Cell>
          <Cell primitive="Slider" state="default"><Slider label="滑块" isLabelHidden min={0} max={100} value={60} valueDisplay="none" onChange={() => {}} /></Cell>

          <Cell primitive="Swatch" state="low-contrast">
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
              <IconButton size="sm" variant="ghost" label="白色色块" className="canvas-inspector-swatch"
                data-painted="" data-low-contrast={isLowContrastSwatch('#FFFFFF', mode) ? 'true' : undefined}
                style={{ '--canvas-swatch-color': '#FFFFFF' }} />
              <IconButton size="sm" variant="ghost" label="深色色块" className="canvas-inspector-swatch"
                data-painted="" data-low-contrast={isLowContrastSwatch('#18181B', mode) ? 'true' : undefined}
                style={{ '--canvas-swatch-color': '#18181B' }} />
              <span className="ui-diff-swatch" data-low-contrast={isLowContrastSwatch('#FFFFFF', mode) ? 'true' : undefined}
                style={{ '--diff-swatch-color': '#FFFFFF' }} aria-hidden="true" />
            </div>
          </Cell>

          <Cell primitive="EmptyState" state="default"><EmptyState title="暂无内容" hint="新建" action="新建" onAction={() => {}} /></Cell>
        </div>
      </PanelShell>
    </div>
  </MiYooProvider>;
}

createRoot(document.getElementById('root')).render(<Gallery mode={initialTheme} />);
