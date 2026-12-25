import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/charts.js', () => ({
  renderCharts: vi.fn(),
  destroyCharts: vi.fn(),
}));

const html = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');

function ensureLocalStorage() {
  if (typeof localStorage?.setItem === 'function') return;
  const values = new Map();
  const mock = {
    getItem: (key) => values.get(String(key)) ?? null,
    setItem: (key, value) => values.set(String(key), String(value)),
    removeItem: (key) => values.delete(String(key)),
    clear: () => values.clear(),
  };
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: mock });
  Object.defineProperty(window, 'localStorage', { configurable: true, value: mock });
}

function todayStr() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function makeStats(count = 15) {
  const today = todayStr();
  const byDateProvider = { [today]: {} };
  const byDateModel = { [today]: {} };
  const byModel = {};
  let totalCost = 0;
  let totalTokens = 0;
  for (let i = 1; i <= count; i += 1) {
    const provider = i === 15 ? 'special-provider' : `prov-${String(i).padStart(2, '0')}`;
    const cost = count + 1 - i;
    const tokens = cost * 100;
    totalCost += cost;
    totalTokens += tokens;
    const b = {
      input: tokens,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: tokens,
      totalCost: cost,
      requests: 1,
    };
    byDateProvider[today][provider] = b;
    byDateModel[today][`${provider}/model-${i}`] = b;
    byModel[`${provider}/model-${i}`] = {
      provider,
      model: `model-${i}`,
      canonical: `model-${i}`,
      costSource: 'manual',
      costBreakdown: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0 },
      ...b,
    };
  }
  return {
    summary: {
      totalInput: totalTokens,
      totalOutput: 0,
      totalCacheRead: 0,
      totalCacheWrite: 0,
      totalTokens,
      totalCost,
      totalRequests: count,
      totalSessions: 0,
    },
    byDate: {
      [today]: {
        input: totalTokens,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens,
        totalCost,
        requests: count,
      },
    },
    byDateProvider,
    byDateModel,
    byModel,
    sessions: [],
    sources: [],
    generatedAt: `${today}T12:00:00.000Z`,
  };
}

async function loadDashboard(stats) {
  ensureLocalStorage();
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  document.body.innerHTML = parsed.body.innerHTML;
  document.documentElement.className = 'theme-light';
  localStorage.setItem('openclaw-locale', 'en-US');
  globalThis.fetch = vi.fn(async (url) => {
    if (typeof url === 'string' && url.startsWith('/api/stats')) {
      return new Response(JSON.stringify(stats), { status: 200 });
    }
    throw new Error(`Unexpected request ${url}`);
  });
  vi.resetModules();
  await import('../../../src/main.js');
  await new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('breakdown table pagination and search', () => {
  it('paginates 15 rows by 10, keeps full total in tfoot, supports All, and filters by search', async () => {
    await loadDashboard(makeStats(15));

    const rows = () => [...document.querySelectorAll('#breakdown-tbody tr')];
    expect(rows()).toHaveLength(10);
    // 全量 15 项之和: 1..15 = 120
    expect(document.querySelector('#breakdown-tfoot .cost-value').textContent).toBe('$120.00');
    expect(document.getElementById('breakdown-pagination-info').textContent).toBe('Showing 1-10 of 15');

    // 第 2 页应显示剩余 5 行，合计仍为 $120.00
    document.querySelector('#breakdown-page-buttons [data-page="2"]').click();
    expect(rows()).toHaveLength(5);
    expect(document.querySelector('#breakdown-tfoot .cost-value').textContent).toBe('$120.00');
    expect(document.getElementById('breakdown-pagination-info').textContent).toBe('Showing 11-15 of 15');

    // 切换每页数量为 All
    const sizeSelect = document.getElementById('breakdown-page-size');
    sizeSelect.value = 'all';
    sizeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    expect(rows()).toHaveLength(15);
    expect(document.getElementById('breakdown-page-buttons').innerHTML).toBe('');

    // 切回 10 并翻到第 2 页，再搜索 special-provider 自动回第 1 页
    sizeSelect.value = '10';
    sizeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('#breakdown-page-buttons [data-page="2"]').click();
    const searchInput = document.getElementById('breakdown-search-input');
    searchInput.value = 'special';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain('special-provider');
    expect(document.querySelector('#breakdown-tfoot .cost-value').textContent).toBe('$1.00');
    expect(document.getElementById('breakdown-pagination-info').textContent).toBe('Showing 1-1 of 1');
  });
});
