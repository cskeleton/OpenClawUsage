import { createHash } from 'crypto';
import { createReadStream, statSync } from 'fs';
import { basename, join } from 'path';
import { createInterface } from 'readline';
import { createZstdDecompress } from 'node:zlib';
import { buildContributionFromRecords } from '../stats-contribution.js';
import {
  BUILTIN_AGENTS,
  dirExists,
  emptyOpenclawCost,
  isRecentlyActive,
  toIsoTimestamp,
  toNonNegativeInt,
  walkFiles,
} from './types-and-utils.js';

const UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const ROLLOUT_FILE_RE = /\.jsonl(\.zst)?$/;

function resolveRoot() {
  return BUILTIN_AGENTS.codex.resolveDir();
}

function sourceKeyFor(rootDir) {
  return createHash('sha256').update(`codex\0${rootDir}`).digest('hex').slice(0, 16);
}

function extractSessionId(relPath, metaId) {
  if (typeof metaId === 'string' && metaId.trim()) return metaId.trim();
  const m = basename(relPath).match(UUID_RE);
  if (m) return m[1];
  return basename(relPath).replace(ROLLOUT_FILE_RE, '');
}

function normalizeCodexUsage(rawInput, rawCached, rawCacheWrite, rawOutput) {
  const cacheRead = toNonNegativeInt(rawCached);
  const cacheWrite = toNonNegativeInt(rawCacheWrite);
  const inputTotal = toNonNegativeInt(rawInput);
  // Codex 的 input_tokens 包含 cached_input_tokens（及 cache_write_input_tokens）
  const input = Math.max(0, inputTotal - cacheRead - cacheWrite);
  // output_tokens 已包含 reasoning_output_tokens
  const output = toNonNegativeInt(rawOutput);
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + cacheRead + cacheWrite + output,
  };
}

function isZeroUsage(usage) {
  return usage.input === 0 && usage.output === 0 && usage.cacheRead === 0 && usage.cacheWrite === 0;
}

function createCodexLineProcessor(relPath, mtimeMs = 0) {
  let metaSessionId = null;
  let provider = 'openai';
  let currentTurnModel = null;

  const turRecords = [];
  const tcRecords = [];
  let prevTotal = null;

  const processLine = (line) => {
    if (!line || !line.trim()) return;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }
    if (!obj || typeof obj !== 'object') return;

    if (obj.type === 'session_meta' && obj.payload) {
      if (!metaSessionId && obj.payload.id) metaSessionId = obj.payload.id;
      if (obj.payload.model_provider && typeof obj.payload.model_provider === 'string') {
        provider = obj.payload.model_provider;
      }
      return;
    }

    if (obj.type === 'turn_context' && obj.payload?.model) {
      currentTurnModel = String(obj.payload.model);
      return;
    }

    if (obj.type === 'token_usage_record' && obj.payload?.usage) {
      const u = obj.payload.usage;
      const usage = normalizeCodexUsage(
        u.input_tokens,
        u.cached_input_tokens,
        u.cache_write_input_tokens,
        u.output_tokens
      );
      if (isZeroUsage(usage)) return;
      turRecords.push({
        provider,
        model: String(obj.payload.model || currentTurnModel || 'unknown'),
        usage,
        openclawCost: emptyOpenclawCost(),
        timestamp: toIsoTimestamp(obj.timestamp),
      });
      return;
    }

    if (obj.type === 'event_msg' && obj.payload?.type === 'token_count' && obj.payload?.info) {
      const info = obj.payload.info;
      const tot = info.total_token_usage;
      const last = info.last_token_usage;
      if (tot && typeof tot === 'object') {
        const cur = {
          input: toNonNegativeInt(tot.input_tokens),
          cached: toNonNegativeInt(tot.cached_input_tokens),
          cacheWrite: toNonNegativeInt(tot.cache_write_input_tokens),
          output: toNonNegativeInt(tot.output_tokens),
          total: toNonNegativeInt(tot.total_tokens),
        };
        if (
          prevTotal &&
          cur.input === prevTotal.input &&
          cur.cached === prevTotal.cached &&
          cur.cacheWrite === prevTotal.cacheWrite &&
          cur.output === prevTotal.output &&
          cur.total === prevTotal.total
        ) {
          // 重复的 token_count 快照，跳过
          return;
        }
        let dInput;
        let dCached;
        let dCacheWrite;
        let dOutput;
        if (prevTotal && cur.input >= prevTotal.input && cur.output >= prevTotal.output) {
          dInput = cur.input - prevTotal.input;
          dCached = Math.max(0, cur.cached - prevTotal.cached);
          dCacheWrite = Math.max(0, cur.cacheWrite - prevTotal.cacheWrite);
          dOutput = cur.output - prevTotal.output;
        } else if (last && typeof last === 'object') {
          dInput = last.input_tokens;
          dCached = last.cached_input_tokens;
          dCacheWrite = last.cache_write_input_tokens;
          dOutput = last.output_tokens;
        } else {
          dInput = cur.input;
          dCached = cur.cached;
          dCacheWrite = cur.cacheWrite;
          dOutput = cur.output;
        }
        prevTotal = cur;

        const usage = normalizeCodexUsage(dInput, dCached, dCacheWrite, dOutput);
        if (isZeroUsage(usage)) return;
        tcRecords.push({
          provider,
          model: String(currentTurnModel || 'unknown'),
          usage,
          openclawCost: emptyOpenclawCost(),
          timestamp: toIsoTimestamp(obj.timestamp),
        });
      } else if (last && typeof last === 'object') {
        const usage = normalizeCodexUsage(
          last.input_tokens,
          last.cached_input_tokens,
          last.cache_write_input_tokens,
          last.output_tokens
        );
        if (isZeroUsage(usage)) return;
        tcRecords.push({
          provider,
          model: String(currentTurnModel || 'unknown'),
          usage,
          openclawCost: emptyOpenclawCost(),
          timestamp: toIsoTimestamp(obj.timestamp),
        });
      }
    }
  };

  const finalize = () => {
    const records = turRecords.length > 0 ? turRecords : tcRecords;
    const sessionId = extractSessionId(relPath, metaSessionId);
    const isArchived = relPath.startsWith('archived_sessions/');
    const status = isArchived ? 'done' : isRecentlyActive(mtimeMs);

    return {
      ...buildContributionFromRecords(
        { id: sessionId, status, archivedAt: isArchived && mtimeMs > 0 ? new Date(mtimeMs).toISOString() : null },
        records
      ),
      agent: 'codex',
    };
  };

  return { processLine, finalize };
}

export function parseCodexRolloutText(text, relPath, mtimeMs = 0) {
  const processor = createCodexLineProcessor(relPath, mtimeMs);
  for (const line of text.split('\n')) {
    processor.processLine(line);
  }
  return processor.finalize();
}

async function parseCodexRolloutFile(fullPath, relPath, mtimeMs) {
  const processor = createCodexLineProcessor(relPath, mtimeMs);
  const fileStream = createReadStream(fullPath);
  const isCompressed = fullPath.endsWith('.zst') || fullPath.endsWith('.zstd');
  const lineSource = isCompressed ? fileStream.pipe(createZstdDecompress()) : fileStream;

  let streamError = null;
  const onError = (err) => {
    streamError = streamError || err;
  };
  fileStream.on('error', onError);
  if (isCompressed) lineSource.on('error', onError);

  const rl = createInterface({ input: lineSource, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      processor.processLine(line);
    }
    if (streamError) throw streamError;
  } finally {
    rl.close();
    fileStream.destroy();
    if (isCompressed) lineSource.destroy();
  }
  return processor.finalize();
}

export const codexCollector = {
  id: 'codex',

  detect() {
    const rootDir = resolveRoot();
    const detected =
      dirExists(join(rootDir, 'sessions')) || dirExists(join(rootDir, 'archived_sessions'));
    return { detected, sourceKey: sourceKeyFor(rootDir) };
  },

  scanManifest() {
    const rootDir = resolveRoot();
    const sourceKey = sourceKeyFor(rootDir);
    const hasSessions = dirExists(join(rootDir, 'sessions'));
    const hasArchived = dirExists(join(rootDir, 'archived_sessions'));
    if (!hasSessions && !hasArchived) {
      return { exists: false, sourceKey, entries: Object.create(null) };
    }

    const entries = Object.create(null);
    for (const sub of ['sessions', 'archived_sessions']) {
      const subDir = join(rootDir, sub);
      if (!dirExists(subDir)) continue;
      const files = walkFiles(subDir, (_rel, name) => ROLLOUT_FILE_RE.test(name), { maxDepth: 6 });
      for (const f of files) {
        entries[`${sub}/${f.relPath}`] = { size: f.size, mtimeMs: f.mtimeMs };
      }
    }
    return { exists: true, sourceKey, entries };
  },

  async buildContributions(diff) {
    const rootDir = resolveRoot();
    const contributions = Object.create(null);
    for (const relPath of [...(diff.added || []), ...(diff.changed || [])]) {
      try {
        const fullPath = join(rootDir, relPath);
        const st = statSync(fullPath);
        contributions[relPath] = await parseCodexRolloutFile(fullPath, relPath, Math.floor(st.mtimeMs));
      } catch (err) {
        console.warn(`[codex-collector] 解析 ${relPath} 失败，本轮跳过: ${err.message}`);
      }
    }
    return { contributions };
  },
};
