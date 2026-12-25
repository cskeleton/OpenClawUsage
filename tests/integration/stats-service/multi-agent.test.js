import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../../../server.js';
import { getStats, getLocalContributionCache, resetStatsServiceForTests } from '../../../stats-service.js';
import { buildSourceSnapshot, validateSourceSnapshot } from '../../../sync-snapshot.js';
import { createMcpServer } from '../../../mcp-server.js';

const temps = [];
const servers = [];

function makeTmp() {
  const dir = mkdtempSync(join(tmpdir(), 'oc-multi-agent-'));
  temps.push(dir);
  return dir;
}

function writeOpenClawDb(configDir) {
  const dbDir = join(configDir, 'agents', 'main', 'agent');
  mkdirSync(dbDir, { recursive: true });
  const db = new DatabaseSync(join(dbDir, 'openclaw-agent.sqlite'));
  db.exec(`
    CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, created_at INTEGER, event_json TEXT);
    CREATE TABLE session_windows (session_id TEXT PRIMARY KEY, status TEXT, transcript_updated_at INTEGER);
    CREATE TABLE session_transcript_archives (session_id TEXT, generation TEXT, reason TEXT, encoding TEXT, created_at INTEGER, archive_blob BLOB);
  `);
  db.prepare('INSERT INTO session_windows VALUES (?, ?, ?)').run('oc-s1', 'running', 100);
  db.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, ?)').run(
    'oc-s1',
    1,
    100,
    JSON.stringify({
      type: 'message',
      timestamp: '2026-12-25T05:00:00.000Z',
      message: {
        provider: 'openai',
        model: 'gpt-6.3-astra',
        usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 1100, cost: { total: 0 } },
      },
    })
  );
  db.close();
}

afterEach(async () => {
  resetStatsServiceForTests();
  for (const s of servers.splice(0)) {
    await new Promise((resolve) => s.close(resolve));
  }
  for (const d of temps.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe('multi-agent stats, pricing, sync, MCP, and HTTP API', () => {
  it('merges OpenClaw + external agents with conservation, unified pricing, and snapshot round-trip', async () => {
    const cfgDir = makeTmp();
    const codexDir = makeTmp();
    const claudeDir = makeTmp();
    writeOpenClawDb(cfgDir);

    mkdirSync(join(codexDir, 'sessions'), { recursive: true });
    writeFileSync(
      join(codexDir, 'sessions', 'rollout-1.jsonl'),
      JSON.stringify({
        timestamp: '2026-12-25T06:00:00.000Z',
        type: 'token_usage_record',
        payload: { model: 'gpt-6.3-astra', usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 50 } },
      })
    );

    mkdirSync(join(claudeDir, 'projects', 'p'), { recursive: true });
    writeFileSync(
      join(claudeDir, 'projects', 'p', 'c1.jsonl'),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'cc-1',
        timestamp: '2026-12-25T07:00:00.000Z',
        message: {
          id: 'm1',
          model: 'claude-opus-4-7',
          usage: { input_tokens: 100, cache_read_input_tokens: 300, cache_creation_input_tokens: 0, output_tokens: 50 },
        },
      })
    );

    writeFileSync(
      join(cfgDir, 'openclaw-usage-pricing.json'),
      JSON.stringify({
        version: '2.0',
        enabled: true,
        updated: '2026-12-25T00:00:00.000Z',
        revision: 1,
        matching: { ignoreProvider: true, noiseSuffixes: [] },
        rules: {
          'gpt-6.3-astra': { input: 2, output: 10, cacheRead: 0.5, cacheWrite: 2, source: 'manual' },
          'claude-opus-4-7': { input: 10, output: 20, cacheRead: 1, cacheWrite: 10, source: 'manual' },
        },
        aliases: {},
        patterns: {},
      })
    );

    process.env.OPENCLAW_CONFIG_DIR = cfgDir;
    process.env.OPENCLAW_USAGE_AGENTS_AUTO_DETECT = '1';
    process.env.OPENCLAW_USAGE_CODEX_DIR = codexDir;
    process.env.OPENCLAW_USAGE_CLAUDE_DIR = claudeDir;
    // 确保不读取宿主机真实目录
    process.env.OPENCLAW_USAGE_ANTIGRAVITY_DIR = join(cfgDir, 'no-agy');
    process.env.OPENCLAW_USAGE_ANTIGRAVITY_CLI_DIR = join(cfgDir, 'no-agy-cli');
    process.env.OPENCLAW_USAGE_DSH_DIR = join(cfgDir, 'no-dsh');
    process.env.OPENCLAW_USAGE_KIMI_DIR = join(cfgDir, 'no-kimi');

    const stats = await getStats({ waitForRefresh: true });
    expect(stats.agents.map((a) => a.id)).toEqual(['openclaw', 'codex', 'claude-code']);

    // 总量守恒：All === openclaw + codex + claude-code
    const sumTokens = stats.agents.reduce((s, a) => s + stats.statsByAgent[a.id].summary.totalTokens, 0);
    expect(sumTokens).toBe(stats.summary.totalTokens);
    expect(stats.summary.totalTokens).toBe(1100 + 550 + 450);

    // 统一计价生效（OpenClaw 与 Codex 共享 gpt-6.3-astra 单价）
    expect(stats.statsByAgent.openclaw.summary.totalCost).toBeCloseTo((1000 * 2 + 100 * 10) / 1e6, 8);
    expect(stats.statsByAgent.codex.summary.totalCost).toBeCloseTo((300 * 2 + 200 * 0.5 + 50 * 10) / 1e6, 8);
    expect(stats.statsByAgent['claude-code'].summary.totalCost).toBeCloseTo((100 * 10 + 300 * 1 + 50 * 20) / 1e6, 8);

    // source × agent 不相交分片
    expect(stats.statsBySourceAgent.local.codex.summary.totalTokens).toBe(550);
    expect(stats.statsBySourceAgent.local['claude-code'].summary.totalTokens).toBe(450);

    // 快照往返校验（含外部 agent 字段，且 openclaw 贡献省略 agent）
    const localCache = await getLocalContributionCache();
    const snapshot = buildSourceSnapshot(localCache, { source: { id: 'mbp', label: 'MBP' } });
    expect(validateSourceSnapshot(snapshot, { imports: { allowedSourceIds: ['mbp'] } })).toBe(true);
    const ocContrib = snapshot.contributions.find((c) => c.session.id === 'oc-s1');
    const codexContrib = snapshot.contributions.find((c) => c.agent === 'codex');
    expect(ocContrib.agent).toBeUndefined();
    expect(codexContrib).toBeTruthy();

    // 旧快照（无 agent 字段）仍通过校验
    const legacySnapshot = {
      ...snapshot,
      contributions: snapshot.contributions.map(({ agent, ...rest }) => rest),
    };
    expect(validateSourceSnapshot(legacySnapshot, { imports: { allowedSourceIds: ['mbp'] } })).toBe(true);

    // MCP 工具支持 list_agent_sources 与 agent 过滤
    const mcp = createMcpServer();
    const listRes = await mcp.__handlers.callTool({ params: { name: 'list_agent_sources', arguments: {} } });
    expect(JSON.parse(listRes.content[0].text).map((a) => a.id)).toEqual(['openclaw', 'codex', 'claude-code']);
    const codexTotal = await mcp.__handlers.callTool({ params: { name: 'get_total_usage', arguments: { agent: 'codex' } } });
    expect(JSON.parse(codexTotal.content[0].text).totalTokens).toBe(550);

    // HTTP /api/agents & PUT /api/agents/settings 安全边界
    const app = createApp({ staticDir: join(cfgDir, 'no-dist') });
    const server = app.listen(0, '127.0.0.1');
    servers.push(server);
    await new Promise((r) => server.once('listening', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const getRes = await fetch(`${baseUrl}/api/agents?scan=1`);
    expect(getRes.status).toBe(200);
    const agentsView = await getRes.json();
    expect(agentsView.agents.find((a) => a.id === 'codex').detected).toBe(true);

    // 拒绝注入路径字段
    const badPut = await fetch(`${baseUrl}/api/agents/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agents: { codex: { dir: '/tmp' } } }),
    });
    expect(badPut.status).toBe(400);

    // 禁用 codex 后统计应只剩 openclaw + claude-code
    const okPut = await fetch(`${baseUrl}/api/agents/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agents: { codex: { enabled: false, label: 'Codex' } } }),
    });
    expect(okPut.status).toBe(200);
    const afterStats = await getStats({ waitForRefresh: true });
    expect(afterStats.agents.map((a) => a.id)).toEqual(['openclaw', 'claude-code']);
    expect(afterStats.summary.totalTokens).toBe(1550);
  });
});
