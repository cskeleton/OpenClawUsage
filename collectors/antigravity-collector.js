import { createHash } from 'crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { DatabaseSync } from 'node:sqlite';
import { buildContributionFromRecords } from '../stats-contribution.js';
import { decodeGeneratorMetadataUsage, decodeStepTimestamp } from './antigravity-proto.js';
import {
  BUILTIN_AGENTS,
  dirExists,
  emptyOpenclawCost,
  isRecentlyActive,
  toIsoTimestamp,
  toNonNegativeInt,
} from './types-and-utils.js';

function resolveDirs() {
  return BUILTIN_AGENTS.antigravity.resolveDirs();
}

function sourceKeyFor({ appDir, cliDir }, includeTranscriptFallback) {
  return createHash('sha256')
    .update(`antigravity\0${appDir}\0${cliDir}\0${includeTranscriptFallback ? '1' : '0'}`)
    .digest('hex')
    .slice(0, 16);
}

function inferProvider(apiProvider, model) {
  if (apiProvider) return apiProvider;
  const lower = String(model || '').toLowerCase();
  if (lower.startsWith('gemini')) return 'google';
  if (lower.startsWith('claude')) return 'anthropic';
  if (lower.startsWith('gpt')) return 'openai';
  return 'antigravity';
}

function dbIdentity(dbPath) {
  const st = statSync(dbPath);
  let walSize = 0;
  let walMtimeMs = 0;
  try {
    const wst = statSync(`${dbPath}-wal`);
    walSize = wst.size;
    walMtimeMs = Math.floor(wst.mtimeMs);
  } catch {
    // 无活跃 WAL 文件
  }
  return {
    size: st.size,
    mtimeMs: Math.floor(st.mtimeMs),
    walSize,
    walMtimeMs,
  };
}

function parseConversationDb(dbPath, conversationId, identity) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const records = [];
  const lastActivityMs = Math.max(identity.mtimeMs, identity.walMtimeMs);
  const fallbackTs = lastActivityMs > 0 ? new Date(lastActivityMs).toISOString() : null;

  try {
    const stepTimeMap = new Map();
    let firstStepTs = null;
    try {
      const stepRows = db.prepare('SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx ASC').all();
      for (const row of stepRows) {
        const ts = decodeStepTimestamp(row.metadata);
        if (ts) {
          stepTimeMap.set(Number(row.idx), ts);
          if (!firstStepTs) firstStepTs = ts;
        }
      }
    } catch {
      // steps 表缺失或结构变化时回退文件 mtime
    }

    const gmRows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
    for (const row of gmRows) {
      const decoded = decodeGeneratorMetadataUsage(row.data);
      if (!decoded) continue;
      const u = decoded.usage;
      const input = toNonNegativeInt(u.inputTokens);
      const output = toNonNegativeInt(u.outputTokens);
      const cacheRead = toNonNegativeInt(u.cacheReadTokens);
      const cacheWrite = toNonNegativeInt(u.cacheWriteTokens);
      const totalTokens = input + output + cacheRead + cacheWrite;
      if (totalTokens === 0) continue;

      const model =
        decoded.responseModel ||
        decoded.modelEnum ||
        decoded.modelDisplayName ||
        (decoded.modelEnumId ? `MODEL_ENUM_${decoded.modelEnumId}` : 'unknown');
      const provider = inferProvider(u.apiProvider, model);

      let timestamp = null;
      for (const sIdx of decoded.stepIndices) {
        const hit = stepTimeMap.get(sIdx);
        if (hit) {
          timestamp = hit;
          break;
        }
      }
      if (!timestamp) timestamp = firstStepTs || fallbackTs;

      records.push({
        provider,
        model,
        usage: { input, output, cacheRead, cacheWrite, totalTokens },
        openclawCost: emptyOpenclawCost(),
        timestamp,
      });
    }
  } finally {
    db.close();
  }

  return {
    ...buildContributionFromRecords(
      { id: conversationId, status: isRecentlyActive(lastActivityMs), archivedAt: null },
      records
    ),
    agent: 'antigravity',
  };
}

function parseTranscriptFallback(transcriptPath, conversationId, mtimeMs) {
  const records = [];
  const fallbackTs = mtimeMs > 0 ? new Date(mtimeMs).toISOString() : null;
  const text = readFileSync(transcriptPath, 'utf8');
  for (const line of text.split('\n')) {
    if (!line || !line.trim()) continue;
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    if (step?.type !== 'PLANNER_RESPONSE') continue;
    const input = toNonNegativeInt(step.input_tokens);
    const cacheRead = toNonNegativeInt(step.cache_read_tokens);
    const cacheWrite = toNonNegativeInt(step.cache_write_tokens);
    const output = toNonNegativeInt(step.output_tokens);
    const totalTokens = input + cacheRead + cacheWrite + output;
    if (totalTokens === 0) continue;
    records.push({
      provider: 'antigravity',
      model: String(step.model || 'unknown'),
      usage: { input, output, cacheRead, cacheWrite, totalTokens },
      openclawCost: emptyOpenclawCost(),
      timestamp: toIsoTimestamp(step.timestamp || step.created_at) || fallbackTs,
    });
  }

  return {
    ...buildContributionFromRecords(
      { id: conversationId, status: isRecentlyActive(mtimeMs), archivedAt: null },
      records
    ),
    agent: 'antigravity',
  };
}

export const antigravityCollector = {
  id: 'antigravity',

  detect(agentConfig = {}) {
    const dirs = resolveDirs();
    const includeTranscriptFallback = agentConfig?.options?.includeTranscriptFallback === true;
    const detected =
      dirExists(join(dirs.appDir, 'conversations')) ||
      dirExists(join(dirs.cliDir, 'conversations'));
    return { detected, sourceKey: sourceKeyFor(dirs, includeTranscriptFallback) };
  },

  scanManifest(agentConfig = {}) {
    const dirs = resolveDirs();
    const includeTranscriptFallback = agentConfig?.options?.includeTranscriptFallback === true;
    const sourceKey = sourceKeyFor(dirs, includeTranscriptFallback);
    const appConvDir = join(dirs.appDir, 'conversations');
    const cliConvDir = join(dirs.cliDir, 'conversations');
    if (!dirExists(appConvDir) && !dirExists(cliConvDir)) {
      return { exists: false, sourceKey, entries: Object.create(null) };
    }

    const entries = Object.create(null);
    const appDbIds = new Set();
    const appPbIds = [];

    if (dirExists(appConvDir)) {
      for (const name of readdirSync(appConvDir).sort()) {
        if (name.endsWith('.db')) {
          const id = name.slice(0, -3);
          appDbIds.add(id);
          try {
            entries[`app:${id}`] = dbIdentity(join(appConvDir, name));
          } catch {
            // ignore vanished db
          }
        } else if (includeTranscriptFallback && name.endsWith('.pb')) {
          appPbIds.push(name.slice(0, -3));
        }
      }
    }

    if (includeTranscriptFallback) {
      for (const id of appPbIds) {
        if (appDbIds.has(id)) continue;
        const transcriptPath = join(dirs.appDir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
        if (!existsSync(transcriptPath)) continue;
        try {
          const st = statSync(transcriptPath);
          if (st.isFile()) {
            entries[`transcript:${id}`] = { size: st.size, mtimeMs: Math.floor(st.mtimeMs) };
          }
        } catch {
          // ignore
        }
      }
    }

    if (dirExists(cliConvDir)) {
      for (const name of readdirSync(cliConvDir).sort()) {
        if (!name.endsWith('.db')) continue;
        const id = name.slice(0, -3);
        try {
          entries[`cli:${id}`] = dbIdentity(join(cliConvDir, name));
        } catch {
          // ignore vanished db
        }
      }
    }

    return { exists: true, sourceKey, entries };
  },

  async buildContributions(diff) {
    const dirs = resolveDirs();
    const contributions = Object.create(null);

    for (const key of [...(diff.added || []), ...(diff.changed || [])]) {
      try {
        if (key.startsWith('app:')) {
          const id = key.slice(4);
          const dbPath = join(dirs.appDir, 'conversations', `${id}.db`);
          const identity = dbIdentity(dbPath);
          contributions[key] = parseConversationDb(dbPath, id, identity);
        } else if (key.startsWith('cli:')) {
          const id = key.slice(4);
          const dbPath = join(dirs.cliDir, 'conversations', `${id}.db`);
          const identity = dbIdentity(dbPath);
          contributions[key] = parseConversationDb(dbPath, `cli-${id}`, identity);
        } else if (key.startsWith('transcript:')) {
          const id = key.slice(11);
          const transcriptPath = join(dirs.appDir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
          const st = statSync(transcriptPath);
          contributions[key] = parseTranscriptFallback(transcriptPath, id, Math.floor(st.mtimeMs));
        }
      } catch (err) {
        console.warn(`[antigravity-collector] 解析 ${key} 失败，本轮跳过: ${err.message}`);
      }
    }

    return { contributions };
  },
};
