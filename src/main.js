import { renderCharts, destroyCharts } from './charts.js';
import { escapeHtml, escapeAttr } from './util.js';
import { initLocaleControls, getLocale, t } from './i18n.js';
import {
  filterData,
  collapseCrossTable,
  providerOfKey,
  modelOfKey,
  selectSourceData,
  selectSliceData,
  sourceOptions,
  agentOptions,
} from './data-filter.js';

// ---- Utility functions ----

function formatNumber(num) {
  if (num >= 1_000_000_000) return (num / 1_000_000_000).toFixed(2) + 'B';
  if (num >= 1_000_000) return (num / 1_000_000).toFixed(2) + 'M';
  if (num >= 1_000) return (num / 1_000).toFixed(1) + 'K';
  return num.toLocaleString();
}

function formatCost(cost) {
  if (!cost) return '$0';
  if (cost >= 1) return '$' + cost.toFixed(2);
  if (cost >= 0.01) return '$' + cost.toFixed(3);
  return '$' + cost.toFixed(6);
}

function formatPercent(value, total) {
  if (!total) return '0%';
  return ((value / total) * 100).toFixed(1) + '%';
}

function formatDate(timestamp) {
  if (!timestamp) return '—';
  const d = new Date(timestamp);
  const now = new Date();
  const diffMs = now - d;
  const diffH = diffMs / (1000 * 60 * 60);

  if (diffH < 1) return Math.floor(diffMs / 60000) + ' 分钟前';
  if (diffH < 24) return Math.floor(diffH) + ' 小时前';
  if (diffH < 48) return '昨天';
  return d.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' });
}

function statusBadge(status) {
  const map = {
    active: { icon: '🟢', label: t('dashboard.statusActive'), cls: 'status-active' },
    done: { icon: '✅', label: t('dashboard.statusDone'), cls: 'status-done' },
    reset: { icon: '🔄', label: t('dashboard.statusReset'), cls: 'status-reset' },
    deleted: { icon: '🗑️', label: t('dashboard.statusDeleted'), cls: 'status-deleted' },
  };
  const s = map[status] || map.active;
  return `<span class="status-badge ${s.cls}">${s.icon} ${s.label}</span>`;
}

// ---- 成本来源（costSource）展示 ----

/**
 * 计费来源元信息：徽标沿用 pricing 页的 badge 变体（badge-muted/ok/warn），
 * 占比条颜色沿用现有主题 accent 变量；openclaw（账面价）无专属变体，复用 badge-muted。
 */
const COST_SOURCE_META = {
  manual: { cls: 'badge-muted', color: 'var(--accent-violet)', labelKey: 'pricing.sourceManual' },
  'models.dev': { cls: 'badge-ok', color: 'var(--accent-emerald)', labelKey: 'pricing.sourceModelsDev' },
  pattern: { cls: 'badge-warn', color: 'var(--accent-amber)', labelKey: 'pricing.sourcePattern' },
  openclaw: { cls: 'badge-muted', color: 'var(--accent-orange)', labelKey: 'pricing.sourceOpenclaw' },
};

function costSourceBadgeHtml(costSource) {
  const meta = COST_SOURCE_META[costSource];
  if (!meta) return '';
  return `<span class="badge ${meta.cls}">${escapeHtml(t(meta.labelKey))}</span>`;
}

// ---- Time range helpers ----

function getLocalDateStr(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getDateRange(rangeKey) {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  switch (rangeKey) {
    case 'today':
      return { from: getLocalDateStr(today), to: getLocalDateStr(today) };
    case 'yesterday': {
      const yd = new Date(today);
      yd.setDate(yd.getDate() - 1);
      return { from: getLocalDateStr(yd), to: getLocalDateStr(yd) };
    }
    case '7d': {
      const d7 = new Date(today);
      d7.setDate(d7.getDate() - 6);
      return { from: getLocalDateStr(d7), to: getLocalDateStr(today) };
    }
    case '30d': {
      const d30 = new Date(today);
      d30.setDate(d30.getDate() - 29);
      return { from: getLocalDateStr(d30), to: getLocalDateStr(today) };
    }
    case 'this-month': {
      const first = new Date(now.getFullYear(), now.getMonth(), 1);
      return { from: getLocalDateStr(first), to: getLocalDateStr(today) };
    }
    case 'last-month': {
      const firstLast = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const lastLast = new Date(now.getFullYear(), now.getMonth(), 0);
      return { from: getLocalDateStr(firstLast), to: getLocalDateStr(lastLast) };
    }
    case 'all':
    default:
      return { from: null, to: null };
  }
}

// ---- Render Summary Cards ----

function renderSummaryCards(summary) {
  const container = document.getElementById('summary-cards');
  const avgPerRequest = summary.totalRequests > 0
    ? Math.round(summary.totalTokens / summary.totalRequests)
    : 0;

  const cards = [
    {
      icon: '⚡', label: t('dashboard.summaryTotalTokens'),
      value: formatNumber(summary.totalTokens),
      sub: t('dashboard.summaryRequests', { count: summary.totalRequests.toLocaleString() }),
      valueClass: 'gradient-indigo',
    },
    {
      icon: '📥', label: t('dashboard.summaryInputTokens'),
      value: formatNumber(summary.totalInput),
      sub: t('dashboard.summaryInputRatio', { ratio: summary.totalTokens > 0 ? ((summary.totalInput / summary.totalTokens) * 100).toFixed(1) : 0 }),
      valueClass: 'gradient-cyan',
    },
    {
      icon: '📤', label: t('dashboard.summaryOutputTokens'),
      value: formatNumber(summary.totalOutput),
      sub: t('dashboard.summaryOutputRatio', { ratio: summary.totalTokens > 0 ? ((summary.totalOutput / summary.totalTokens) * 100).toFixed(1) : 0 }),
      valueClass: 'gradient-emerald',
    },
    {
      icon: '💾', label: t('dashboard.summaryCacheRead'),
      value: formatNumber(summary.totalCacheRead),
      sub: t('dashboard.summaryCacheWrite', { count: formatNumber(summary.totalCacheWrite) }),
      valueClass: 'gradient-rose',
    },
    {
      icon: '📊', label: t('dashboard.summarySessions'),
      value: summary.totalSessions.toLocaleString(),
      sub: t('dashboard.summaryAvgTokens', { count: formatNumber(avgPerRequest) }),
      valueClass: 'gradient-violet',
    },
    {
      icon: '💰', label: t('dashboard.summaryTotalCost'),
      value: formatCost(summary.totalCost),
      sub: t('dashboard.summaryAvgCost', { cost: formatCost(summary.totalRequests > 0 ? summary.totalCost / summary.totalRequests : 0) }),
      valueClass: 'gradient-amber',
    },
  ];

  container.innerHTML = cards.map((c) => `
    <div class="stat-card glass-card">
      <div class="stat-icon">${c.icon}</div>
      <div class="stat-label">${escapeHtml(c.label)}</div>
      <div class="stat-value ${c.valueClass}">${escapeHtml(c.value)}</div>
      <div class="stat-sub">${escapeHtml(c.sub)}</div>
    </div>
  `).join('');
}

// ---- Provider / Model 维度筛选 ----

let filterProvider = '';
/** 完整的 `provider/model` 键 */
let filterModel = '';
let filterSource = 'all';
let filterAgent = 'all';
let timelineMetric = 'tokens';

function hasMultipleAgents() {
  return Array.isArray(fullData?.agents) && fullData.agents.length >= 2;
}

function getAgentLabel(agentId) {
  if (!agentId) return '—';
  const entry = (fullData?.agents || []).find((a) => a.id === agentId);
  return entry?.label || agentId;
}

function agentStatusLabel(status) {
  if (status === 'disabled') return t('dashboard.agentDisabled');
  if (status === 'error') return t('dashboard.agentError');
  return sourceStatusLabel(status);
}

/** 当前时间区间内出现过的 `provider/model` 键 */
function getRangeModelKeys(from, to) {
  if (!fullData) return [];
  const sliceData = selectSliceData(fullData, { source: filterSource, agent: filterAgent });
  return Object.keys(collapseCrossTable(sliceData?.byDateModel || {}, from, to)).sort();
}

function sourceStatusLabel(status) {
  if (status === 'missing') return t('dashboard.sourceMissing');
  if (status === 'stale') return t('dashboard.sourceStale');
  return t('dashboard.sourceFresh');
}

function populateSourceOptions() {
  const select = document.getElementById('source-filter');
  if (!select || !fullData) return;
  const options = sourceOptions(fullData);
  select.innerHTML = options.map((option) => {
    const label = option.id === 'all'
      ? t('dashboard.allSources')
      : `${option.label}${option.status === 'fresh' ? '' : ` · ${sourceStatusLabel(option.status)}`}`;
    return `<option value="${escapeAttr(option.id)}">${escapeHtml(label)}</option>`;
  }).join('');
  select.value = options.some((option) => option.id === filterSource) ? filterSource : 'all';
  if (select.value !== filterSource) filterSource = 'all';
}

function renderSourceStatus() {
  const el = document.getElementById('source-status');
  if (!el || !fullData) return;
  const sources = fullData.sources || [];
  const selected = filterSource === 'all'
    ? sources.filter((source) => source.status === 'missing' || source.status === 'stale')
    : sources.filter((source) => source.id === filterSource && (source.status === 'missing' || source.status === 'stale'));
  if (!selected.length) {
    el.innerHTML = '';
    return;
  }
  el.innerHTML = selected.map((source) => {
    const details = source.status === 'missing'
      ? t('dashboard.sourceMissingDetail')
      : t('dashboard.sourceStaleDetail', {
        lastReceivedAt: source.lastReceivedAt || '—',
        staleSince: source.staleSince || '—',
      });
    return `<span class="source-status-item source-status-${escapeAttr(source.status)}" role="status">
      <strong>${escapeHtml(source.label || source.id)}</strong>
      <span>${escapeHtml(sourceStatusLabel(source.status))}: ${escapeHtml(details)}</span>
    </span>`;
  }).join('');
}

function populateAgentOptions() {
  const wrap = document.getElementById('agent-filter-wrap');
  const select = document.getElementById('agent-filter');
  if (!wrap || !select || !fullData) return;
  const visible = hasMultipleAgents();
  wrap.hidden = !visible;
  if (!visible) {
    filterAgent = 'all';
    select.value = 'all';
    return;
  }
  const options = agentOptions(fullData);
  select.innerHTML = options.map((option) => {
    const label = option.id === 'all'
      ? t('dashboard.allAgents')
      : `${option.label}${option.status === 'fresh' ? '' : ` · ${agentStatusLabel(option.status)}`}`;
    return `<option value="${escapeAttr(option.id)}">${escapeHtml(label)}</option>`;
  }).join('');
  select.value = options.some((option) => option.id === filterAgent) ? filterAgent : 'all';
  if (select.value !== filterAgent) filterAgent = 'all';
}

function renderSourceOverview(filter) {
  const container = document.getElementById('source-overview');
  const rowsContainer = document.getElementById('source-overview-rows');
  if (!container || !rowsContainer || !fullData) return;

  const sources = Array.isArray(fullData.sources)
    ? fullData.sources.filter((source) => source.kind !== 'archive')
    : [];
  const visible = filterSource === 'all' && sources.length >= 2;
  container.hidden = !visible;
  if (!visible) {
    rowsContainer.innerHTML = '';
    return;
  }

  const rows = sources.map((source) => {
    const filtered = filterData(fullData, {
      from: filter.from,
      to: filter.to,
      provider: filter.provider,
      model: filter.model,
      source: source.id,
      agent: filter.agent,
    });
    const summary = filtered.summary || {};
    return {
      source,
      summary: {
        totalTokens: Number(summary.totalTokens) || 0,
        totalCost: Number(summary.totalCost) || 0,
        totalRequests: Number(summary.totalRequests) || 0,
        totalSessions: Number(summary.totalSessions) || 0,
      },
    };
  });
  const totalTokens = rows.reduce((sum, row) => sum + row.summary.totalTokens, 0);

  rowsContainer.innerHTML = rows.map(({ source, summary }) => {
    const status = ['stale', 'missing'].includes(source.status) ? source.status : 'fresh';
    const label = source.label || source.id;
    const share = formatPercent(summary.totalTokens, totalTokens);
    const shareWidth = totalTokens > 0 ? (summary.totalTokens / totalTokens) * 100 : 0;
    return `
      <button type="button" class="source-overview-row source-overview-status-${status}" data-source-overview-id="${escapeAttr(source.id)}" aria-label="${escapeAttr(t('dashboard.sourceOverviewSelect', { label }))}">
        <span class="source-overview-name">
          <strong>${escapeHtml(label)}</strong>
          <span class="source-overview-status" role="status">${escapeHtml(sourceStatusLabel(status))}</span>
        </span>
        <span class="source-overview-metric">
          <span class="source-overview-value source-overview-tokens">${escapeHtml(formatNumber(summary.totalTokens))}</span>
          <span class="source-overview-label">${escapeHtml(t('dashboard.sourceOverviewTokens'))}</span>
        </span>
        <span class="source-overview-metric source-overview-share-metric">
          <span class="source-overview-value source-overview-share">${escapeHtml(share)}</span>
          <span class="source-overview-label">${escapeHtml(t('dashboard.sourceOverviewShare'))}</span>
          <span class="source-overview-share-bar" aria-hidden="true"><span style="width:${shareWidth}%"></span></span>
        </span>
        <span class="source-overview-metric">
          <span class="source-overview-value source-overview-cost">${escapeHtml(formatCost(summary.totalCost))}</span>
          <span class="source-overview-label">${escapeHtml(t('dashboard.sourceOverviewCost'))}</span>
        </span>
        <span class="source-overview-metric">
          <span class="source-overview-value source-overview-requests">${escapeHtml(summary.totalRequests.toLocaleString())}</span>
          <span class="source-overview-label">${escapeHtml(t('dashboard.sourceOverviewRequests'))}</span>
        </span>
        <span class="source-overview-metric">
          <span class="source-overview-value source-overview-sessions">${escapeHtml(summary.totalSessions.toLocaleString())}</span>
          <span class="source-overview-label">${escapeHtml(t('dashboard.sourceOverviewSessions'))}</span>
        </span>
      </button>
    `;
  }).join('');
}

function renderAgentOverview(filter) {
  const container = document.getElementById('agent-overview');
  const rowsContainer = document.getElementById('agent-overview-rows');
  if (!container || !rowsContainer || !fullData) return;

  const agents = Array.isArray(fullData.agents) ? fullData.agents : [];
  const visible = filterAgent === 'all' && agents.length >= 2;
  container.hidden = !visible;
  if (!visible) {
    rowsContainer.innerHTML = '';
    return;
  }

  const rows = agents.map((agent) => {
    const filtered = filterData(fullData, {
      from: filter.from,
      to: filter.to,
      provider: filter.provider,
      model: filter.model,
      source: filter.source,
      agent: agent.id,
    });
    const summary = filtered.summary || {};
    return {
      agent,
      summary: {
        totalTokens: Number(summary.totalTokens) || 0,
        totalCost: Number(summary.totalCost) || 0,
        totalRequests: Number(summary.totalRequests) || 0,
        totalSessions: Number(summary.totalSessions) || 0,
      },
    };
  });
  const totalTokens = rows.reduce((sum, row) => sum + row.summary.totalTokens, 0);

  rowsContainer.innerHTML = rows.map(({ agent, summary }) => {
    const status = ['stale', 'missing', 'error', 'disabled'].includes(agent.status) ? agent.status : 'fresh';
    const cssStatus = status === 'fresh' ? 'fresh' : (status === 'missing' || status === 'disabled' ? 'missing' : 'stale');
    const label = agent.label || agent.id;
    const share = formatPercent(summary.totalTokens, totalTokens);
    const shareWidth = totalTokens > 0 ? (summary.totalTokens / totalTokens) * 100 : 0;
    return `
      <button type="button" class="source-overview-row source-overview-status-${cssStatus}" data-agent-overview-id="${escapeAttr(agent.id)}" aria-label="${escapeAttr(t('dashboard.agentOverviewSelect', { label }))}">
        <span class="source-overview-name">
          <strong>${escapeHtml(label)}</strong>
          <span class="source-overview-status" role="status">${escapeHtml(agentStatusLabel(status))}</span>
        </span>
        <span class="source-overview-metric">
          <span class="source-overview-value source-overview-tokens">${escapeHtml(formatNumber(summary.totalTokens))}</span>
          <span class="source-overview-label">${escapeHtml(t('dashboard.sourceOverviewTokens'))}</span>
        </span>
        <span class="source-overview-metric source-overview-share-metric">
          <span class="source-overview-value source-overview-share">${escapeHtml(share)}</span>
          <span class="source-overview-label">${escapeHtml(t('dashboard.sourceOverviewShare'))}</span>
          <span class="source-overview-share-bar" aria-hidden="true"><span style="width:${shareWidth}%"></span></span>
        </span>
        <span class="source-overview-metric">
          <span class="source-overview-value source-overview-cost">${escapeHtml(formatCost(summary.totalCost))}</span>
          <span class="source-overview-label">${escapeHtml(t('dashboard.sourceOverviewCost'))}</span>
        </span>
        <span class="source-overview-metric">
          <span class="source-overview-value source-overview-requests">${escapeHtml(summary.totalRequests.toLocaleString())}</span>
          <span class="source-overview-label">${escapeHtml(t('dashboard.sourceOverviewRequests'))}</span>
        </span>
        <span class="source-overview-metric">
          <span class="source-overview-value source-overview-sessions">${escapeHtml(summary.totalSessions.toLocaleString())}</span>
          <span class="source-overview-label">${escapeHtml(t('dashboard.sourceOverviewSessions'))}</span>
        </span>
      </button>
    `;
  }).join('');
}

/**
 * 用当前时间区间内的数据填充 Provider / Model 下拉。
 * 已选中但在新区间内无数据的选项仍保留，避免选择被静默清空。
 */
function populateDimensionOptions(from, to) {
  const keys = getRangeModelKeys(from, to);

  const providers = [...new Set(keys.map(providerOfKey))].sort();
  if (filterProvider && !providers.includes(filterProvider)) providers.push(filterProvider);

  const providerSelect = document.getElementById('provider-filter');
  providerSelect.innerHTML = [
    `<option value="">${escapeHtml(t('dashboard.allProviders'))}</option>`,
    ...providers.map((p) => `<option value="${escapeAttr(p)}">${escapeHtml(p)}</option>`),
  ].join('');
  providerSelect.value = filterProvider;

  const modelKeys = filterProvider
    ? keys.filter((k) => providerOfKey(k) === filterProvider)
    : keys;
  if (filterModel && !modelKeys.includes(filterModel)) modelKeys.push(filterModel);

  const modelSelect = document.getElementById('model-filter');
  modelSelect.innerHTML = [
    `<option value="">${escapeHtml(t('dashboard.allModels'))}</option>`,
    ...modelKeys.map((k) => {
      // 已按 provider 收窄时只显示模型名，否则显示完整键
      const label = filterProvider ? modelOfKey(k) : k;
      return `<option value="${escapeAttr(k)}">${escapeHtml(label)}</option>`;
    }),
  ].join('');
  modelSelect.value = filterModel;

  document.getElementById('clear-dimension-filter').hidden = filterSource === 'all' && filterAgent === 'all' && !filterProvider && !filterModel;
}

/** 顶部筛选回显：当前 provider/model 在所选区间内的费用与 token 合计 */
function renderDimensionSummary(filteredData) {
  const el = document.getElementById('dimension-summary');
  if (!filterProvider && !filterModel) {
    el.innerHTML = '';
    return;
  }

  const label = filterModel || filterProvider;
  const { summary } = filteredData;
  el.innerHTML = `
    <span class="dimension-chip">
      <span class="dimension-chip-key">${escapeHtml(label)}</span>
      <span class="dimension-chip-cost">${escapeHtml(formatCost(summary.totalCost))}</span>
      <span class="dimension-chip-sub">${escapeHtml(t('dashboard.chipTokens', { count: formatNumber(summary.totalTokens) }))}</span>
      <span class="dimension-chip-sub">${escapeHtml(t('dashboard.summaryRequests', { count: summary.totalRequests.toLocaleString() }))}</span>
    </span>
  `;
}

// ---- Provider / Model 消耗明细表 ----

let breakdownDimension = 'provider';
let breakdownSort = 'totalCost';
let breakdownAsc = false;
let groupByCanonical = false;
let breakdownPage = 1;
let breakdownPageSize = 10;
let breakdownSearch = '';
let lastFilteredBreakdownData = null;

/**
 * 把 byProvider / byModel 摊平为明细表行。
 * byModel 行附带 canonical/costSource/costBreakdown：filterData 按日期区间
 * 重切后这些 merge 期元信息会丢失，这里从当前来源的未切片 byModel 回填
 * （它们是 `provider/model` 键的属性，与日期区间无关）。
 * 开启「按 canonical 分组」时（仅 model 维度）在展示层聚合同 canonical 的行。
 * @param {Object} filteredData
 * @returns {Array<object>}
 */
function buildBreakdownRows(filteredData) {
  const source = breakdownDimension === 'provider'
    ? filteredData.byProvider || {}
    : filteredData.byModel || {};

  const metaByModel = breakdownDimension === 'model'
    ? selectSliceData(fullData, { source: filterSource, agent: filterAgent })?.byModel || {}
    : {};

  let rows = Object.entries(source).map(([key, stats]) => ({
    key,
    model: stats.model ?? modelOfKey(key),
    canonical: stats.canonical ?? metaByModel[key]?.canonical ?? null,
    costSource: stats.costSource ?? metaByModel[key]?.costSource ?? null,
    costBreakdown: stats.costBreakdown ?? metaByModel[key]?.costBreakdown ?? null,
    input: stats.input,
    output: stats.output,
    cacheRead: stats.cacheRead,
    cacheWrite: stats.cacheWrite,
    totalTokens: stats.totalTokens,
    totalCost: stats.totalCost,
    requests: stats.requests,
  }));

  if (breakdownDimension === 'model' && groupByCanonical) {
    rows = groupModelsByCanonical(rows);
  }
  return rows;
}

/**
 * 展示层按 canonical 聚合行：tokens/cost 求和，不改 stats 数据结构。
 * costBreakdown 仅在全体成员都携带时求和，任一缺失则置 null（不虚构分项）；
 * costSource 全体成员一致才保留，混合来源不挂徽标。
 */
function groupModelsByCanonical(rows) {
  const groups = new Map();
  for (const row of rows) {
    const gk = row.canonical || row.model || row.key;
    if (!groups.has(gk)) {
      groups.set(gk, {
        ...row,
        key: gk,
        costBreakdown: row.costBreakdown ? { ...row.costBreakdown } : null,
        members: [row.key],
      });
      continue;
    }
    const g = groups.get(gk);
    for (const f of ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens', 'totalCost', 'requests']) {
      g[f] += row[f];
    }
    if (g.costBreakdown && row.costBreakdown) {
      for (const f of ['input', 'output', 'cacheRead', 'cacheWrite']) g.costBreakdown[f] += row.costBreakdown[f];
    } else {
      g.costBreakdown = null;
    }
    if (g.costSource !== row.costSource) g.costSource = null;
    g.members.push(row.key);
  }
  return [...groups.values()].sort((a, b) => b.totalCost - a.totalCost);
}

function renderBreakdownTable(filteredData) {
  lastFilteredBreakdownData = filteredData;
  const tbody = document.getElementById('breakdown-tbody');
  const tfoot = document.getElementById('breakdown-tfoot');
  const allRows = buildBreakdownRows(filteredData);
  const grouped = breakdownDimension === 'model' && groupByCanonical;

  const groupWrap = document.getElementById('group-canonical-wrap');
  if (groupWrap) groupWrap.hidden = breakdownDimension !== 'model';

  const q = breakdownSearch.trim().toLowerCase();
  const rows = q
    ? allRows.filter((r) =>
        r.key.toLowerCase().includes(q) ||
        (r.canonical || '').toLowerCase().includes(q) ||
        (r.model || '').toLowerCase().includes(q)
      )
    : allRows;

  // 合计与占比始终基于当前筛选+搜索后的全量行，避免只算当前页导致口径失真
  const totalCost = rows.reduce((sum, r) => sum + r.totalCost, 0);

  rows.sort((a, b) => {
    // costShare 与 totalCost 同序
    const field = breakdownSort === 'costShare' ? 'totalCost' : breakdownSort;
    const aVal = a[field];
    const bVal = b[field];
    if (typeof aVal === 'string') {
      return breakdownAsc ? aVal.localeCompare(bVal) : bVal.localeCompare(aVal);
    }
    return breakdownAsc ? aVal - bVal : bVal - aVal;
  });

  document.getElementById('breakdown-key-header').textContent = breakdownDimension === 'provider'
    ? t('dashboard.tableProvider')
    : t('dashboard.tableProviderModel');

  updateSortIndicators('#breakdown-table', 'data-breakdown-sort', breakdownSort, breakdownAsc);

  const infoEl = document.getElementById('breakdown-pagination-info');
  const buttonsEl = document.getElementById('breakdown-page-buttons');

  if (rows.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="9" style="text-align: center; color: var(--text-secondary); padding: 40px;">
          ${escapeHtml(t('dashboard.noBreakdownInFilter'))}
        </td>
      </tr>
    `;
    tfoot.innerHTML = '';
    if (infoEl) infoEl.textContent = t('dashboard.noData');
    if (buttonsEl) buttonsEl.innerHTML = '';
    return;
  }

  const totalItems = rows.length;
  const isAll = breakdownPageSize === 'all';
  const effectiveSize = isAll ? totalItems : breakdownPageSize;
  const totalPages = Math.max(1, Math.ceil(totalItems / effectiveSize));
  if (breakdownPage > totalPages) breakdownPage = totalPages;
  if (breakdownPage < 1) breakdownPage = 1;
  const startIdx = isAll ? 0 : (breakdownPage - 1) * effectiveSize;
  const endIdx = isAll ? totalItems : Math.min(startIdx + effectiveSize, totalItems);
  const pageItems = rows.slice(startIdx, endIdx);

  const activeKey = breakdownDimension === 'provider' ? filterProvider : filterModel;

  tbody.innerHTML = pageItems.map((r) => {
    // model 维度：行尾带来源徽标；canonical 与模型名不同则小字标注 canonical
    const badge = breakdownDimension === 'model' ? costSourceBadgeHtml(r.costSource) : '';
    const canonicalHint = !grouped && r.canonical && r.canonical !== r.model
      ? ` <span class="canonical-name share-text">${escapeHtml(r.canonical)}</span>`
      : '';
    // 分组行的 key 是 canonical 而非 provider/model 键，不可下钻为筛选条件
    const rowAttrs = grouped ? '' : ` data-key="${escapeAttr(r.key)}" tabindex="0"`;
    const activeCls = !grouped && r.key === activeKey ? ' is-active' : '';
    return `
    <tr class="breakdown-row${activeCls}"${rowAttrs}>
      <td><span class="breakdown-key">${escapeHtml(r.key)}</span>${canonicalHint} ${badge}</td>
      <td>${formatNumber(r.input)}</td>
      <td>${formatNumber(r.output)}</td>
      <td>${formatNumber(r.cacheRead)}</td>
      <td>${formatNumber(r.cacheWrite)}</td>
      <td><span class="token-value">${formatNumber(r.totalTokens)}</span></td>
      <td><span class="cost-value">${formatCost(r.totalCost)}</span></td>
      <td>
        <span class="share-bar"><span class="share-bar-fill" style="width:${totalCost > 0 ? (r.totalCost / totalCost) * 100 : 0}%"></span></span>
        <span class="share-text">${formatPercent(r.totalCost, totalCost)}</span>
      </td>
      <td>${r.requests.toLocaleString()}</td>
    </tr>
  `;
  }).join('');

  const totals = rows.reduce((acc, r) => {
    acc.input += r.input;
    acc.output += r.output;
    acc.cacheRead += r.cacheRead;
    acc.cacheWrite += r.cacheWrite;
    acc.totalTokens += r.totalTokens;
    acc.requests += r.requests;
    return acc;
  }, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, requests: 0 });

  tfoot.innerHTML = `
    <tr class="breakdown-total">
      <td>${escapeHtml(t('dashboard.breakdownTotal'))}</td>
      <td>${formatNumber(totals.input)}</td>
      <td>${formatNumber(totals.output)}</td>
      <td>${formatNumber(totals.cacheRead)}</td>
      <td>${formatNumber(totals.cacheWrite)}</td>
      <td><span class="token-value">${formatNumber(totals.totalTokens)}</span></td>
      <td><span class="cost-value">${formatCost(totalCost)}</span></td>
      <td>100%</td>
      <td>${totals.requests.toLocaleString()}</td>
    </tr>
  `;

  if (infoEl) {
    infoEl.textContent = t('dashboard.paginationInfo', { start: startIdx + 1, end: endIdx, total: totalItems });
  }
  renderPaginationButtons(buttonsEl, breakdownPage, totalPages);
}

// ---- Render Sessions Table with Pagination ----

let allSessions = [];
let sortField = 'lastTimestamp';
let sortAsc = false;
let currentPage = 1;
let pageSize = 10;

function getFilteredSessions(sessions) {
  const filter = document.getElementById('status-filter').value;
  const search = document.getElementById('search-input').value;

  let filtered = sessions;

  if (filter !== 'all') {
    filtered = filtered.filter((s) => s.status === filter);
  }

  if (search) {
    const q = search.toLowerCase();
    filtered = filtered.filter((s) =>
      s.id.toLowerCase().includes(q) ||
      (s.sourceLabel || s.sourceId || '').toLowerCase().includes(q) ||
      (s.agent ? getAgentLabel(s.agent) : '').toLowerCase().includes(q) ||
      (s.agent || '').toLowerCase().includes(q) ||
      s.providers.join(',').toLowerCase().includes(q) ||
      s.models.join(',').toLowerCase().includes(q)
    );
  }

  filtered.sort((a, b) => {
    let aVal = a[sortField];
    let bVal = b[sortField];
    if (Array.isArray(aVal)) aVal = aVal.join(',');
    if (Array.isArray(bVal)) bVal = bVal.join(',');
    if (aVal == null) return sortAsc ? -1 : 1;
    if (bVal == null) return sortAsc ? 1 : -1;
    if (typeof aVal === 'string') {
      return sortAsc ? aVal.localeCompare(bVal) : bVal.localeCompare(aVal);
    }
    return sortAsc ? aVal - bVal : bVal - aVal;
  });

  return filtered;
}

/**
 * 复制文本到剪贴板：优先 navigator.clipboard（需要安全上下文），
 * 非安全上下文（如 LAN IP 直连 http）回退到 execCommand('copy')。
 * @param {string} text
 * @returns {Promise<boolean>} 是否复制成功
 */
async function copyTextToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 继续走回退路径
    }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none;';
  document.body.appendChild(ta);
  ta.select();
  ta.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

/**
 * 列排序箭头指示：当前排序列高亮并显示 ▲/▼，其余列清除状态。
 * @param {string} tableSelector 表选择器
 * @param {string} attrName 排序字段所在的 data 属性名（如 data-sort）
 * @param {string} activeField 当前排序字段
 * @param {boolean} asc 是否升序
 */
function updateSortIndicators(tableSelector, attrName, activeField, asc) {
  document.querySelectorAll(`${tableSelector} thead th[${attrName}]`).forEach((th) => {
    const active = th.getAttribute(attrName) === activeField;
    th.classList.toggle('sorted-asc', active && asc);
    th.classList.toggle('sorted-desc', active && !asc);
    th.setAttribute('aria-sort', active ? (asc ? 'ascending' : 'descending') : 'none');
  });
}

function renderSessionsTable(sessions) {
  const tbody = document.getElementById('sessions-tbody');
  const showAgentCol = hasMultipleAgents();
  const agentTh = document.getElementById('sessions-col-agent');
  const agentCol = document.getElementById('sessions-col-group-agent');
  if (agentTh) agentTh.hidden = !showAgentCol;
  if (agentCol) agentCol.hidden = !showAgentCol;
  const colSpan = showAgentCol ? 12 : 11;

  const filtered = getFilteredSessions(sessions);

  const totalItems = filtered.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));

  if (currentPage > totalPages) currentPage = totalPages;

  const startIdx = (currentPage - 1) * pageSize;
  const endIdx = Math.min(startIdx + pageSize, totalItems);
  const pageItems = filtered.slice(startIdx, endIdx);

  if (totalItems === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="${colSpan}" style="text-align: center; color: var(--text-secondary); padding: 40px;">
          ${escapeHtml(t('dashboard.noSessionInFilter'))}
        </td>
      </tr>
    `;
  } else {
    tbody.innerHTML = pageItems.map((s) => {
      const providersText = s.providers.join(', ');
      const modelsText = s.models.join(', ');
      const agentId = s.agent || 'openclaw';
      const agentCell = showAgentCol
        ? `<td><span class="badge badge-muted agent-badge" title="${escapeAttr(agentId)}">${escapeHtml(getAgentLabel(agentId))}</span></td>`
        : '';
      return `
      <tr>
        <td>${statusBadge(s.status)}</td>
        <td><span class="source-label" title="${escapeAttr(s.sourceId || '')}">${escapeHtml(s.sourceLabel || s.sourceId || '—')}</span></td>
        ${agentCell}
        <td><button type="button" class="session-id session-id-copy" data-session-id="${escapeAttr(s.id)}" title="${escapeAttr(t('dashboard.copySessionIdHint'))}: ${escapeAttr(s.id)}">${escapeHtml(s.id.substring(0, 8))}…</button></td>
        <td title="${escapeAttr(providersText)}">${escapeHtml(providersText)}</td>
        <td><span class="cell-scroll" title="${escapeAttr(modelsText)}">${escapeHtml(modelsText)}</span></td>
        <td><span class="token-value">${formatNumber(s.totalTokens)}</span></td>
        <td>${formatNumber(s.totalInput)}</td>
        <td>${formatNumber(s.totalOutput)}</td>
        <td><span class="cost-value">${formatCost(s.totalCost)}</span></td>
        <td>${s.requestCount}</td>
        <td>${formatDate(s.lastTimestamp)}</td>
      </tr>
    `;
    }).join('');
  }

  updateSortIndicators('#sessions-table', 'data-sort', sortField, sortAsc);

  const info = document.getElementById('pagination-info');
  if (totalItems === 0) {
    info.textContent = t('dashboard.noData');
  } else {
    info.textContent = t('dashboard.paginationInfo', { start: startIdx + 1, end: endIdx, total: totalItems });
  }

  renderPageButtons(totalPages);
}

function renderPaginationButtons(container, activePage, totalPages) {
  if (!container) return;
  if (totalPages <= 1) {
    container.innerHTML = '';
    return;
  }

  let buttons = '';
  buttons += `<button class="page-btn ${activePage === 1 ? 'disabled' : ''}" data-page="${activePage - 1}" ${activePage === 1 ? 'disabled' : ''}>‹</button>`;

  const maxVisible = 7;
  let pages = [];

  if (totalPages <= maxVisible) {
    pages = Array.from({ length: totalPages }, (_, i) => i + 1);
  } else {
    pages = [1];
    let start = Math.max(2, activePage - 2);
    let end = Math.min(totalPages - 1, activePage + 2);

    if (activePage <= 3) end = Math.min(5, totalPages - 1);
    if (activePage >= totalPages - 2) start = Math.max(2, totalPages - 4);

    if (start > 2) pages.push('...');
    for (let i = start; i <= end; i++) pages.push(i);
    if (end < totalPages - 1) pages.push('...');
    pages.push(totalPages);
  }

  for (const p of pages) {
    if (p === '...') {
      buttons += `<span class="page-ellipsis">…</span>`;
    } else {
      buttons += `<button class="page-btn ${p === activePage ? 'active' : ''}" data-page="${p}">${p}</button>`;
    }
  }

  buttons += `<button class="page-btn ${activePage === totalPages ? 'disabled' : ''}" data-page="${activePage + 1}" ${activePage === totalPages ? 'disabled' : ''}>›</button>`;
  container.innerHTML = buttons;
}

function renderPageButtons(totalPages) {
  renderPaginationButtons(document.getElementById('page-buttons'), currentPage, totalPages);
}

function refreshTable() {
  renderSessionsTable(allSessions);
}

// ---- Main ----

let fullData = null;
let activeRange = 'today';
let eventsBound = false;
let refreshInFlight = false;
let backgroundPollActive = false;

function showToast(message, isError = false) {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const el = document.createElement('div');
  el.className = `toast${isError ? ' is-error' : ''}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => el.remove(), 5000);
}

function updateCacheStateBadge(cache) {
  const badge = document.getElementById('cache-state-badge');
  if (!badge) return;
  badge.classList.remove('is-refreshing', 'is-stale');
  if (!cache || cache.state === 'fresh') {
    badge.hidden = true;
    badge.textContent = '';
    return;
  }
  badge.hidden = false;
  if (cache.state === 'refreshing') {
    badge.classList.add('is-refreshing');
    badge.textContent = t('common.cacheRefreshing');
  } else if (cache.state === 'stale') {
    badge.classList.add('is-stale');
    badge.textContent = t('common.cacheStale');
  }
}

function updateGeneratedAt(data) {
  const generatedAt = document.getElementById('generated-at');
  if (data?.generatedAt && generatedAt) {
    const d = new Date(data.generatedAt);
    generatedAt.textContent = t('common.updatedAt', { time: d.toLocaleTimeString(getLocale()) });
  }
}

async function fetchStats({ fresh = false } = {}) {
  // 归日口径跟随浏览器时区：tzOffset 为「UTC+X」分钟数（与 getTimezoneOffset 符号相反）
  const tzOffset = -new Date().getTimezoneOffset();
  const params = new URLSearchParams({ tzOffset: String(tzOffset) });
  if (fresh) params.set('fresh', '1');
  const res = await fetch(`/api/stats?${params}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function getCurrentDateFilter() {
  if (activeRange === 'all') {
    return { from: null, to: null };
  }
  const from = document.getElementById('date-from').value || null;
  const to = document.getElementById('date-to').value || null;
  return { from, to };
}

/** 当前完整筛选条件（时间 + provider/model） */
function getCurrentFilter() {
  const { from, to } = getCurrentDateFilter();
  return {
    from,
    to,
    source: filterSource,
    agent: filterAgent,
    provider: filterProvider || null,
    model: filterModel || null,
  };
}

/** 用当前筛选条件重新渲染全部区块 */
function rerender(resetPage = false) {
  if (!fullData) return;
  const filter = getCurrentFilter();
  populateSourceOptions();
  populateAgentOptions();
  renderSourceStatus();
  populateDimensionOptions(filter.from, filter.to);
  applyFilter(filter, resetPage);
}

function selectSource(sourceId) {
  filterSource = sourceId || 'all';
  filterProvider = '';
  filterModel = '';
  rerender(true);
}

function selectAgent(agentId) {
  filterAgent = agentId || 'all';
  filterProvider = '';
  filterModel = '';
  rerender(true);
}

function applyDateRange(rangeKey, resetPage = true) {
  if (!fullData) return;

  activeRange = rangeKey;
  const { from, to } = getDateRange(rangeKey);

  document.getElementById('date-from').value = from || '';
  document.getElementById('date-to').value = to || '';

  document.querySelectorAll('.time-btn[data-range]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.range === rangeKey);
  });

  populateSourceOptions();
  populateAgentOptions();
  renderSourceStatus();
  populateDimensionOptions(from, to);
  applyFilter({
    from,
    to,
    source: filterSource,
    agent: filterAgent,
    provider: filterProvider || null,
    model: filterModel || null,
  }, resetPage);
}

/**
 * 按完整筛选条件重算并渲染
 * @param {{ from: string|null, to: string|null, provider: string|null, model: string|null }} filter
 * @param {boolean} resetPage
 */
function handleProviderChartSelect(providerKey) {
  if (!providerKey) return;
  filterProvider = filterProvider === providerKey ? '' : providerKey;
  filterModel = '';
  rerender(true);
}

function applyFilter(filter, resetPage = true) {
  if (!fullData) return;

  const filteredData = filterData(fullData, filter);

  if (resetPage) breakdownPage = 1;
  renderSummaryCards(filteredData.summary);
  renderSourceOverview(filter);
  renderAgentOverview(filter);
  renderDimensionSummary(filteredData);
  renderBreakdownTable(filteredData);
  destroyCharts();
  renderCharts(filteredData, { timelineMetric, onSelectProvider: handleProviderChartSelect });

  allSessions = filteredData.sessions;
  if (resetPage) currentPage = 1;
  renderSessionsTable(allSessions);
}

function rerenderChartsOnly() {
  if (!fullData) return;
  const filteredData = filterData(fullData, getCurrentFilter());
  destroyCharts();
  renderCharts(filteredData, { timelineMetric, onSelectProvider: handleProviderChartSelect });
}

function renderDataFromFull(resetPage = false) {
  if (!fullData) return;
  updateGeneratedAt(fullData);
  updateCacheStateBadge(fullData.cache);
  renderSyncActions();

  rerender(resetPage);
}

async function pollUntilFresh() {
  if (backgroundPollActive) return;
  backgroundPollActive = true;
  try {
    const data = await fetchStats({ fresh: true });
    fullData = data;
    renderDataFromFull(false);
  } catch (err) {
    showToast(t('common.refreshFailed'), true);
  } finally {
    backgroundPollActive = false;
  }
}

async function loadAndRender({ initial = false } = {}) {
  const loading = document.getElementById('loading');
  const mainContent = document.getElementById('main-content');

  try {
    const data = await fetchStats();
    fullData = data;

    if (initial) {
      loading.style.display = 'none';
      mainContent.style.display = 'block';
      renderSyncActions();
      applyDateRange('today', true);
    } else {
      renderDataFromFull(false);
    }

    if (data.cache?.state === 'refreshing') {
      pollUntilFresh();
    }
  } catch (err) {
    if (initial) {
      loading.innerHTML = `
        <div style="color: var(--accent-rose); text-align: center;">
          <p style="font-size: 2rem; margin-bottom: 12px;">❌</p>
          <p>${escapeHtml(t('dashboard.loadFailed', { message: err.message }))}</p>
          <p style="color: var(--text-muted); margin-top: 8px;">${escapeHtml(t('dashboard.ensureBackendRunning'))}</p>
        </div>
      `;
    } else {
      showToast(t('common.refreshFailed'), true);
    }
  }
}

function bindEventsOnce() {
  if (eventsBound) return;
  eventsBound = true;

  document.querySelectorAll('.time-btn[data-range]').forEach((btn) => {
    btn.addEventListener('click', () => {
      applyDateRange(btn.dataset.range);
    });
  });

  document.getElementById('date-from').addEventListener('change', () => {
    document.querySelectorAll('.time-btn[data-range]').forEach((b) => b.classList.remove('active'));
    activeRange = 'custom';
    rerender(true);
  });
  document.getElementById('date-to').addEventListener('change', () => {
    document.querySelectorAll('.time-btn[data-range]').forEach((b) => b.classList.remove('active'));
    activeRange = 'custom';
    rerender(true);
  });

  document.getElementById('source-filter').addEventListener('change', (e) => {
    // A source change must not carry a dimension that was only valid for the
    // previous source. Date, search, status and page size remain unchanged.
    selectSource(e.target.value);
  });

  document.getElementById('source-overview').addEventListener('click', (e) => {
    const row = e.target.closest('[data-source-overview-id]');
    if (row) selectSource(row.dataset.sourceOverviewId);
  });

  const agentSelect = document.getElementById('agent-filter');
  if (agentSelect) {
    agentSelect.addEventListener('change', (e) => {
      selectAgent(e.target.value);
    });
  }

  const agentOverview = document.getElementById('agent-overview');
  if (agentOverview) {
    agentOverview.addEventListener('click', (e) => {
      const row = e.target.closest('[data-agent-overview-id]');
      if (row) selectAgent(row.dataset.agentOverviewId);
    });
  }

  document.getElementById('provider-filter').addEventListener('change', (e) => {
    filterProvider = e.target.value;
    // Provider 变更后，已选 model 若不属于该 provider 则失效
    if (filterModel && filterProvider && providerOfKey(filterModel) !== filterProvider) {
      filterModel = '';
    }
    rerender(true);
  });

  document.getElementById('model-filter').addEventListener('change', (e) => {
    filterModel = e.target.value;
    // 选定具体模型时同步收窄 Provider，保持两个下拉自洽
    if (filterModel) filterProvider = providerOfKey(filterModel);
    rerender(true);
  });

  document.getElementById('clear-dimension-filter').addEventListener('click', () => {
    filterSource = 'all';
    filterAgent = 'all';
    filterProvider = '';
    filterModel = '';
    rerender(true);
  });

  document.querySelectorAll('#breakdown-dimension .dim-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      breakdownDimension = btn.dataset.dimension;
      breakdownPage = 1;
      document.querySelectorAll('#breakdown-dimension .dim-btn').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
      rerender(false);
    });
  });

  document.getElementById('model-group-canonical').addEventListener('change', (e) => {
    groupByCanonical = e.target.checked;
    breakdownPage = 1;
    rerender(false);
  });

  document.querySelectorAll('#breakdown-table thead th[data-breakdown-sort]').forEach((th) => {
    th.addEventListener('click', () => {
      const field = th.dataset.breakdownSort;
      if (breakdownSort === field) {
        breakdownAsc = !breakdownAsc;
      } else {
        breakdownSort = field;
        breakdownAsc = false;
      }
      breakdownPage = 1;
      rerender(false);
    });
  });

  const breakdownSearchEl = document.getElementById('breakdown-search-input');
  if (breakdownSearchEl) {
    let breakdownSearchTimer;
    breakdownSearchEl.addEventListener('input', () => {
      clearTimeout(breakdownSearchTimer);
      breakdownSearchTimer = setTimeout(() => {
        breakdownSearch = breakdownSearchEl.value || '';
        breakdownPage = 1;
        if (lastFilteredBreakdownData) renderBreakdownTable(lastFilteredBreakdownData);
      }, 150);
    });
  }

  const breakdownPageSizeEl = document.getElementById('breakdown-page-size');
  if (breakdownPageSizeEl) {
    breakdownPageSizeEl.addEventListener('change', (e) => {
      const val = e.target.value;
      breakdownPageSize = val === 'all' ? 'all' : parseInt(val, 10) || 10;
      breakdownPage = 1;
      if (lastFilteredBreakdownData) renderBreakdownTable(lastFilteredBreakdownData);
    });
  }

  const breakdownPageButtonsEl = document.getElementById('breakdown-page-buttons');
  if (breakdownPageButtonsEl) {
    breakdownPageButtonsEl.addEventListener('click', (e) => {
      const btn = e.target.closest('.page-btn');
      if (!btn || btn.disabled) return;
      const page = parseInt(btn.dataset.page, 10);
      if (isNaN(page) || page < 1) return;
      breakdownPage = page;
      if (lastFilteredBreakdownData) renderBreakdownTable(lastFilteredBreakdownData);
    });
  }

  // 点击明细行下钻为筛选条件；再次点击已选中的行则取消
  const breakdownBody = document.getElementById('breakdown-tbody');
  const drillDown = (row) => {
    const key = row.dataset.key;
    if (!key) return;
    if (breakdownDimension === 'provider') {
      filterProvider = filterProvider === key ? '' : key;
      filterModel = '';
    } else {
      filterModel = filterModel === key ? '' : key;
      filterProvider = filterModel ? providerOfKey(filterModel) : '';
    }
    rerender(true);
  };
  breakdownBody.addEventListener('click', (e) => {
    const row = e.target.closest('.breakdown-row');
    if (row) drillDown(row);
  });
  breakdownBody.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target.closest('.breakdown-row');
    if (!row) return;
    e.preventDefault();
    drillDown(row);
  });

  document.querySelectorAll('#timeline-metric-switch .metric-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      timelineMetric = btn.dataset.metric;
      document.querySelectorAll('#timeline-metric-switch .metric-btn').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
      rerender(false);
    });
  });

  document.querySelectorAll('thead th[data-sort]').forEach((th) => {
    th.addEventListener('click', () => {
      const field = th.dataset.sort;
      if (sortField === field) {
        sortAsc = !sortAsc;
      } else {
        sortField = field;
        sortAsc = false;
      }
      currentPage = 1;
      refreshTable();
    });
  });

  // Session ID 点击复制完整值（事件委托，tbody 重渲染后仍生效）
  document.getElementById('sessions-tbody').addEventListener('click', async (e) => {
    const btn = e.target.closest('.session-id-copy');
    if (!btn) return;
    const ok = await copyTextToClipboard(btn.dataset.sessionId);
    showToast(t(ok ? 'dashboard.sessionIdCopied' : 'dashboard.sessionIdCopyFailed'), !ok);
  });

  document.getElementById('status-filter').addEventListener('change', () => {
    currentPage = 1;
    refreshTable();
  });

  let searchTimeout;
  document.getElementById('search-input').addEventListener('input', () => {
    clearTimeout(searchTimeout);
    searchTimeout = setTimeout(() => {
      currentPage = 1;
      refreshTable();
    }, 200);
  });

  document.getElementById('page-size').addEventListener('change', (e) => {
    pageSize = parseInt(e.target.value, 10);
    currentPage = 1;
    refreshTable();
  });

  document.getElementById('page-buttons').addEventListener('click', (e) => {
    const btn = e.target.closest('.page-btn');
    if (!btn || btn.disabled) return;
    const page = parseInt(btn.dataset.page, 10);
    if (isNaN(page) || page < 1) return;
    currentPage = page;
    refreshTable();
  });

  document.querySelectorAll('#model-log-scale, #model-merge-checkpoints, #model-merge-providers').forEach((control) => {
    control.addEventListener('change', rerenderChartsOnly);
  });
}

function setRefreshControlsDisabled(disabled) {
  document.getElementById('refresh-btn').disabled = disabled;
  document.getElementById('refresh-menu-btn').disabled = disabled;
  document.getElementById('refresh-full-btn').disabled = disabled;
  document.querySelectorAll('[data-sync-target]').forEach((button) => {
    button.disabled = disabled;
  });
}

function renderSyncActions() {
  const dropdown = document.getElementById('refresh-dropdown');
  if (!dropdown) return;
  dropdown.querySelectorAll('[data-sync-target]').forEach((button) => button.remove());
  dropdown.querySelectorAll('.refresh-dropdown-separator').forEach((separator) => separator.remove());
  const capabilities = fullData?.instance?.capabilities;
  const targets = Array.isArray(capabilities?.outboundTargets) ? capabilities.outboundTargets : [];
  if (!capabilities?.canSync || targets.length === 0) return;
  const separator = document.createElement('div');
  separator.className = 'refresh-dropdown-separator';
  separator.setAttribute('aria-hidden', 'true');
  dropdown.appendChild(separator);
  for (const target of targets) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'refresh-dropdown-item';
    button.dataset.syncTarget = target.id;
    button.setAttribute('role', 'menuitem');
    button.textContent = t('common.syncTo', { label: target.label || target.id });
    dropdown.appendChild(button);
  }
}

async function runManualSync(targetId) {
  if (refreshInFlight) return;
  refreshInFlight = true;
  setRefreshControlsDisabled(true);
  try {
    const res = await fetch('/api/sync/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetId }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || t('common.syncFailed'));
    showToast(t('common.syncSuccess', { label: body.targetId || targetId }));
  } catch (err) {
    // Keep the dashboard usable and avoid exposing raw transport details.
    showToast(t('common.syncFailed'), true);
  } finally {
    setRefreshControlsDisabled(false);
    closeRefreshDropdown();
    refreshInFlight = false;
  }
}

async function runManualRefresh(full = false) {
  if (refreshInFlight) return;
  refreshInFlight = true;
  const btn = document.getElementById('refresh-btn');
  btn.classList.add('spinning');
  setRefreshControlsDisabled(true);

  try {
    const url = full ? '/api/refresh?full=1' : '/api/refresh';
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await loadAndRender({ initial: false });
  } catch (err) {
    showToast(t('common.refreshFailed'), true);
  } finally {
    btn.classList.remove('spinning');
    setRefreshControlsDisabled(false);
    refreshInFlight = false;
    closeRefreshDropdown();
  }
}

function closeRefreshDropdown() {
  const dropdown = document.getElementById('refresh-dropdown');
  const menuBtn = document.getElementById('refresh-menu-btn');
  if (!dropdown || !menuBtn) return;
  dropdown.hidden = true;
  menuBtn.setAttribute('aria-expanded', 'false');
}

function openRefreshDropdown() {
  const dropdown = document.getElementById('refresh-dropdown');
  const menuBtn = document.getElementById('refresh-menu-btn');
  dropdown.hidden = false;
  menuBtn.setAttribute('aria-expanded', 'true');
  document.getElementById('refresh-full-btn').focus();
}

function bindRefreshControls() {
  document.getElementById('refresh-btn').addEventListener('click', () => {
    runManualRefresh(false);
  });

  const menuBtn = document.getElementById('refresh-menu-btn');
  const dropdown = document.getElementById('refresh-dropdown');
  const fullBtn = document.getElementById('refresh-full-btn');

  menuBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (dropdown.hidden) openRefreshDropdown();
    else closeRefreshDropdown();
  });

  fullBtn.addEventListener('click', () => {
    runManualRefresh(true);
  });

  dropdown.addEventListener('click', (e) => {
    const button = e.target.closest('[data-sync-target]');
    if (button) runManualSync(button.dataset.syncTarget);
  });

  menuBtn.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openRefreshDropdown();
    }
  });

  dropdown.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeRefreshDropdown();
      menuBtn.focus();
    }
  });

  document.addEventListener('click', (e) => {
    if (!document.getElementById('refresh-group').contains(e.target)) {
      closeRefreshDropdown();
    }
  });
}

async function init() {
  bindEventsOnce();
  bindRefreshControls();
  await loadAndRender({ initial: true });
}

window.addEventListener('openclaw-themechange', () => {
  if (!fullData) return;
  applyFilter(getCurrentFilter(), false);
});

window.addEventListener('openclaw-localechange', () => {
  if (!fullData) return;
  updateGeneratedAt(fullData);
  updateCacheStateBadge(fullData.cache);
  renderSyncActions();
  // 下拉占位项、明细表表头与筛选回显均含文案，需整体重绘
  rerender(false);
});

initLocaleControls();
init();
