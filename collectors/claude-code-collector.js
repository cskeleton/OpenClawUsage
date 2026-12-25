import { createHash } from 'crypto';
import { readFileSync, statSync } from 'fs';
import { basename, join } from 'path';
import { buildContributionFromRecords } from '../stats-contribution.js';
import {
  BUILTIN_AGENTS,
  dirExists,
  emptyOpenclawCost,
  isRecentlyActive,
  splitProviderModel,
  toIsoTimestamp,
  toNonNegativeInt,
  walkFiles,
} from './types-and-utils.js';

function resolveProjectsDir() {
  return join(BUILTIN_AGENTS['claude-code'].resolveDir(), 'projects');
}

function sourceKeyFor(rootDir) {
  return createHash('sha256').update(`claude-code\0${rootDir}`).digest('hex').slice(0, 16);
}

export function parseClaudeJsonlText(text, relPath, mtimeMs = 0) {
  const lines = text.split('\n');
  let sessionId = null;
  // 按 message.id || requestId || uuid 去重，保留流式最终记录
  const byKey = new Map();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || !line.includes('"usage"')) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || obj.type !== 'assistant' || !obj.message?.usage) continue;
    if (!sessionId && typeof obj.sessionId === 'string' && obj.sessionId.trim()) {
      sessionId = obj.sessionId.trim();
    }

    const u = obj.message.usage;
    const input = toNonNegativeInt(u.input_tokens);
    const cacheRead = toNonNegativeInt(u.cache_read_input_tokens);
    const cacheWrite = toNonNegativeInt(u.cache_creation_input_tokens);
    const output = toNonNegativeInt(u.output_tokens);
    const totalTokens = input + cacheRead + cacheWrite + output;
    if (totalTokens === 0) continue;

    const { provider, model } = splitProviderModel(obj.message.model, 'anthropic');
    const dedupKey = obj.message.id || obj.requestId || obj.uuid || `line:${i}`;
    byKey.set(dedupKey, {
      provider,
      model,
      usage: { input, output, cacheRead, cacheWrite, totalTokens },
      openclawCost: emptyOpenclawCost(),
      timestamp: toIsoTimestamp(obj.timestamp),
    });
  }

  const baseId = sessionId || basename(relPath, '.jsonl');
  const finalSessionId = relPath.includes('/subagents/')
    ? `${baseId}#${basename(relPath, '.jsonl')}`
    : baseId;

  return {
    ...buildContributionFromRecords(
      { id: finalSessionId, status: isRecentlyActive(mtimeMs), archivedAt: null },
      [...byKey.values()]
    ),
    agent: 'claude-code',
  };
}

export const claudeCodeCollector = {
  id: 'claude-code',

  detect() {
    const projectsDir = resolveProjectsDir();
    return { detected: dirExists(projectsDir), sourceKey: sourceKeyFor(projectsDir) };
  },

  scanManifest() {
    const projectsDir = resolveProjectsDir();
    const sourceKey = sourceKeyFor(projectsDir);
    if (!dirExists(projectsDir)) {
      return { exists: false, sourceKey, entries: Object.create(null) };
    }
    const entries = Object.create(null);
    // 严格只匹配 .jsonl，排除 .jsonl.record 等附属文件
    const files = walkFiles(projectsDir, (_rel, name) => name.endsWith('.jsonl'), { maxDepth: 6 });
    for (const f of files) {
      entries[f.relPath] = { size: f.size, mtimeMs: f.mtimeMs };
    }
    return { exists: true, sourceKey, entries };
  },

  async buildContributions(diff) {
    const projectsDir = resolveProjectsDir();
    const contributions = Object.create(null);
    for (const relPath of [...(diff.added || []), ...(diff.changed || [])]) {
      try {
        const fullPath = join(projectsDir, relPath);
        const st = statSync(fullPath);
        const text = readFileSync(fullPath, 'utf8');
        contributions[relPath] = parseClaudeJsonlText(text, relPath, Math.floor(st.mtimeMs));
      } catch (err) {
        console.warn(`[claude-code-collector] 解析 ${relPath} 失败，本轮跳过: ${err.message}`);
      }
    }
    return { contributions };
  },
};
