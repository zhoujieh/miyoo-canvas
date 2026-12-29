// @ts-check
import React, { useEffect, useMemo, useState } from 'react';
import { SegmentedControl, SegmentedControlItem } from '../ui/controls';
import { DataChart as RawDataChart } from '../ui/data-charts';
import { KPI_STATUS_LABELS, formatKpiValue, sortKpisByPriority } from './requirement-board-model.mjs';

/** @param {number} count */
function resolveKpiBucket(count) {
  if (count <= 1) return '1';
  if (count <= 6) return String(count);
  return 'many';
}

const DataChart = /** @type {import('react').ComponentType<any>} */ (RawDataChart);

/** @param {{ kpi: any }} props */
function KpiCard({ kpi }) {
  const statusInfo = kpi.status ? KPI_STATUS_LABELS[kpi.status] : null;
  const currentText = formatKpiValue(kpi.currentValue, kpi.unit);

  return (
    <article
      className="req-board-kpi-card"
      data-status={kpi.status ?? 'none'}
      data-testid={`req-kpi-${kpi.id}`}
    >
      <span className="req-board-kpi-label">{kpi.label}</span>
      <div className="req-board-kpi-values">
        <span className="req-board-kpi-current">{currentText}</span>
        {kpi.deltaLabel && (
          <span className="req-board-kpi-delta" data-tone={statusInfo?.tone ?? 'neutral'}>
            {kpi.deltaLabel}
          </span>
        )}
      </div>
    </article>
  );
}

/**
 * 需求看板「数据看板」视图：极简 KPI 卡片（仅保留指标名称 + 核心大数字 + 可选趋势值，按 priority 排序）与 4 类通用原生 SVG 图表。
 * @param {{ metrics: any }} props
 */
export function RequirementBoardMetrics({ metrics }) {
  /** @type {any[]} */
  const snapshots = useMemo(
    () => (Array.isArray(metrics?.snapshots) ? metrics.snapshots : []),
    [metrics?.snapshots],
  );
  const [selectedId, setSelectedId] = useState(/** @type {() => string | null} */ (() => snapshots[snapshots.length - 1]?.id ?? null));

  useEffect(() => {
    if (!snapshots.length) {
      setSelectedId(null);
      return;
    }
    if (!snapshots.some(item => item.id === selectedId)) {
      setSelectedId(snapshots[snapshots.length - 1].id);
    }
  }, [snapshots, selectedId]);

  if (!snapshots.length) {
    return (
      <div className="req-board-body" data-testid="req-board-metrics-empty">
        <div className="req-board-content-inner">
          <p className="req-board-prose">暂无数据快照</p>
        </div>
      </div>
    );
  }

  const active = snapshots.find(item => item.id === selectedId) ?? snapshots[snapshots.length - 1];
  const kpis = sortKpisByPriority(active?.kpis);
  const charts = Array.isArray(active?.charts) ? active.charts : [];
  const kpiBucket = resolveKpiBucket(kpis.length);

  return (
    <div className="req-board-body" data-testid="req-board-metrics">
      <div className="req-board-content-inner">
        <div className="req-board-snapshot-bar">
          {snapshots.length > 1 ? (
            <SegmentedControl
              size="sm"
              label="选择数据快照期次"
              value={active.id}
              onChange={(/** @type {string} */ value) => setSelectedId(value)}
              data-testid="req-snapshot-switcher"
            >
              {snapshots.map(snap => (
                <SegmentedControlItem key={snap.id} value={snap.id} label={snap.label} />
              ))}
            </SegmentedControl>
          ) : (
            <span className="req-board-item-title">{active.label}</span>
          )}
        </div>

        {active.summaryNote && (
          <section className="req-board-callout-note">
            <p className="req-board-callout-text">{active.summaryNote}</p>
          </section>
        )}

        {kpis.length > 0 && (
          <section className="req-board-section" aria-label="核心指标">
            <div
              className="req-board-kpi-grid"
              data-kpi-count={kpis.length}
              data-kpi-bucket={kpiBucket}
            >
              {kpis.map((/** @type {any} */ kpi) => <KpiCard key={kpi.id} kpi={kpi} />)}
            </div>
          </section>
        )}

        {charts.length > 0 && (
          <section className="req-board-section" aria-label="图表">
            <div
              className="req-board-charts-list"
              data-chart-count={charts.length === 1 ? '1' : 'multi'}
            >
              {charts.map((/** @type {any} */ chart) => <DataChart key={chart.id} chart={chart} showSubtitle={false} />)}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
