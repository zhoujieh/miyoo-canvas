import React from 'react';
import { Selector, VStack } from '../ui/controls';
import { Field } from '../ui';
import { InspectorSection } from '../inspector/canvas-inspector-controls';
import { usePanelState } from '../ui/use-panel-state';

const DEFAULT_VALUE = '__default__';
const NONE_MOCK_VALUE = '__none__';

/**
 * 构造画板 `data` 字段的局部更新补丁（合并写入 identity / mock，并顺手收口旧 data.mode）。
 */
export function buildScenarioDataPatch(currentData, { identity, mock }) {
  const patch = {};
  if (identity !== undefined) {
    patch.identity = identity || null;
  }
  if (mock !== undefined) {
    patch.mock = mock || null;
    if (currentData?.mode !== undefined) {
      patch.mode = null;
    }
  }
  return Object.keys(patch).length ? patch : null;
}

/**
 * 画板属性面板的「场景数据」区块：独立于 board-properties.jsx 挂载，供画板切换场景身份与代理层接口模拟方案。
 */
export function BoardScenarioSection({ data, id, history }) {
  const [expanded, setExpanded] = usePanelState('scenario-section:' + data.scope, true);
  const item = data?.canvas?.scenes?.find(scene => scene.id === id);
  if (!item || item.source?.kind !== 'url') return null;

  const identities = data.runtime?.identities ?? [];
  const mocks = data.runtime?.mocks ?? [];
  const currentIdentity = typeof item.data?.identity === 'string' && item.data.identity ? item.data.identity : '';
  const currentMock = typeof item.data?.mock === 'string' && item.data.mock ? item.data.mock : '';

  // 未配置任何场景身份或模拟方案且当前画板也未绑定时，保持界面零干扰。
  if (!identities.length && !mocks.length && !currentIdentity && !currentMock) {
    return null;
  }

  const etag = data.etags?.canvas;
  const isProxied = Boolean(
    item.source.service &&
    data.runtime?.services?.some(service => service.id === item.source.service && service.proxy),
  );

  const identityOptions = [
    { value: DEFAULT_VALUE, label: '默认身份' },
    ...identities.map(entry => ({
      value: entry.id,
      label: entry.configured ? entry.name : `${entry.name}（未配凭据）`,
    })),
    ...(currentIdentity && !identities.some(entry => entry.id === currentIdentity)
      ? [{ value: currentIdentity, label: `${currentIdentity}（未登记）` }]
      : []),
  ];

  const mockOptions = [
    { value: NONE_MOCK_VALUE, label: '无（真实接口）' },
    ...mocks.map(entry => ({
      value: entry.id,
      label: entry.name,
    })),
    ...(currentMock && !mocks.some(entry => entry.id === currentMock)
      ? [{ value: currentMock, label: `${currentMock}（文件缺失）` }]
      : []),
  ];

  async function commitScenario(change) {
    if (history.pending) return;
    const dataPatch = buildScenarioDataPatch(item.data, change);
    if (!dataPatch) return;
    const result = await history.save({ scene: id }, { data: dataPatch }, { item, etag });
    if (!result.ok) history.report(result);
  }

  return (
    <VStack gap={0} className="inspector-fields ui-board-properties" data-testid="board-scenario-section">
      <InspectorSection title="场景数据" expanded={Boolean(expanded)} onToggle={() => setExpanded(!expanded)}>
        {(identities.length > 0 || currentIdentity) && (
          <Field label="身份" span={2}>
            <Selector
              label="场景身份"
              isLabelHidden
              size="sm"
              width="100%"
              value={currentIdentity || DEFAULT_VALUE}
              options={identityOptions}
              isDisabled={history.pending || !isProxied}
              onChange={next => {
                const target = !next || next === DEFAULT_VALUE ? null : next;
                if ((target ?? '') === currentIdentity) return;
                void commitScenario({ identity: target });
              }}
            />
          </Field>
        )}
        {(mocks.length > 0 || currentMock) && (
          <Field label="模拟" span={2}>
            <Selector
              label="接口模拟"
              isLabelHidden
              size="sm"
              width="100%"
              value={currentMock || NONE_MOCK_VALUE}
              options={mockOptions}
              isDisabled={history.pending || !isProxied}
              onChange={next => {
                const target = !next || next === NONE_MOCK_VALUE ? null : next;
                if ((target ?? '') === currentMock) return;
                void commitScenario({ mock: target });
              }}
            />
          </Field>
        )}
      </InspectorSection>
    </VStack>
  );
}
