import { beforeEach, describe, expect, it } from 'vitest';
import * as chartHelpers from '../../../src/charts.js';
import { setLocale } from '../../../src/i18n.js';

const {
  buildModelDatasets,
  formatModelTotalInput,
  formatProviderTooltipLabel,
} = chartHelpers;

beforeEach(() => setLocale('en-US'));

describe('chart presentation helpers', () => {
  it('builds three cache-aware input segments and a separate output stack', () => {
    const datasets = buildModelDatasets([{
      input: 100, cacheWrite: 20, cacheRead: 80, output: 30,
    }]);

    expect(datasets.map((dataset) => [dataset.label, dataset.stack, dataset.data])).toEqual([
      ['Cache Read', 'input', [80]],
      ['Cache Write', 'input', [20]],
      ['Input', 'input', [100]],
      ['Output', 'output', [30]],
    ]);
    expect(datasets[0].backgroundColor).not.toBe(datasets[1].backgroundColor);
    expect(datasets[1].backgroundColor).not.toBe(datasets[2].backgroundColor);
  });

  it('rounds both outer corners on the only visible input segment', () => {
    const datasets = buildModelDatasets([{ input: 100, output: 30 }]);
    const borderRadius = datasets[2].borderRadius({ dataIndex: 0 });

    expect(borderRadius).toEqual({
      bottomLeft: 6, bottomRight: 6, topLeft: 6, topRight: 6,
    });
  });

  it('rounds both outer corners when Cache Write is the only visible input segment', () => {
    const datasets = buildModelDatasets([{ input: 0, cacheWrite: 20, cacheRead: 0, output: 30 }]);
    const borderRadius = datasets[1].borderRadius({ dataIndex: 0 });

    expect(borderRadius).toEqual({
      bottomLeft: 6, bottomRight: 6, topLeft: 6, topRight: 6,
    });
  });

  it('rounds only the actual outer edges of a multi-segment input stack', () => {
    const datasets = buildModelDatasets([{
      input: 100, cacheWrite: 20, cacheRead: 80, output: 30,
    }]);

    expect(datasets.slice(0, 3).map((dataset) => (
      dataset.borderRadius({ dataIndex: 0 })
    ))).toEqual([
      { bottomLeft: 6, bottomRight: 6, topLeft: 0, topRight: 0 },
      { bottomLeft: 0, bottomRight: 0, topLeft: 0, topRight: 0 },
      { bottomLeft: 0, bottomRight: 0, topLeft: 6, topRight: 6 },
    ]);
  });

  it('wires index interaction and model tooltip callbacks into Chart.js options', () => {
    const options = chartHelpers.buildModelChartOptions?.({
      useLogScale: false,
      tooltipConfig: { backgroundColor: '#111' },
      gridColor: '#222',
    });

    expect(options).toMatchObject({
      interaction: { mode: 'index', intersect: false },
      plugins: {
        tooltip: {
          backgroundColor: '#111',
          callbacks: {
            footer: formatModelTotalInput,
          },
        },
      },
      scales: {
        y: { type: 'linear', beginAtZero: true },
      },
    });
    expect(options.plugins.tooltip.callbacks.label({
      dataset: { label: 'Input' }, parsed: { y: 1234 },
    })).toBe('Input: 1,234');
  });

  it('shows provider cost and one-decimal share', () => {
    expect(formatProviderTooltipLabel('openai', 2.5, 10))
      .toBe(' openai: $2.50 (25.0%)');
    expect(formatProviderTooltipLabel('openai', 0, 0))
      .toBe(' openai: $0 (0.0%)');
  });

  it('keeps provider shares accurate when their finite costs overflow a direct total', () => {
    expect(formatProviderTooltipLabel(
      'provider-a',
      Number.MAX_VALUE,
      [Number.MAX_VALUE, Number.MAX_VALUE],
    )).toMatch(/\(50\.0%\)$/);
  });

  it('sums only input-stack segments in the model tooltip footer', () => {
    expect(formatModelTotalInput([
      { dataset: { stack: 'input' }, parsed: { y: 80 } },
      { dataset: { stack: 'input' }, parsed: { y: 20 } },
      { dataset: { stack: 'input' }, parsed: { y: 100 } },
      { dataset: { stack: 'output' }, parsed: { y: 30 } },
    ])).toBe('Total Input: 200');
  });

  it('saturates an overflowing model tooltip total at a finite value', () => {
    expect(formatModelTotalInput([
      { dataset: { stack: 'input' }, parsed: { y: Number.MAX_VALUE } },
      { dataset: { stack: 'input' }, parsed: { y: Number.MAX_VALUE } },
      { dataset: { stack: 'output' }, parsed: { y: Number.MAX_VALUE } },
    ])).toBe(`Total Input: ${Number.MAX_VALUE.toLocaleString()}`);
  });
});

describe('buildProviderChartLevel', () => {
  const { buildProviderChartLevel } = chartHelpers;

  it('filters zero-cost providers and sorts descending', () => {
    const result = buildProviderChartLevel({
      zero: { totalCost: 0 },
      b: { totalCost: 2 },
      a: { totalCost: 8 },
    });
    expect(result.empty).toBe(false);
    expect(result.maxLevel).toBe(0);
    expect(result.items.map((x) => [x.key, x.cost, x.levelShare])).toEqual([
      ['a', 8, 80],
      ['b', 2, 20],
    ]);
  });

  it('shows up to topCount + 1 items directly without wrapping a single tail item into Other', () => {
    const byProvider = Object.fromEntries(
      Array.from({ length: 8 }, (_, i) => [`p${i + 1}`, { totalCost: 100 - i }])
    );
    const result = buildProviderChartLevel(byProvider, { level: 0, topCount: 7 });
    expect(result.maxLevel).toBe(0);
    expect(result.items).toHaveLength(8);
    expect(result.items.some((x) => x.isOther)).toBe(false);
  });

  it('splits 18 providers into 3 drill-down levels with accurate level/global shares and breadcrumbs', () => {
    // p1..p18 costs: 18..1 (sum = 171)
    const byProvider = Object.fromEntries(
      Array.from({ length: 18 }, (_, i) => [`p${i + 1}`, { totalCost: 18 - i }])
    );
    const l0 = buildProviderChartLevel(byProvider, { level: 0, topCount: 7 });
    expect(l0.maxLevel).toBe(2);
    expect(l0.items).toHaveLength(8);
    expect(l0.items[7]).toMatchObject({ isOther: true, count: 11 });
    expect(l0.breadcrumbs).toHaveLength(1);

    const l1 = buildProviderChartLevel(byProvider, { level: 1, topCount: 7 });
    expect(l1.level).toBe(1);
    expect(l1.items).toHaveLength(8);
    expect(l1.items[0].key).toBe('p8');
    expect(l1.items[7]).toMatchObject({ isOther: true, count: 4 });
    expect(l1.items[0].globalShare).toBeCloseTo((11 / 171) * 100, 5);
    expect(l1.items[0].levelShare).toBeCloseTo((11 / 66) * 100, 5);
    expect(l1.breadcrumbs.map((b) => b.count)).toEqual([18, 11]);

    const l2 = buildProviderChartLevel(byProvider, { level: 99, topCount: 7 }); // clamped
    expect(l2.level).toBe(2);
    expect(l2.items.map((x) => x.key)).toEqual(['p15', 'p16', 'p17', 'p18']);
    expect(l2.items.some((x) => x.isOther)).toBe(false);
    expect(l2.breadcrumbs.map((b) => b.count)).toEqual([18, 11, 4]);
  });

  it('returns empty state when all providers have zero cost', () => {
    const result = buildProviderChartLevel({ a: { totalCost: 0 }, b: { totalCost: 0 } });
    expect(result.empty).toBe(true);
    expect(result.items).toEqual([]);
  });
});
