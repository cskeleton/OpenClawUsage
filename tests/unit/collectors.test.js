import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { zstdCompressSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { codexCollector, parseCodexRolloutText } from '../../collectors/codex-collector.js';
import { antigravityCollector } from '../../collectors/antigravity-collector.js';
import { claudeCodeCollector, parseClaudeJsonlText } from '../../collectors/claude-code-collector.js';
import { dshCollector, parseDshSessionText } from '../../collectors/dsh-collector.js';
import { kimiCodeCollector, parseKimiWireText } from '../../collectors/kimi-code-collector.js';

async function withTmpDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-collectors-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// 极简 Protobuf 编码器（仅用于构造 Antigravity SQLite 测试样本）
function encodeVarint(value) {
  let v = BigInt(value);
  const bytes = [];
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}
function pbVarint(fieldNo, value) {
  return Buffer.concat([encodeVarint((fieldNo << 3) | 0), encodeVarint(value)]);
}
function pbBytes(fieldNo, buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return Buffer.concat([encodeVarint((fieldNo << 3) | 2), encodeVarint(b.length), b]);
}
function pbString(fieldNo, str) {
  return pbBytes(fieldNo, Buffer.from(str, 'utf8'));
}

function buildGenMetadataBlob({ stepIndices, responseModel, input, output, cacheRead, cacheWrite, apiProvider = 24 }) {
  const usage = Buffer.concat([
    pbVarint(2, input),
    pbVarint(3, output),
    pbVarint(4, cacheWrite),
    pbVarint(5, cacheRead),
    pbVarint(6, apiProvider),
  ]);
  const chatModel = Buffer.concat([
    pbBytes(4, usage),
    pbString(19, responseModel),
  ]);
  const stepParts = stepIndices.map((s) => pbVarint(2, s));
  return Buffer.concat([pbBytes(1, chatModel), ...stepParts]);
}

function buildStepMetadataBlob(isoTimestamp) {
  const ms = Date.parse(isoTimestamp);
  const sec = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1_000_000;
  const ts = Buffer.concat([pbVarint(1, sec), pbVarint(2, nanos)]);
  return pbBytes(1, ts);
}

describe('codexCollector', () => {
  it('subtracts cached_input_tokens from input_tokens on token_usage_record', () => {
    const text = [
      JSON.stringify({ timestamp: '2026-12-25T05:54:07Z', type: 'session_meta', payload: { id: 'sess-1', model_provider: 'openai' } }),
      JSON.stringify({
        timestamp: '2026-12-25T05:54:16Z',
        type: 'token_usage_record',
        payload: {
          model: 'gpt-6.3-astra',
          usage: { input_tokens: 20315, cached_input_tokens: 11136, cache_write_input_tokens: 0, output_tokens: 139, reasoning_output_tokens: 50, total_tokens: 20454 },
        },
      }),
    ].join('\n');

    const c = parseCodexRolloutText(text, 'sessions/2026/12/25/rollout-1.jsonl', Date.now());
    expect(c.agent).toBe('codex');
    expect(c.session.id).toBe('sess-1');
    expect(c.buckets).toHaveLength(1);
    expect(c.buckets[0].provider).toBe('openai');
    expect(c.buckets[0].model).toBe('gpt-6.3-astra');
    expect(c.buckets[0].usage).toEqual({
      input: 20315 - 11136,
      output: 139,
      cacheRead: 11136,
      cacheWrite: 0,
      totalTokens: 20454,
    });
  });

  it('falls back to token_count with dedup and delta when token_usage_record is absent', () => {
    const text = [
      JSON.stringify({ type: 'session_meta', payload: { id: 'legacy-1', model_provider: 'openai' } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4' } }),
      JSON.stringify({
        timestamp: '2026-06-01T10:00:00Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50, total_tokens: 1050 },
            last_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50, total_tokens: 1050 },
          },
        },
      }),
      // 重复快照，应被去重
      JSON.stringify({
        timestamp: '2026-06-01T10:00:01Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50, total_tokens: 1050 },
            last_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50, total_tokens: 1050 },
          },
        },
      }),
      // 第二次调用，累计增长 500 input（含 300 cached）+ 30 output
      JSON.stringify({
        timestamp: '2026-06-01T10:05:00Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 1500, cached_input_tokens: 700, output_tokens: 80, total_tokens: 1580 },
            last_token_usage: { input_tokens: 500, cached_input_tokens: 300, output_tokens: 30, total_tokens: 530 },
          },
        },
      }),
    ].join('\n');

    const c = parseCodexRolloutText(text, 'archived_sessions/rollout-legacy-1.jsonl', 1700000000000);
    expect(c.session.status).toBe('done');
    expect(c.buckets[0].usage).toEqual({
      input: 800, // (1000-400) + (500-300)
      output: 80,
      cacheRead: 700,
      cacheWrite: 0,
      totalTokens: 1580,
    });
    expect(c.buckets[0].requests).toBe(2);
  });

  it('reads .jsonl.zst archives from archived_sessions and skips corrupt files', async () => {
    await withTmpDir(async (dir) => {
      process.env.OPENCLAW_USAGE_CODEX_DIR = dir;
      mkdirSync(join(dir, 'archived_sessions'), { recursive: true });
      const line = JSON.stringify({
        timestamp: '2026-12-14T15:12:19Z',
        type: 'token_usage_record',
        payload: { model: 'gpt-6.3-astra', usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 100 } },
      });
      writeFileSync(join(dir, 'archived_sessions', 'rollout-ok.jsonl.zst'), zstdCompressSync(Buffer.from(line, 'utf8')));
      writeFileSync(join(dir, 'archived_sessions', 'rollout-bad.jsonl.zst'), Buffer.from('not-zstd'));

      const manifest = codexCollector.scanManifest();
      expect(manifest.exists).toBe(true);
      expect(Object.keys(manifest.entries)).toEqual([
        'archived_sessions/rollout-bad.jsonl.zst',
        'archived_sessions/rollout-ok.jsonl.zst',
      ]);
      const { contributions } = await codexCollector.buildContributions({
        added: Object.keys(manifest.entries),
        changed: [],
      });
      expect(contributions['archived_sessions/rollout-ok.jsonl.zst'].buckets[0].usage.input).toBe(300);
      expect(contributions['archived_sessions/rollout-bad.jsonl.zst']).toBeUndefined();
    });
  });
});

describe('antigravityCollector', () => {
  it('reads desktop and cli sqlite dbs, tracks wal changes, and respects transcript fallback toggle', async () => {
    await withTmpDir(async (dir) => {
      const appDir = join(dir, 'app');
      const cliDir = join(dir, 'cli');
      mkdirSync(join(appDir, 'conversations'), { recursive: true });
      mkdirSync(join(cliDir, 'conversations'), { recursive: true });
      mkdirSync(join(appDir, 'brain', 'pb-only', '.system_generated', 'logs'), { recursive: true });

      process.env.OPENCLAW_USAGE_ANTIGRAVITY_DIR = appDir;
      process.env.OPENCLAW_USAGE_ANTIGRAVITY_CLI_DIR = cliDir;

      const writeDb = (dbPath, model, ts, input, output, cacheRead) => {
        const db = new DatabaseSync(dbPath);
        db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');
        db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(1, buildStepMetadataBlob(ts));
        db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
          0,
          buildGenMetadataBlob({ stepIndices: [1], responseModel: model, input, output, cacheRead, cacheWrite: 0 })
        );
        db.close();
      };

      writeDb(join(appDir, 'conversations', 'conv-1.db'), 'gemini-4-neon', '2026-12-25T06:46:48Z', 1000, 200, 500);
      writeDb(join(cliDir, 'conversations', 'conv-2.db'), 'claude-opus-5-5-high', '2026-12-25T07:10:00Z', 800, 150, 300);

      // 仅 .pb + transcript.jsonl
      writeFileSync(join(appDir, 'conversations', 'pb-only.pb'), Buffer.from('legacy'));
      writeFileSync(
        join(appDir, 'brain', 'pb-only', '.system_generated', 'logs', 'transcript.jsonl'),
        JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 100, cache_read_tokens: 50, output_tokens: 20 })
      );

      // 默认不启用 transcript fallback
      const mDefault = antigravityCollector.scanManifest({ options: { includeTranscriptFallback: false } });
      expect(Object.keys(mDefault.entries).sort()).toEqual(['app:conv-1', 'cli:conv-2']);

      // 启用 WAL 变更检测
      const walBefore = mDefault.entries['app:conv-1'].walSize;
      writeFileSync(join(appDir, 'conversations', 'conv-1.db-wal'), Buffer.alloc(128));
      const mAfterWal = antigravityCollector.scanManifest({ options: { includeTranscriptFallback: false } });
      expect(mAfterWal.entries['app:conv-1'].walSize).toBe(128);
      expect(walBefore).toBe(0);

      // 开启 transcript fallback
      const mFallback = antigravityCollector.scanManifest({ options: { includeTranscriptFallback: true } });
      expect(Object.keys(mFallback.entries).sort()).toEqual(['app:conv-1', 'cli:conv-2', 'transcript:pb-only']);

      const { contributions } = await antigravityCollector.buildContributions({
        added: ['app:conv-1', 'cli:conv-2', 'transcript:pb-only'],
        changed: [],
      });
      expect(contributions['app:conv-1'].buckets[0]).toMatchObject({
        date: '2026-12-25T06',
        provider: 'google',
        model: 'gemini-4-neon',
        usage: { input: 1000, output: 200, cacheRead: 500, cacheWrite: 0, totalTokens: 1700 },
      });
      expect(contributions['cli:conv-2'].buckets[0]).toMatchObject({
        date: '2026-12-25T07',
        model: 'claude-opus-5-5-high',
        usage: { input: 800, output: 150, cacheRead: 300, cacheWrite: 0, totalTokens: 1250 },
      });
      expect(contributions['transcript:pb-only'].buckets[0].usage.totalTokens).toBe(170);
    });
  });
});

describe('claudeCodeCollector', () => {
  it('deduplicates streamed assistant records by message.id and splits provider prefix', async () => {
    const text = [
      JSON.stringify({
        type: 'assistant',
        sessionId: 'cc-sess-1',
        timestamp: '2026-12-16T19:51:20.130Z',
        message: {
          id: 'msg_1',
          model: 'ntq/claude-opus-5-5',
          usage: { input_tokens: 4, cache_creation_input_tokens: 100, cache_read_input_tokens: 200, output_tokens: 50 },
        },
      }),
      // 同 message.id 重复行（终值输出更大）
      JSON.stringify({
        type: 'assistant',
        sessionId: 'cc-sess-1',
        timestamp: '2026-12-16T19:51:20.349Z',
        message: {
          id: 'msg_1',
          model: 'ntq/claude-opus-5-5',
          usage: { input_tokens: 4, cache_creation_input_tokens: 100, cache_read_input_tokens: 200, output_tokens: 682 },
        },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'cc-sess-1',
        timestamp: '2026-12-16T19:52:00.000Z',
        message: {
          id: 'msg_2',
          model: 'claude-opus-4-7',
          usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 500, output_tokens: 100 },
        },
      }),
    ].join('\n');

    const c = parseClaudeJsonlText(text, 'proj/cc-sess-1.jsonl', Date.now());
    expect(c.agent).toBe('claude-code');
    expect(c.buckets).toHaveLength(2);
    const ntq = c.buckets.find((b) => b.provider === 'ntq');
    const anth = c.buckets.find((b) => b.provider === 'anthropic');
    expect(ntq.model).toBe('claude-opus-5-5');
    expect(ntq.usage.output).toBe(682);
    expect(ntq.requests).toBe(1);
    expect(anth.model).toBe('claude-opus-4-7');
    expect(anth.usage.totalTokens).toBe(610);

    await withTmpDir(async (dir) => {
      process.env.OPENCLAW_USAGE_CLAUDE_DIR = dir;
      mkdirSync(join(dir, 'projects', 'p', 'subagents', 'model-calls'), { recursive: true });
      writeFileSync(join(dir, 'projects', 'p', 'a.jsonl'), text);
      writeFileSync(join(dir, 'projects', 'p', 'subagents', 'model-calls', 'calls.jsonl.record'), text);
      const manifest = claudeCodeCollector.scanManifest();
      expect(Object.keys(manifest.entries)).toEqual(['p/a.jsonl']);
    });
  });
});

describe('dshCollector', () => {
  it('decompresses v3/v4 zstd sessions and falls back to request/header model', async () => {
    const v4Text = [
      JSON.stringify({ type: 'request/header', time: 1798121584936, data: { header: { config: { provider: 'sub-api', model: 'gpt-6.3-astra' } } } }),
      JSON.stringify({
        type: 'assistant/message',
        time: 1798121592251,
        data: { message: {}, usage: { inputTokens: 200, outputTokens: 20, totalTokens: 220 } },
      }),
      JSON.stringify({
        type: 'assistant/message',
        time: 1798121600000,
        data: {
          message: { source: { provider: 'deepseek-official', model: 'deepseek-flash' } },
          usage: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 1000, cacheWriteTokens: 50, totalTokens: 1650 },
        },
      }),
    ].join('\n');

    const c = parseDshSessionText(v4Text, 'proj/session-abc/session.v4.jsonl.zstd');
    expect(c.agent).toBe('dsh');
    expect(c.session.id).toBe('session-abc');
    expect(c.buckets.find((b) => b.provider === 'sub-api').usage.input).toBe(200);
    expect(c.buckets.find((b) => b.provider === 'deepseek-official').usage).toEqual({
      input: 500,
      output: 100,
      cacheRead: 1000,
      cacheWrite: 50,
      totalTokens: 1650,
    });

    await withTmpDir(async (dir) => {
      process.env.OPENCLAW_USAGE_DSH_DIR = dir;
      mkdirSync(join(dir, 'sessions', 'proj', 's1'), { recursive: true });
      writeFileSync(join(dir, 'sessions', 'proj', 's1', 'session.v3.jsonl.zstd'), zstdCompressSync(Buffer.from(v4Text, 'utf8')));
      const manifest = dshCollector.scanManifest();
      expect(Object.keys(manifest.entries)).toEqual(['proj/s1/session.v3.jsonl.zstd']);
      const { contributions } = await dshCollector.buildContributions({ added: ['proj/s1/session.v3.jsonl.zstd'], changed: [] });
      expect(contributions['proj/s1/session.v3.jsonl.zstd'].hasRecords).toBe(true);
    });
  });
});

describe('kimiCodeCollector', () => {
  it('maps inputOther/inputCacheRead/inputCacheCreation and separates main vs subagent', async () => {
    const text = [
      JSON.stringify({
        type: 'usage.record',
        agentId: 'main',
        model: 'kimi-code/k3.1-pro',
        usage: { inputOther: 23588, output: 483, inputCacheRead: 6656, inputCacheCreation: 100 },
        time: 1794279218689,
      }),
    ].join('\n');

    const mainC = parseKimiWireText(text, 'ws/session_1/agents/main/wire.jsonl', { archived: true });
    expect(mainC.agent).toBe('kimi-code');
    expect(mainC.session.id).toBe('session_1');
    expect(mainC.session.status).toBe('done');
    expect(mainC.buckets[0]).toMatchObject({
      provider: 'kimi-code',
      model: 'k3.1-pro',
      usage: { input: 23588, output: 483, cacheRead: 6656, cacheWrite: 100, totalTokens: 30827 },
    });

    const subC = parseKimiWireText(text, 'ws/session_1/agents/agent-0/wire.jsonl');
    expect(subC.session.id).toBe('session_1#agent-0');

    await withTmpDir(async (dir) => {
      process.env.OPENCLAW_USAGE_KIMI_DIR = dir;
      mkdirSync(join(dir, 'sessions', 'ws', 's1', 'agents', 'main'), { recursive: true });
      mkdirSync(join(dir, 'sessions', 'ws', 's1', 'agents', 'agent-0'), { recursive: true });
      writeFileSync(join(dir, 'sessions', 'ws', 's1', 'state.json'), JSON.stringify({ archived: true }));
      writeFileSync(join(dir, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl'), text);
      writeFileSync(join(dir, 'sessions', 'ws', 's1', 'agents', 'agent-0', 'wire.jsonl'), text);
      const manifest = kimiCodeCollector.scanManifest();
      expect(Object.keys(manifest.entries).sort()).toEqual([
        'ws/s1/agents/agent-0/wire.jsonl',
        'ws/s1/agents/main/wire.jsonl',
      ]);
      const { contributions } = await kimiCodeCollector.buildContributions({
        added: Object.keys(manifest.entries),
        changed: [],
      });
      expect(contributions['ws/s1/agents/main/wire.jsonl'].session.status).toBe('done');
      expect(contributions['ws/s1/agents/agent-0/wire.jsonl'].session.id).toBe('s1#agent-0');
    });
  });
});
