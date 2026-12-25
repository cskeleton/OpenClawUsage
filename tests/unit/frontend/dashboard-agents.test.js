import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { filterData, selectSliceData, agentOptions } from '../../../src/data-filter.js';
import { loadSettingsData, loadAgentsSettingsData, renderSettings } from '../../../src/settings.js';

function makeStats(tokens, cost, agent, source) {
  return {
    summary: {
      totalInput: tokens,
      totalOutput: 0,
      totalCacheRead: 0,
      totalCacheWrite: 0,
      totalTokens: tokens,
      totalCost: cost,
      totalRequests: 1,
      totalSessions: 1,
    },
    byProvider: { openai: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens, totalCost: cost, requests: 1 } },
    byModel: { 'openai/gpt-6': { provider: 'openai', model: 'gpt-6', input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens, totalCost: cost, requests: 1 } },
    byDate: { '2026-12-25': { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens, totalCost: cost, requests: 1 } },
    byDateProvider: { '2026-12-25': { openai: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens, totalCost: cost, requests: 1 } } },
    byDateModel: { '2026-12-25': { 'openai/gpt-6': { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens, totalCost: cost, requests: 1 } } },
    sessions: [{ id: `${source}:${agent}:s1`, sourceId: source, sourceLabel: source, agent, status: 'done', providers: ['openai'], models: ['gpt-6'], totalTokens: tokens, totalInput: tokens, totalOutput: 0, totalCost: cost, requestCount: 1, byDate: { '2026-12-25': { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens, totalCost: cost, requests: 1 } } }],
  };
}

describe('multi-agent data-filter', () => {
  const fullData = {
    ...makeStats(1000, 1.0, 'all', 'all'),
    sources: [{ id: 'mbp', label: 'MBP', status: 'fresh' }, { id: 'claw', label: 'claw', status: 'fresh' }],
    agents: [{ id: 'openclaw', label: 'OpenClaw', status: 'fresh' }, { id: 'codex', label: 'Codex', status: 'fresh' }],
    statsBySource: {
      mbp: makeStats(700, 0.7, 'all', 'mbp'),
      claw: makeStats(300, 0.3, 'all', 'claw'),
    },
    statsByAgent: {
      openclaw: makeStats(400, 0.4, 'openclaw', 'all'),
      codex: makeStats(600, 0.6, 'codex', 'all'),
    },
    statsBySourceAgent: {
      mbp: {
        openclaw: makeStats(100, 0.1, 'openclaw', 'mbp'),
        codex: makeStats(600, 0.6, 'codex', 'mbp'),
      },
      claw: {
        openclaw: makeStats(300, 0.3, 'openclaw', 'claw'),
      },
    },
  };

  it('selects exact disjoint slices for (source, agent)', () => {
    expect(selectSliceData(fullData, { source: 'all', agent: 'all' })).toBe(fullData);
    expect(selectSliceData(fullData, { source: 'all', agent: 'codex' }).summary.totalTokens).toBe(600);
    expect(selectSliceData(fullData, { source: 'mbp', agent: 'openclaw' }).summary.totalTokens).toBe(100);
    expect(selectSliceData(fullData, { source: 'claw', agent: 'codex' }).summary.totalTokens).toBe(0);
    expect(filterData(fullData, { from: '2026-12-25', to: '2026-12-25', source: 'mbp', agent: 'codex' }).summary.totalTokens).toBe(600);
    expect(agentOptions(fullData).map((o) => o.id)).toEqual(['all', 'openclaw', 'codex']);
  });
});

describe('settings agents card', () => {
  it('renders local agent toggles and degrades gracefully when /api/agents is absent', async () => {
    const html = readFileSync(join(process.cwd(), 'settings.html'), 'utf8');
    document.body.innerHTML = html.replace(/<script[\s\S]*?<\/script>/g, '');

    const config = { version: 1, source: { id: 'mbp', label: 'MBP' }, settings: { enabled: false, targetId: null, intervalMinutes: 60 }, capabilities: { canExport: true, canSync: false, outboundTargets: [] } };
    const status = { lastAttempt: null, lastSuccess: null, failureSince: null, error: null };
    const agentsConfig = {
      version: 1,
      autoDetect: true,
      syncIncludeExternalAgents: true,
      agents: [
        { id: 'openclaw', label: 'OpenClaw', alwaysEnabled: true, enabled: true, detected: true, sessionCount: 5 },
        { id: 'codex', label: 'Codex', alwaysEnabled: false, enabled: true, detected: true, sessionCount: 12 },
        { id: 'antigravity', label: 'Antigravity', alwaysEnabled: false, enabled: true, detected: true, sessionCount: 8, options: { includeTranscriptFallback: false } },
      ],
    };

    renderSettings(config, status, agentsConfig);
    expect(document.getElementById('settings-agents-card')).not.toBeNull();
    expect(document.querySelector('[data-agent-enabled="codex"]').checked).toBe(true);
    expect(document.querySelector('[data-agent-option="includeTranscriptFallback"]').checked).toBe(false);

    // 模拟旧后端没有 /api/agents
    const fetchMock = vi.fn(async (url) => {
      if (url === '/api/sync/config') return { ok: true, json: async () => config };
      if (url === '/api/sync/status') return { ok: true, json: async () => status };
      return { ok: false, json: async () => ({}) };
    });
    const loaded = await loadSettingsData(fetchMock);
    const loadedAgents = await loadAgentsSettingsData(fetchMock);
    expect(loadedAgents).toBeNull();
    renderSettings(loaded.config, loaded.status, loadedAgents);
    expect(document.getElementById('settings-agents-card')).toBeNull();
  });
});
