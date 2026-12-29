// @ts-check
import React, { useMemo, useState } from 'react';
import { AnimatePresence, MOTION_DURATION, MOTION_EASE, motion, useReducedMotion } from './motion';
import './data-charts.css';

const DEFAULT_TONE_ORDER = ['baseline', 'target', 'current', 'accent', 'muted'];

function resolveTone(/** @type {any} */ tone, /** @type {any} */ index) {
  if (typeof tone === 'string' && DEFAULT_TONE_ORDER.includes(tone)) return tone;
  return DEFAULT_TONE_ORDER[index % DEFAULT_TONE_ORDER.length];
}

function formatNum(/** @type {any} */ value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  if (Math.abs(value) >= 1000) return value.toLocaleString('zh-CN', { maximumFractionDigits: 1 });
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function niceScale(/** @type {any} */ values) {
  const positives = values.filter((/** @type {any} */ v) => typeof v === 'number' && Number.isFinite(v) && v > 0);
  const raw = positives.length ? Math.max(...positives) : 1;
  const exp = Math.floor(Math.log10(raw));
  const base = 10 ** exp;
  const frac = raw / base;
  const ceil = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 4 ? 4 : frac <= 5 ? 5 : frac <= 8 ? 8 : 10;
  const maxVal = ceil * base;
  const steps = ceil === 5 ? 5 : 4;
  const ticks = Array.from({ length: steps + 1 }, (_, idx) => idx / steps);
  return { maxVal, ticks };
}

function topRoundedRectPath(/** @type {any} */ x, /** @type {any} */ y, /** @type {any} */ w, /** @type {any} */ h, /** @type {any} */ radius) {
  const safeH = Math.max(h, 1);
  const r = Math.min(radius, w / 2, safeH);
  const bottom = y + safeH;
  const right = x + w;
  return [
    `M${x.toFixed(1)},${bottom.toFixed(1)}`,
    `V${(y + r).toFixed(1)}`,
    `Q${x.toFixed(1)},${y.toFixed(1)} ${(x + r).toFixed(1)},${y.toFixed(1)}`,
    `H${(right - r).toFixed(1)}`,
    `Q${right.toFixed(1)},${y.toFixed(1)} ${right.toFixed(1)},${(y + r).toFixed(1)}`,
    `V${bottom.toFixed(1)}`,
    'Z',
  ].join(' ');
}

function estimateLabelWidth(/** @type {any} */ labels, minW = 76, maxW = 112) {
  const maxChars = labels.reduce((/** @type {any} */ acc, /** @type {any} */ label) => Math.max(acc, Math.min(10, String(label ?? '').length)), 4);
  return Math.max(minW, Math.min(maxW, Math.round(maxChars * 11 + 14)));
}

function deriveDetailRows(/** @type {any} */ chart) {
  if (Array.isArray(chart?.detailRows) && chart.detailRows.length > 0) {
    return chart.detailRows;
  }
  if (Array.isArray(chart?.items) && chart.items.length > 0) {
    return chart.items.map((/** @type {any} */ item) => ({
      维度: item.label,
      数值: item.value,
      ...(item.share !== undefined ? { 占比: `${formatNum(item.share)}%` } : {}),
      ...(item.baselineValue !== undefined ? { 基线: item.baselineValue } : {}),
    }));
  }
  if (Array.isArray(chart?.categories) && Array.isArray(chart?.series) && chart.series.length > 0) {
    return chart.categories.map((/** @type {any} */ cat, /** @type {any} */ idx) => {
      const row = /** @type {Record<string, any>} */ ({ 维度: cat });
      for (const s of chart.series) row[s.name] = s.values?.[idx] ?? '—';
      return row;
    });
  }
  return [];
}

function ChartLegend(/** @type {any} */ { series }) {
  if (!Array.isArray(series) || series.length < 2) return null;
  return (
    <div className="ui-chart-legend" role="list" aria-label="图例">
      {series.map((s, idx) => {
        const tone = resolveTone(s.tone, idx);
        return (
          <span key={`${s.name}-${idx}`} className="ui-chart-legend-item" role="listitem">
            <span className={`ui-chart-legend-swatch ui-chart-tone-${tone}`} aria-hidden="true" />
            <span>{s.name}</span>
          </span>
        );
      })}
    </div>
  );
}

function ChartTooltip(/** @type {any} */ { active }) {
  if (!active) return null;
  const xPct = Math.max(4, Math.min(96, Number.isFinite(active.xPct) ? active.xPct : 50));
  const yPct = Math.max(4, Math.min(96, Number.isFinite(active.yPct) ? active.yPct : 30));
  const alignX = xPct < 30 ? 'start' : xPct > 70 ? 'end' : 'center';
  const placeY = yPct < 36 ? 'below' : 'above';

  return (
    <div
      className="ui-chart-tooltip"
      role="status"
      data-testid="chart-tooltip"
      data-align-x={alignX}
      data-place-y={placeY}
      style={/** @type {any} */ ({ '--chart-tip-x': `${xPct.toFixed(1)}%`, '--chart-tip-y': `${yPct.toFixed(1)}%` })}
    >
      <div className="ui-chart-tooltip-head">
        {active.tone && <span className={`ui-chart-legend-swatch ui-chart-tone-${active.tone}`} aria-hidden="true" />}
        <span className="ui-chart-tooltip-title">{active.title}</span>
      </div>
      <span className="ui-chart-tooltip-value">{active.value}</span>
      {active.detail && <span className="ui-chart-tooltip-detail">{active.detail}</span>}
    </div>
  );
}

function ChartDetailTable(/** @type {any} */ { rows }) {
  const columns = useMemo(() => {
    const keys = /** @type {any[]} */ ([]);
    for (const row of rows) {
      for (const key of Object.keys(row)) {
        if (!keys.includes(key)) keys.push(key);
      }
    }
    return keys;
  }, [rows]);
  if (!rows.length || !columns.length) return null;
  return (
    <div className="ui-chart-table-wrap" data-testid="chart-detail-table">
      <table className="ui-chart-table">
        <thead>
          <tr>
            {columns.map(col => <th key={col} scope="col">{col}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((/** @type {any} */ row, /** @type {any} */ idx) => (
            <tr key={idx}>
              {columns.map(col => (
                <td key={col}>{row[col] !== undefined ? String(row[col]) : '—'}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ComparisonBarSvg(/** @type {any} */ { categories, series, title, onHover }) {
  const w = 440;
  const h = 192;
  const pad = { top: 14, right: 10, bottom: 28, left: 36 };
  const plotW = w - pad.left - pad.right;
  const plotH = h - pad.top - pad.bottom;
  const allValues = series.flatMap((/** @type {any} */ s) => (Array.isArray(s.values) ? s.values : []));
  const { maxVal, ticks } = niceScale(allValues);
  const groupCount = Math.max(categories.length, 1);
  const seriesCount = Math.max(series.length, 1);
  const groupW = plotW / groupCount;
  const barGap = 4;
  const innerW = Math.max(12, groupW * 0.58);
  const barW = Math.max(8, Math.min(22, (innerW - barGap * (seriesCount - 1)) / seriesCount));

  return (
    <svg className="ui-chart-svg" viewBox={`0 0 ${w} ${h}`} role="img" aria-label={title} data-chart-kind="comparison-bar">
      {ticks.map(t => {
        const y = pad.top + plotH * (1 - t);
        return (
          <g key={t}>
            <line className={t === 0 ? 'ui-chart-axis-line' : 'ui-chart-grid-line'} x1={pad.left} y1={y} x2={w - pad.right} y2={y} />
            <text className="ui-chart-axis-label" x={pad.left - 8} y={y + 4} textAnchor="end">{formatNum(maxVal * t)}</text>
          </g>
        );
      })}
      {categories.map((/** @type {any} */ cat, /** @type {any} */ cIdx) => {
        const clusterW = seriesCount * barW + (seriesCount - 1) * barGap;
        const startX = pad.left + cIdx * groupW + (groupW - clusterW) / 2;
        return (
          <g key={`${cat}-${cIdx}`}>
            {series.map((/** @type {any} */ s, /** @type {any} */ sIdx) => {
              const rawVal = Number(s.values?.[cIdx] ?? 0);
              const val = Number.isFinite(rawVal) ? Math.max(0, rawVal) : 0;
              const barH = (val / maxVal) * plotH;
              const x = startX + sIdx * (barW + barGap);
              const y = pad.top + plotH - barH;
              const tone = resolveTone(s.tone, sIdx);
              const tip = {
                title: `${cat} · ${s.name}`,
                value: formatNum(rawVal),
                tone,
                xPct: ((x + barW / 2) / w) * 100,
                yPct: (y / h) * 100,
              };
              return (
                <path
                  key={`${s.name}-${sIdx}`}
                  className={`ui-chart-bar-mark ui-chart-tone-${tone}`}
                  d={topRoundedRectPath(x, y, barW, Math.max(barH, 2), 4)}
                  stroke="none"
                  tabIndex={0}
                  aria-label={`${cat} ${s.name}: ${formatNum(rawVal)}`}
                  onMouseEnter={() => onHover(tip)}
                  onMouseLeave={() => onHover(null)}
                  onFocus={() => onHover(tip)}
                  onBlur={() => onHover(null)}
                />
              );
            })}
            <text className="ui-chart-category-label" x={pad.left + cIdx * groupW + groupW / 2} y={h - 10} textAnchor="middle">
              {cat.length > 9 ? `${cat.slice(0, 8)}…` : cat}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function TrendLineSvg(/** @type {any} */ { categories, series, launchMarker, title, onHover }) {
  const w = 440;
  const h = 196;
  const pad = { top: 26, right: 14, bottom: 28, left: 38 };
  const plotW = w - pad.left - pad.right;
  const plotH = h - pad.top - pad.bottom;
  const allValues = series.flatMap((/** @type {any} */ s) => (Array.isArray(s.values) ? s.values : []));
  const { maxVal, ticks } = niceScale(allValues);
  const count = Math.max(categories.length, 1);
  const xFor = (/** @type {any} */ idx) => (count === 1 ? pad.left + plotW / 2 : pad.left + (idx / (count - 1)) * plotW);
  const yFor = (/** @type {any} */ val) => pad.top + plotH - (Math.max(0, Number.isFinite(val) ? val : 0) / maxVal) * plotH;
  const markerIdx = launchMarker
    ? categories.findIndex((/** @type {any} */ cat) => cat === launchMarker || cat.includes(launchMarker))
    : -1;
  const markerX = launchMarker
    ? (markerIdx >= 0 ? xFor(markerIdx) : pad.left + plotW / 2)
    : null;
  const markerLabelW = launchMarker ? Math.max(44, String(launchMarker).length * 7 + 16) : 0;
  const markerPillX = markerX !== null
    ? Math.max(pad.left, Math.min(w - pad.right - markerLabelW, markerX - markerLabelW / 2))
    : 0;
  const labelStep = count > 7 ? Math.ceil(count / 5) : 1;

  return (
    <svg className="ui-chart-svg" viewBox={`0 0 ${w} ${h}`} role="img" aria-label={title} data-chart-kind="trend-line">
      {ticks.map(t => {
        const y = pad.top + plotH * (1 - t);
        return (
          <g key={t}>
            <line className={t === 0 ? 'ui-chart-axis-line' : 'ui-chart-grid-line'} x1={pad.left} y1={y} x2={w - pad.right} y2={y} />
            <text className="ui-chart-axis-label" x={pad.left - 8} y={y + 4} textAnchor="end">{formatNum(maxVal * t)}</text>
          </g>
        );
      })}
      {markerX !== null && (
        <g data-testid="chart-launch-marker">
          <line className="ui-chart-launch-line" x1={markerX} y1={pad.top - 4} x2={markerX} y2={pad.top + plotH} />
          <rect className="ui-chart-launch-pill" x={markerPillX} y={4} width={markerLabelW} height={18} rx={9} />
          <text className="ui-chart-launch-label" x={markerPillX + markerLabelW / 2} y={16} textAnchor="middle">{launchMarker}</text>
        </g>
      )}
      {series.map((/** @type {any} */ s, /** @type {any} */ sIdx) => {
        const tone = resolveTone(s.tone, sIdx);
        const pts = categories.map((/** @type {any} */ cat, /** @type {any} */ idx) => {
          const val = Number(s.values?.[idx] ?? 0);
          return { x: xFor(idx), y: yFor(val), val, cat };
        });
        const d = pts.map((/** @type {any} */ pt, /** @type {any} */ idx) => `${idx === 0 ? 'M' : 'L'}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' ');
        return (
          <g key={`${s.name}-${sIdx}`}>
            {pts.length > 0 && <path className={`ui-chart-line-path ui-chart-tone-${tone}`} d={d} fill="none" />}
            {pts.map((/** @type {any} */ pt, /** @type {any} */ idx) => {
              const tip = {
                title: `${pt.cat} · ${s.name}`,
                value: formatNum(pt.val),
                tone,
                xPct: (pt.x / w) * 100,
                yPct: (pt.y / h) * 100,
              };
              return (
                <g key={`${s.name}-${idx}`}>
                  <circle
                    className={`ui-chart-point ui-chart-tone-${tone}`}
                    cx={pt.x}
                    cy={pt.y}
                    r={3.5}
                    tabIndex={0}
                    aria-label={`${pt.cat} ${s.name}: ${formatNum(pt.val)}`}
                    onMouseEnter={() => onHover(tip)}
                    onMouseLeave={() => onHover(null)}
                    onFocus={() => onHover(tip)}
                    onBlur={() => onHover(null)}
                  />
                  <circle
                    className="ui-chart-point-hit"
                    cx={pt.x}
                    cy={pt.y}
                    r={10}
                    onMouseEnter={() => onHover(tip)}
                    onMouseLeave={() => onHover(null)}
                  />
                </g>
              );
            })}
          </g>
        );
      })}
      {categories.map((/** @type {any} */ cat, /** @type {any} */ idx) => {
        const isLast = idx === count - 1;
        const nearLast = !isLast && (count - 1 - idx) < Math.ceil(labelStep * 0.75);
        if (nearLast || (!isLast && idx % labelStep !== 0)) return null;
        return (
          <text key={`${cat}-${idx}`} className="ui-chart-category-label" x={xFor(idx)} y={h - 10} textAnchor="middle">
            {cat.length > 8 ? `${cat.slice(0, 7)}…` : cat}
          </text>
        );
      })}
    </svg>
  );
}

function DistributionBarSvg(/** @type {any} */ { items, title, onHover }) {
  const rowH = 34;
  const w = 440;
  const h = Math.max(52, items.length * rowH + 12);
  const labelW = estimateLabelWidth(items.map((/** @type {any} */ item) => item.label), 68, 96);
  const rightW = 88;
  const barAreaW = w - labelW - rightW;
  const { maxVal } = niceScale(items.flatMap((/** @type {any} */ item) => [item.value, item.baselineValue].filter(v => Number.isFinite(v))));

  return (
    <svg className="ui-chart-svg" viewBox={`0 0 ${w} ${h}`} role="img" aria-label={title} data-chart-kind="distribution-bar">
      {items.map((/** @type {any} */ item, /** @type {any} */ idx) => {
        const y = 6 + idx * rowH;
        const barH = 12;
        const barY = y + (rowH - barH) / 2;
        const width = Math.max(3, (Math.max(0, item.value) / maxVal) * barAreaW);
        const baselineX = Number.isFinite(item.baselineValue)
          ? labelW + (Math.max(0, item.baselineValue) / maxVal) * barAreaW
          : null;
        const shareText = Number.isFinite(item.share) ? ` (${formatNum(item.share)}%)` : '';
        const tip = {
          title: item.label,
          value: `${formatNum(item.value)}${shareText}`,
          detail: item.detail,
          tone: 'current',
          xPct: ((labelW + Math.min(width, barAreaW) * 0.55) / w) * 100,
          yPct: (barY / h) * 100,
        };
        return (
          <g key={`${item.label}-${idx}`}>
            <text className="ui-chart-category-label" x={labelW - 10} y={barY + 10} textAnchor="end">
              {item.label.length > 9 ? `${item.label.slice(0, 8)}…` : item.label}
            </text>
            <rect className="ui-chart-bar-track" x={labelW} y={barY} width={barAreaW} height={barH} rx={6} />
            <rect
              className="ui-chart-bar-mark ui-chart-tone-current"
              x={labelW}
              y={barY}
              width={width}
              height={barH}
              rx={6}
              stroke="none"
              tabIndex={0}
              aria-label={`${item.label}: ${formatNum(item.value)}${shareText}`}
              onMouseEnter={() => onHover(tip)}
              onMouseLeave={() => onHover(null)}
              onFocus={() => onHover(tip)}
              onBlur={() => onHover(null)}
            />
            {baselineX !== null && (
              <g>
                <line className="ui-chart-baseline-halo" x1={baselineX} y1={barY - 3} x2={baselineX} y2={barY + barH + 3} />
                <line className="ui-chart-baseline-tick" x1={baselineX} y1={barY - 3} x2={baselineX} y2={barY + barH + 3} />
              </g>
            )}
            <text className="ui-chart-value-label" x={w - 2} y={barY + 10} textAnchor="end">
              {`${formatNum(item.value)}${shareText}`}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function FunnelSvg(/** @type {any} */ { items, title, onHover }) {
  const rowH = 36;
  const w = 440;
  const h = Math.max(60, items.length * rowH + 12);
  const labelW = estimateLabelWidth(items.map((/** @type {any} */ item) => item.label), 72, 96);
  const rightW = 98;
  const stageMaxW = w - labelW - rightW;
  const centerX = labelW + stageMaxW / 2;
  const maxVal = Math.max(...items.map((/** @type {any} */ item) => Math.max(0, item.value)), 1);
  const stepOpacities = [0.94, 0.78, 0.64, 0.52, 0.42];

  return (
    <svg className="ui-chart-svg" viewBox={`0 0 ${w} ${h}`} role="img" aria-label={title} data-chart-kind="funnel">
      {items.map((/** @type {any} */ item, /** @type {any} */ idx) => {
        const y = 6 + idx * rowH;
        const barH = 26;
        const topRatio = Math.max(0.18, Math.max(0, item.value) / maxVal);
        const nextVal = items[idx + 1]?.value;
        const bottomRatio = nextVal !== undefined
          ? Math.max(0.16, Math.max(0, nextVal) / maxVal)
          : Math.max(0.14, topRatio * 0.88);
        const topHalf = (topRatio * stageMaxW) / 2;
        const bottomHalf = (bottomRatio * stageMaxW) / 2;
        const points = [
          `${(centerX - topHalf).toFixed(1)},${y}`,
          `${(centerX + topHalf).toFixed(1)},${y}`,
          `${(centerX + bottomHalf).toFixed(1)},${y + barH}`,
          `${(centerX - bottomHalf).toFixed(1)},${y + barH}`,
        ].join(' ');
        const shareText = Number.isFinite(item.share) ? `${formatNum(item.share)}%` : `${formatNum((item.value / maxVal) * 100)}%`;
        const tip = {
          title: item.label,
          value: `${formatNum(item.value)}（${shareText}）`,
          detail: item.detail,
          tone: 'current',
          xPct: (centerX / w) * 100,
          yPct: ((y + barH / 2) / h) * 100,
        };
        const opacity = stepOpacities[Math.min(idx, stepOpacities.length - 1)];
        return (
          <g key={`${item.label}-${idx}`}>
            <text className="ui-chart-category-label" x={labelW - 10} y={y + 17} textAnchor="end">
              {item.label.length > 9 ? `${item.label.slice(0, 8)}…` : item.label}
            </text>
            <polygon
              className="ui-chart-funnel-stage ui-chart-tone-current"
              points={points}
              opacity={opacity}
              stroke="none"
              tabIndex={0}
              aria-label={`${item.label}: ${formatNum(item.value)} (${shareText})`}
              onMouseEnter={() => onHover(tip)}
              onMouseLeave={() => onHover(null)}
              onFocus={() => onHover(tip)}
              onBlur={() => onHover(null)}
            />
            <text className="ui-chart-value-label" x={w - 2} y={y + 17} textAnchor="end">
              {`${formatNum(item.value)} · ${shareText}`}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

/**
 * 受控通用原生 SVG 数据图表组件（唯一允许内联 SVG 图表图元的 UI 出口，不含任何手写图标）。
 */
export function DataChart(/** @type {any} */ { chart, showSubtitle = true }) {
  const [hoverInfo, setHoverInfo] = useState(/** @type {any} */ (null));
  const [showTable, setShowTable] = useState(false);
  const reduced = Boolean(useReducedMotion());
  const detailRows = useMemo(() => deriveDetailRows(chart), [chart]);

  if (!chart || typeof chart !== 'object') return null;

  const categories = Array.isArray(chart.categories) ? chart.categories : [];
  const series = Array.isArray(chart.series) ? chart.series : [];
  const items = Array.isArray(chart.items) ? chart.items : [];
  const hasSeriesData = categories.length > 0 && series.some((/** @type {any} */ s) => Array.isArray(s.values) && s.values.length > 0);
  const hasItemsData = items.length > 0;

  let body = null;
  if (chart.kind === 'comparison-bar' && hasSeriesData) {
    body = <ComparisonBarSvg categories={categories} series={series} title={chart.title} onHover={setHoverInfo} />;
  } else if (chart.kind === 'trend-line' && hasSeriesData) {
    body = <TrendLineSvg categories={categories} series={series} launchMarker={chart.launchMarker} title={chart.title} onHover={setHoverInfo} />;
  } else if (chart.kind === 'distribution-bar' && hasItemsData) {
    body = <DistributionBarSvg items={items} title={chart.title} onHover={setHoverInfo} />;
  } else if (chart.kind === 'funnel' && hasItemsData) {
    body = <FunnelSvg items={items} title={chart.title} onHover={setHoverInfo} />;
  } else {
    body = <div className="ui-chart-empty">暂无图表数据</div>;
  }

  const collapseTransition = reduced
    ? { duration: MOTION_DURATION.reduced }
    : { duration: showTable ? MOTION_DURATION.base : MOTION_DURATION.exit, ease: showTable ? MOTION_EASE.inOut : MOTION_EASE.in };

  return (
    <section className="ui-chart-card" data-testid={`data-chart-${chart.id}`} data-chart-kind={chart.kind}>
      <header className="ui-chart-header">
        <div className="ui-chart-title-group">
          <h4 className="ui-chart-title">{chart.title}</h4>
          {showSubtitle && chart.subtitle && <p className="ui-chart-subtitle">{chart.subtitle}</p>}
        </div>
        {detailRows.length > 0 && (
          <button
            type="button"
            className="ui-chart-table-toggle"
            aria-expanded={showTable}
            data-testid={`chart-table-toggle-${chart.id}`}
            onClick={() => setShowTable(prev => !prev)}
          >
            {showTable ? '收起明细' : '查看明细'}
          </button>
        )}
      </header>
      {(chart.kind === 'comparison-bar' || chart.kind === 'trend-line') && <ChartLegend series={series} />}
      <div className="ui-chart-canvas">
        <ChartTooltip active={hoverInfo} />
        {body}
      </div>
      <AnimatePresence initial={false}>
        {showTable && (
          <motion.div
            className="ui-chart-collapse"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={collapseTransition}
          >
            <ChartDetailTable rows={detailRows} />
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  );
}
