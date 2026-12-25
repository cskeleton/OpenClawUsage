import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { createTmpWorkspace } from '../../helpers/tmp-workspace.js';
import { fixturePath } from '../../helpers/fixture-loader.js';
import { createMcpServer } from '../../../mcp-server.js';
import { invalidateStatsCache, resetStatsServiceForTests } from '../../../stats-service.js';

const disposables = [];
let handlers;

beforeEach(async () => {
  resetStatsServiceForTests();
  const ws = await createTmpWorkspace();
  disposables.push(ws.cleanup);

  ws.copyFixtureDb(fixturePath('db', 'openclaw-agent.sqlite'));
  ws.writeModelsJson(JSON.parse(readFileSync(fixturePath('models', 'models.real.json'), 'utf-8')));

  await ws.writePricingConfig({
    version: '1.0',
    enabled: true,
    updated: new Date().toISOString(),
    pricing: {},
  });

  const server = createMcpServer();
  handlers = server.__handlers;
});

afterEach(async () => {
  resetStatsServiceForTests();
  while (disposables.length) await disposables.pop()();
});

function call(name, args = {}) {
  return handlers.callTool({ params: { name, arguments: args } });
}

describe('MCP listTools', () => {
  it('returns 9 tool descriptors covering the expected names', async () => {
    const res = await handlers.listTools();
    expect(res.tools.length).toBe(9);
    const names = res.tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining([
      'list_agent_sources',
      'get_total_usage',
      'get_usage_by_provider',
      'get_usage_by_model',
      'list_recent_sessions',
      'get_session_stats',
      'get_pricing_config',
      'update_pricing_config',
      'refresh_stats_cache',
    ]));
  });
});

describe('MCP callTool', () => {
  it('get_total_usage returns JSON summary with totalTokens', async () => {
    const res = await call('get_total_usage');
    const parsed = JSON.parse(res.content[0].text);
    expect(parsed).toHaveProperty('totalTokens');
    expect(parsed).toHaveProperty('totalSessions');
  });

  it('get_usage_by_provider returns object keyed by provider', async () => {
    const res = await call('get_usage_by_provider');
    const parsed = JSON.parse(res.content[0].text);
    expect(typeof parsed).toBe('object');
  });

  it('get_usage_by_model returns array sorted by totalTokens desc', async () => {
    const res = await call('get_usage_by_model');
    const parsed = JSON.parse(res.content[0].text);
    expect(Array.isArray(parsed)).toBe(true);
    for (let i = 1; i < parsed.length; i++) {
      expect(parsed[i - 1].totalTokens).toBeGreaterThanOrEqual(parsed[i].totalTokens);
    }
  });

  it('list_recent_sessions respects limit', async () => {
    const res = await call('list_recent_sessions', { limit: 2 });
    const parsed = JSON.parse(res.content[0].text);
    expect(parsed.length).toBeLessThanOrEqual(2);
  });

  it('get_session_stats returns isError for unknown UUID', async () => {
    const res = await call('get_session_stats', { sessionId: '00000000-0000-0000-0000-000000000000' });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/not found/);
  });

  it('get_pricing_config does not require stats aggregation', async () => {
    const res = await call('get_pricing_config');
    const parsed = JSON.parse(res.content[0].text);
    expect(parsed.version).toBe('2.0');
    expect(typeof parsed.revision).toBe('number');
  });

  it('get_pricing_config and update_pricing_config do not call getStats', async () => {
    const sqliteSource = await import('../../../sqlite-source.js');
    const parseSpy = vi.spyOn(sqliteSource, 'buildSqliteContributions');
    resetStatsServiceForTests();

    await call('get_pricing_config');
    expect(parseSpy).not.toHaveBeenCalled();

    await call('update_pricing_config', {
      config: {
        version: '2.0',
        enabled: true,
        matching: { ignoreProvider: true, noiseSuffixes: [] },
        rules: { 'openai/gpt-4o': { input: 1, output: 2, source: 'manual' } },
        aliases: {},
        patterns: {},
      },
    });
    expect(parseSpy).not.toHaveBeenCalled();
    parseSpy.mockRestore();
  });

  it('refresh_stats_cache supports full rebuild', async () => {
    const res = await call('refresh_stats_cache', { full: true });
    expect(JSON.parse(res.content[0].text).ok).toBe(true);
  });

  it('update_pricing_config + refresh_stats_cache reflect change', async () => {
    await call('update_pricing_config', {
      config: {
        version: '2.0',
        enabled: true,
        matching: { ignoreProvider: true, noiseSuffixes: [] },
        rules: { 'openai/gpt-4o': { input: 999, output: 999, source: 'manual' } },
        aliases: {},
        patterns: {},
      },
    });

    const refreshRes = await call('refresh_stats_cache');
    expect(JSON.parse(refreshRes.content[0].text).ok).toBe(true);

    const pricingRes = await call('get_pricing_config');
    const parsed = JSON.parse(pricingRes.content[0].text);
    expect(parsed.rules['openai/gpt-4o'].input).toBe(999);
  });

  it('update_pricing_config with stale baseRevision returns isError conflict JSON', async () => {
    const config = {
      version: '2.0',
      enabled: true,
      matching: { ignoreProvider: true, noiseSuffixes: [] },
      rules: { 'openai/gpt-4o': { input: 5, output: 5, source: 'manual' } },
      aliases: {},
      patterns: {},
    };

    // 不带 baseRevision：向后兼容，不强制乐观锁
    const first = await call('update_pricing_config', { config });
    expect(first.isError).toBeUndefined();
    expect(JSON.parse(first.content[0].text).ok).toBe(true);

    const current = JSON.parse((await call('get_pricing_config')).content[0].text);

    // 携带过期 baseRevision → isError + JSON { code, current }
    const conflict = await call('update_pricing_config', {
      config,
      baseRevision: current.revision - 1,
    });
    expect(conflict.isError).toBe(true);
    const payload = JSON.parse(conflict.content[0].text);
    expect(payload.code).toBe('PRICING_REVISION_CONFLICT');
    expect(payload.current.revision).toBe(current.revision);

    // 携带正确 baseRevision → 成功
    const okRes = await call('update_pricing_config', {
      config,
      baseRevision: current.revision,
    });
    expect(okRes.isError).toBeUndefined();
    expect(JSON.parse(okRes.content[0].text).ok).toBe(true);
  });

  it('unknown tool throws Error handled by callToolHandler catch', async () => {
    const res = await call('nonexistent_tool');
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/Tool not found/);
  });
});
