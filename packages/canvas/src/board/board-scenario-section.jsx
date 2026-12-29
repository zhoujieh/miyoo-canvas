// @ts-check
import React from 'react';
import { isLiveWebLikeSource } from '@miyoo/schema/surface-model';
import { Selector as _Selector, Text as _Text, VStack } from '../ui/controls';
import { Field as _Field } from '../ui';
import { Glyph as _Glyph } from '../ui/icons';
import { InspectorSection as _InspectorSection } from '../inspector/canvas-inspector-controls';
import { usePanelState } from '../ui/use-panel-state';

const Selector = /** @type {any} */ (_Selector);
const Text = /** @type {any} */ (_Text);
const Field = /** @type {any} */ (_Field);
const Glyph = /** @type {any} */ (_Glyph);
const InspectorSection = /** @type {any} */ (_InspectorSection);

const DEFAULT_VALUE = '__default__';
const NONE_MOCK_VALUE = '__none__';

/**
 * 构造画板 `data` 字段的局部更新补丁（合并写入 identity / mock，并顺手收口旧 data.mode）。
 */
export function buildScenarioDataPatch(/** @type {any} */ currentData, /** @type {any} */ { identity, mock }) {
  const patch = /** @type {Record<string, any>} */ ({});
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

function resolveScenarioContext(/** @type {any} */ data, /** @type {any} */ id) {
  const item = data?.canvas?.scenes?.find((/** @type {any} */ scene) => scene.id === id);
  if (!item || !isLiveWebLikeSource(item.source)) return null;

  const identities = data.runtime?.identities ?? [];
  const mocks = data.runtime?.mocks ?? [];
  const currentIdentity = typeof item.data?.identity === 'string' && item.data.identity ? item.data.identity : '';
  const currentMock = typeof item.data?.mock === 'string' && item.data.mock ? item.data.mock : '';
  const showIdentity = identities.length > 0 || Boolean(currentIdentity);
  const showMock = mocks.length > 0 || Boolean(currentMock);

  // 未配置任何场景身份或模拟方案且当前画板也未绑定时，保持界面零干扰。
  if (!showIdentity && !showMock) return null;

  return { item, identities, mocks, currentIdentity, currentMock, showIdentity, showMock };
}

/**
 * 画板属性面板「基本」分组内嵌的场景数据字段（身份 / 模拟），与状态 / 主题双列网格对齐。
 */
export function BoardScenarioFields(/** @type {any} */ { data, id, history }) {
  const context = resolveScenarioContext(data, id);
  if (!context) return null;

  const { item, identities, mocks, currentIdentity, currentMock, showIdentity, showMock } = context;
  const singleField = showIdentity !== showMock;
  const spanClass = singleField ? 'ui-panel-grid-span-2' : undefined;
  const etag = data.etags?.canvas;
  const isProxied = Boolean(
    item.source.service &&
    data.runtime?.services?.some((/** @type {any} */ service) => service.id === item.source.service && service.proxy),
  );

  const identityOptions = [
    { value: DEFAULT_VALUE, label: '默认身份' },
    ...identities.map((/** @type {any} */ entry) => ({
      value: entry.id,
      label: entry.configured ? entry.name : `${entry.name}（未配凭据）`,
    })),
    ...(currentIdentity && !identities.some((/** @type {any} */ entry) => entry.id === currentIdentity)
      ? [{ value: currentIdentity, label: `${currentIdentity}（未登记）` }]
      : []),
  ];

  const mockOptions = [
    { value: NONE_MOCK_VALUE, label: '无（真实接口）' },
    ...mocks.map((/** @type {any} */ entry) => ({
      value: entry.id,
      label: entry.name,
    })),
    ...(currentMock && !mocks.some((/** @type {any} */ entry) => entry.id === currentMock)
      ? [{ value: currentMock, label: `${currentMock}（文件缺失）` }]
      : []),
  ];

  async function commitScenario(/** @type {any} */ change) {
    if (history.pending) return;
    const dataPatch = buildScenarioDataPatch(item.data, change);
    if (!dataPatch) return;
    const result = await history.save({ scene: id }, { data: dataPatch }, { item, etag });
    if (!result.ok) history.report(result);
  }

  return (
    <div className="ui-board-dimensions ui-panel-grid-row" data-testid="board-scenario-fields">
      {showIdentity && (
        <VStack gap={0.5} className={spanClass}>
          <Text type="caption" color="tertiary" maxLines={1}>身份</Text>
          <Field icon={<Glyph name="User" />} className="ui-board-select">
            <Selector
              label="场景身份"
              aria-label="身份"
              isLabelHidden
              size="sm"
              variant="ghost"
              width="100%"
              value={currentIdentity || DEFAULT_VALUE}
              options={identityOptions}
              isDisabled={history.pending || !isProxied}
              onChange={(/** @type {any} */ next) => {
                const target = !next || next === DEFAULT_VALUE ? null : next;
                if ((target ?? '') === currentIdentity) return;
                void commitScenario({ identity: target });
              }}
            />
          </Field>
        </VStack>
      )}
      {showMock && (
        <VStack gap={0.5} className={spanClass}>
          <Text type="caption" color="tertiary" maxLines={1}>模拟</Text>
          <Field icon={<Glyph name="Database" />} className="ui-board-select">
            <Selector
              label="接口模拟"
              aria-label="模拟"
              isLabelHidden
              size="sm"
              variant="ghost"
              width="100%"
              value={currentMock || NONE_MOCK_VALUE}
              options={mockOptions}
              isDisabled={history.pending || !isProxied}
              onChange={(/** @type {any} */ next) => {
                const target = !next || next === NONE_MOCK_VALUE ? null : next;
                if ((target ?? '') === currentMock) return;
                void commitScenario({ mock: target });
              }}
            />
          </Field>
        </VStack>
      )}
    </div>
  );
}

/**
 * 仅在 `!canEditCanvas && canManageScenarios` 权限场景下作为独立兜底容器挂载，内部复用 BoardScenarioFields。
 */
export function BoardScenarioSection(/** @type {any} */ { data, id, history }) {
  const [expanded, setExpanded] = /** @type {[boolean, (next: any) => void]} */ (usePanelState('scenario-section:' + data.scope, true));
  if (!resolveScenarioContext(data, id)) return null;

  return (
    <VStack gap={0} className="inspector-fields ui-board-properties" data-testid="board-scenario-section">
      <InspectorSection title="场景数据" expanded={Boolean(expanded)} onToggle={() => setExpanded(!expanded)}>
        <BoardScenarioFields data={data} id={id} history={history} />
      </InspectorSection>
    </VStack>
  );
}
