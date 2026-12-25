import { createHash } from 'crypto';
import { existsSync, statSync } from 'fs';
import { dirname, join } from 'path';
import { buildContributionFromRecords } from '../stats-contribution.js';
import {
  BUILTIN_AGENTS,
  dirExists,
  emptyOpenclawCost,
  isRecentlyActive,
  readTextOrZstd,
  toIsoTimestamp,
  toNonNegativeInt,
  walkFiles,
} from './types-and-utils.js';

const DSH_SESSION_FILE_RE = /^session\.v\d+\.jsonl(\.zstd|\.zst)?$/;

function resolveSessionsDir() {
  return join(BUILTIN_AGENTS.dsh.resolveDir(), 'sessions');
}

function sourceKeyFor(sessionsDir) {
  return createHash('sha256').update(`dsh\0${sessionsDir}`).digest('hex').slice(0, 16);
}

export function parseDshSessionText(text, relPath, { mtimeMs = 0, hasLock = false } = {}) {
  const lines = text.split('\n');
  let fallbackProvider = 'dsh';
  let fallbackModel = 'unknown';
  const records = [];

  for (const line of lines) {
    if (!line || !line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;

    if (obj.type === 'request/header' && obj.data?.header?.config) {
      const cfg = obj.data.header.config;
      if (typeof cfg.provider === 'string' && cfg.provider) fallbackProvider = cfg.provider;
      if (typeof cfg.model === 'string' && cfg.model) fallbackModel = cfg.model;
      continue;
    }

    if (obj.type === 'assistant/message' && obj.data?.usage) {
      const u = obj.data.usage;
      const input = toNonNegativeInt(u.inputTokens);
      const output = toNonNegativeInt(u.outputTokens);
      const cacheRead = toNonNegativeInt(u.cacheReadTokens);
      const cacheWrite = toNonNegativeInt(u.cacheWriteTokens);
      const totalTokens = input + output + cacheRead + cacheWrite;
      if (totalTokens === 0) continue;

      const src = obj.data.message?.source;
      const provider = (typeof src?.provider === 'string' && src.provider) || fallbackProvider || 'dsh';
      const model = (typeof src?.model === 'string' && src.model) || fallbackModel || 'unknown';

      records.push({
        provider,
        model,
        usage: { input, output, cacheRead, cacheWrite, totalTokens },
        openclawCost: emptyOpenclawCost(),
        timestamp: toIsoTimestamp(obj.time ?? obj.data.time),
      });
    }
  }

  const parts = relPath.split('/');
  const sessionId = parts.length >= 2 ? parts[parts.length - 2] : relPath;
  const status = hasLock && isRecentlyActive(mtimeMs) === 'active' ? 'active' : 'done';

  return {
    ...buildContributionFromRecords(
      { id: sessionId, status, archivedAt: null },
      records
    ),
    agent: 'dsh',
  };
}

export const dshCollector = {
  id: 'dsh',

  detect() {
    const sessionsDir = resolveSessionsDir();
    return { detected: dirExists(sessionsDir), sourceKey: sourceKeyFor(sessionsDir) };
  },

  scanManifest() {
    const sessionsDir = resolveSessionsDir();
    const sourceKey = sourceKeyFor(sessionsDir);
    if (!dirExists(sessionsDir)) {
      return { exists: false, sourceKey, entries: Object.create(null) };
    }
    const entries = Object.create(null);
    const files = walkFiles(sessionsDir, (_rel, name) => DSH_SESSION_FILE_RE.test(name), { maxDepth: 4 });
    for (const f of files) {
      entries[f.relPath] = { size: f.size, mtimeMs: f.mtimeMs };
    }
    return { exists: true, sourceKey, entries };
  },

  async buildContributions(diff) {
    const sessionsDir = resolveSessionsDir();
    const contributions = Object.create(null);
    for (const relPath of [...(diff.added || []), ...(diff.changed || [])]) {
      try {
        const fullPath = join(sessionsDir, relPath);
        const st = statSync(fullPath);
        const hasLock = existsSync(join(dirname(fullPath), 'session.lock'));
        const text = readTextOrZstd(fullPath);
        contributions[relPath] = parseDshSessionText(text, relPath, {
          mtimeMs: Math.floor(st.mtimeMs),
          hasLock,
        });
      } catch (err) {
        console.warn(`[dsh-collector] 解析 ${relPath} 失败，本轮跳过: ${err.message}`);
      }
    }
    return { contributions };
  },
};
