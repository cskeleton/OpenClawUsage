import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  loadAgentsConfig,
  updateAgentsSettings,
  isAgentEffectivelyEnabled,
} from '../../agents-config.js';
import {
  getAgentContributions,
  resetAgentCacheForTests,
} from '../../agent-cache-store.js';
import { codexCollector } from '../../collectors/codex-collector.js';

async function withTmp(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-agents-cfg-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('agents-config', () => {
  it('defaults to autoDetect=true and syncIncludeExternalAgents=true when env override is absent', async () => {
    await withTmp(async (dir) => {
      process.env.OPENCLAW_CONFIG_DIR = dir;
      delete process.env.OPENCLAW_USAGE_AGENTS_AUTO_DETECT;

      const cfg = await loadAgentsConfig({ configDir: dir });
      expect(cfg.autoDetect).toBe(true);
      expect(cfg.syncIncludeExternalAgents).toBe(true);
      expect(cfg.agents.codex.enabled).toBe(true);
      expect(cfg.agents.antigravity.options.includeTranscriptFallback).toBe(false);
      expect(isAgentEffectivelyEnabled('codex', cfg, true)).toBe(true);
      expect(isAgentEffectivelyEnabled('codex', cfg, false)).toBe(false);
    });
  });

  it('rejects arbitrary path fields and unknown agent ids', async () => {
    await withTmp(async (dir) => {
      process.env.OPENCLAW_CONFIG_DIR = dir;
      await expect(
        updateAgentsSettings({ agents: { codex: { enabled: true, dir: '/etc' } } }, { configDir: dir })
      ).rejects.toThrow(/disallowed/i);

      await expect(
        updateAgentsSettings({ agents: { unknown: { enabled: true, label: 'X' } } }, { configDir: dir })
      ).rejects.toThrow(/unknown agent/i);

      const saved = await updateAgentsSettings({
        syncIncludeExternalAgents: false,
        agents: {
          codex: { enabled: false, label: 'OpenAI Codex' },
          antigravity: { options: { includeTranscriptFallback: true } },
        },
      }, { configDir: dir });

      expect(saved.syncIncludeExternalAgents).toBe(false);
      expect(saved.agents.codex).toEqual({ enabled: false, label: 'OpenAI Codex' });
      expect(saved.agents.antigravity.options.includeTranscriptFallback).toBe(true);
    });
  });
});

describe('agent-cache-store', () => {
  it('caches parsed contributions incrementally and updates only changed files', async () => {
    await withTmp(async (dir) => {
      resetAgentCacheForTests();
      const cfgDir = join(dir, 'cfg');
      const codexDir = join(dir, 'codex');
      mkdirSync(join(codexDir, 'sessions'), { recursive: true });
      process.env.OPENCLAW_CONFIG_DIR = cfgDir;
      process.env.OPENCLAW_USAGE_CODEX_DIR = codexDir;

      const f1 = join(codexDir, 'sessions', 'rollout-1.jsonl');
      writeFileSync(f1, JSON.stringify({
        timestamp: '2026-12-25T01:00:00Z',
        type: 'token_usage_record',
        payload: { model: 'gpt-6.3-astra', usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 10 } },
      }));

      const first = await getAgentContributions(codexCollector, {}, { forceFresh: true });
      expect(first.sessionCount).toBe(1);
      expect(first.revision).toBe(1);

      const second = await getAgentContributions(codexCollector, {}, { forceFresh: true });
      expect(second.revision).toBe(1); // 无变更不递增

      // 追加一行触发变更
      writeFileSync(f1, [
        JSON.stringify({
          timestamp: '2026-12-25T01:00:00Z',
          type: 'token_usage_record',
          payload: { model: 'gpt-6.3-astra', usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 10 } },
        }),
        JSON.stringify({
          timestamp: '2026-12-25T02:00:00Z',
          type: 'token_usage_record',
          payload: { model: 'gpt-6.3-astra', usage: { input_tokens: 200, cached_input_tokens: 50, output_tokens: 20 } },
        }),
      ].join('\n'));

      const third = await getAgentContributions(codexCollector, {}, { forceFresh: true });
      expect(third.revision).toBe(2);
      const buckets = Object.values(third.files)[0].buckets;
      expect(buckets.reduce((s, b) => s + b.usage.totalTokens, 0)).toBe(330);
    });
  });
});
