import { createHash } from 'crypto';
import { readFileSync, statSync } from 'fs';
import { join } from 'path';
import { buildContributionFromRecords } from '../stats-contribution.js';
import {
  BUILTIN_AGENTS,
  dirExists,
  emptyOpenclawCost,
  isRecentlyActive,
  splitProviderModel,
  toIsoTimestamp,
  toNonNegativeInt,
  tryReadJson,
  walkFiles,
} from './types-and-utils.js';

const WIRE_REL_RE = /\/agents\/([^/]+)\/wire\.jsonl$/;

function resolveSessionsDir() {
  return join(BUILTIN_AGENTS['kimi-code'].resolveDir(), 'sessions');
}

function sourceKeyFor(sessionsDir) {
  return createHash('sha256').update(`kimi-code\0${sessionsDir}`).digest('hex').slice(0, 16);
}

export function parseKimiWireText(text, relPath, { mtimeMs = 0, archived = false } = {}) {
  const lines = text.split('\n');
  const records = [];

  for (const line of lines) {
    if (!line || !line.includes('"usage.record"')) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || obj.type !== 'usage.record' || !obj.usage) continue;

    const u = obj.usage;
    const input = toNonNegativeInt(u.inputOther);
    const output = toNonNegativeInt(u.output);
    const cacheRead = toNonNegativeInt(u.inputCacheRead);
    const cacheWrite = toNonNegativeInt(u.inputCacheCreation);
    const totalTokens = input + output + cacheRead + cacheWrite;
    if (totalTokens === 0) continue;

    const { provider, model } = splitProviderModel(obj.model, 'kimi-code');
    records.push({
      provider,
      model,
      usage: { input, output, cacheRead, cacheWrite, totalTokens },
      openclawCost: emptyOpenclawCost(),
      timestamp: toIsoTimestamp(obj.time),
    });
  }

  // <ws>/<sid>/agents/<agentName>/wire.jsonl
  const parts = relPath.split('/');
  const agentIdx = parts.lastIndexOf('agents');
  const sid = agentIdx >= 1 ? parts[agentIdx - 1] : relPath;
  const agentName = agentIdx >= 0 && parts[agentIdx + 1] ? parts[agentIdx + 1] : 'main';
  const sessionId = agentName === 'main' ? sid : `${sid}#${agentName}`;
  const status = archived ? 'done' : isRecentlyActive(mtimeMs);

  return {
    ...buildContributionFromRecords(
      { id: sessionId, status, archivedAt: null },
      records
    ),
    agent: 'kimi-code',
  };
}

export const kimiCodeCollector = {
  id: 'kimi-code',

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
    const files = walkFiles(
      sessionsDir,
      (rel, name) => name === 'wire.jsonl' && WIRE_REL_RE.test(`/${rel}`),
      { maxDepth: 6 }
    );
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
        const parts = relPath.split('/');
        const agentIdx = parts.lastIndexOf('agents');
        const statePath = agentIdx >= 1
          ? join(sessionsDir, ...parts.slice(0, agentIdx), 'state.json')
          : null;
        const state = statePath ? tryReadJson(statePath) : null;
        const text = readFileSync(fullPath, 'utf8');
        contributions[relPath] = parseKimiWireText(text, relPath, {
          mtimeMs: Math.floor(st.mtimeMs),
          archived: state?.archived === true,
        });
      } catch (err) {
        console.warn(`[kimi-code-collector] 解析 ${relPath} 失败，本轮跳过: ${err.message}`);
      }
    }
    return { contributions };
  },
};
