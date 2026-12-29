// @ts-check
import React, { useEffect, useMemo, useState } from 'react';
import { SegmentedControl, SegmentedControlItem, StatusDot as RawStatusDot } from '../ui/controls';
import { DataChart as RawDataChart } from '../ui/data-charts';
import { AnimatePresence, MOTION_DURATION, MOTION_EASE, motion, useReducedMotion } from '../ui/motion';
import { KPI_STATUS_LABELS, formatKpiValue, formatShortTime, toDotVariant } from './requirement-board-model.mjs';

const StatusDot = /** @type {import('react').ComponentType<any>} */ (RawStatusDot);
const DataChart = /** @type {import('react').ComponentType<any>} */ (RawDataChart);

/** @param {{ kpi: any }} props */
function KpiCard({ kpi }) {
  const [expanded, setExpanded] = useState(false);
  const reduced = Boolean(useReducedMotion());
  const statusInfo = kpi.status ? KPI_STATUS_LABELS[kpi.status] : null;
  const currentText = formatKpiValue(kpi.currentValue, kpi.unit);
  const baselineText = formatKpiValue(kpi.baselineValue, kpi.unit);
  const targetText = formatKpiValue(kpi.targetValue, kpi.unit);
  const transition = /** @type {any} */ (reduced
    ? { duration: MOTION_DURATION.reduced }
    : { duration: expanded ? MOTION_DURATION.base : MOTION_DURATION.exit, ease: expanded ? MOTION_EASE.inOut : MOTION_EASE.in });

  return (
    <article
      className="req-board-kpi-card"
      data-status={kpi.status ?? 'none'}
      data-testid={`req-kpi-${kpi.id}`}
    >
      <div className="req-board-item-head">
        <span className="req-board-kpi-label">{kpi.label}</span>
        {statusInfo && (
          <span className="req-board-status-inline">
            <StatusDot variant={toDotVariant(statusInfo.tone)} label={statusInfo.label} />
            <span>{statusInfo.label}</span>
          </span>
        )}
      </div>
      <div className="req-board-kpi-values">
        <span className="req-board-kpi-current">{currentText}</span>
        {kpi.deltaLabel && (
          <span className="req-board-kpi-delta" data-tone={statusInfo?.tone ?? 'neutral'}>
            {kpi.deltaLabel}
          </span>
        )}
      </div>
      <div className="req-board-kpi-triplet">
        <span>{`基线 ${baselineText}`}</span>
        <span>{`目标 ${targetText}`}</span>
        {kpi.detail && (
          <button
            type="button"
            className="req-board-text-toggle req-board-kpi-toggle"
            aria-expanded={expanded}
            data-testid={`req-kpi-expand-${kpi.id}`}
            onClick={() => setExpanded(prev => !prev)}
          >
            {expanded ? '收起' : '口径'}
          </button>
        )}
      </div>
      {kpi.detail && (
        <AnimatePresence initial={false}>
          {expanded && (
            <motion.div
              className="req-board-collapse"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={transition}
            >
              <div className="req-board-item-detail" data-testid={`req-kpi-detail-${kpi.id}`}>
                {kpi.detail}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      )}
    </article>
  );
}

/**
 * 需求看板「数据看板」视图：支持多期快照切换、三段式 KPI 对比卡与 4 类通用原生 SVG 图表。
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
  const kpis = Array.isArray(active?.kpis) ? active.kpis : [];
  const charts = Array.isArray(active?.charts) ? active.charts : [];
  const metaParts = [
    active.windowLabel,
    active.capturedAt ? formatShortTime(active.capturedAt) : '',
    active.sourceSummary,
  ].filter(Boolean);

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
          {metaParts.length > 0 && (
            <div className="req-board-snapshot-meta">
              {metaParts.map((part, idx) => (
                <span key={`${idx}-${part.slice(0, 12)}`}>{part}</span>
              ))}
            </div>
          )}
        </div>

        {active.summaryNote && (
          <section className="req-board-callout-note">
            <p className="req-board-callout-text">{active.summaryNote}</p>
          </section>
        )}

        {kpis.length > 0 && (
          <section className="req-board-section">
            <h3 className="req-board-section-title">核心指标</h3>
            <div className="req-board-kpi-grid">
              {kpis.map((/** @type {any} */ kpi) => <KpiCard key={kpi.id} kpi={kpi} />)}
            </div>
          </section>
        )}

        {charts.length > 0 && (
          <section className="req-board-section">
            <h3 className="req-board-section-title">图表</h3>
            <div className="req-board-charts-list">
              {charts.map((/** @type {any} */ chart) => <DataChart key={chart.id} chart={chart} />)}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
