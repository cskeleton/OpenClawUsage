import { readdirSync, readFileSync, statSync } from 'fs';
import { homedir } from 'os';
import { join, relative, sep } from 'path';
import { zstdDecompressSync } from 'node:zlib';

export const OPENCLAW_AGENT_ID = 'openclaw';
export const EXTERNAL_AGENT_IDS = Object.freeze([
  'codex',
  'antigravity',
  'claude-code',
  'dsh',
  'kimi-code',
]);
export const ALL_BUILTIN_AGENT_IDS = Object.freeze([
  OPENCLAW_AGENT_ID,
  ...EXTERNAL_AGENT_IDS,
]);

const RECENTLY_ACTIVE_MS = 5 * 60 * 1000;

export const BUILTIN_AGENTS = Object.freeze({
  openclaw: Object.freeze({
    id: 'openclaw',
    defaultLabel: 'OpenClaw',
    envVars: Object.freeze(['OPENCLAW_CONFIG_DIR']),
  }),
  codex: Object.freeze({
    id: 'codex',
    defaultLabel: 'Codex',
    envVars: Object.freeze(['OPENCLAW_USAGE_CODEX_DIR']),
    resolveDir: () => process.env.OPENCLAW_USAGE_CODEX_DIR || join(homedir(), '.codex'),
  }),
  antigravity: Object.freeze({
    id: 'antigravity',
    defaultLabel: 'Antigravity',
    envVars: Object.freeze(['OPENCLAW_USAGE_ANTIGRAVITY_DIR', 'OPENCLAW_USAGE_ANTIGRAVITY_CLI_DIR']),
    resolveDirs: () => ({
      appDir: process.env.OPENCLAW_USAGE_ANTIGRAVITY_DIR || join(homedir(), '.gemini', 'antigravity'),
      cliDir: process.env.OPENCLAW_USAGE_ANTIGRAVITY_CLI_DIR || join(homedir(), '.gemini', 'antigravity-cli'),
    }),
  }),
  'claude-code': Object.freeze({
    id: 'claude-code',
    defaultLabel: 'Claude Code',
    envVars: Object.freeze(['OPENCLAW_USAGE_CLAUDE_DIR']),
    resolveDir: () => process.env.OPENCLAW_USAGE_CLAUDE_DIR || join(homedir(), '.claude'),
  }),
  dsh: Object.freeze({
    id: 'dsh',
    defaultLabel: 'dsh',
    envVars: Object.freeze(['OPENCLAW_USAGE_DSH_DIR']),
    resolveDir: () => process.env.OPENCLAW_USAGE_DSH_DIR || join(homedir(), '.dsh'),
  }),
  'kimi-code': Object.freeze({
    id: 'kimi-code',
    defaultLabel: 'Kimi Code',
    envVars: Object.freeze(['OPENCLAW_USAGE_KIMI_DIR']),
    resolveDir: () => process.env.OPENCLAW_USAGE_KIMI_DIR || join(homedir(), '.kimi-code'),
  }),
});

export function getBuiltinAgentLabel(agentId) {
  return BUILTIN_AGENTS[agentId]?.defaultLabel || agentId;
}

/**
 * 归一化为 ISO UTC 字符串；支持 ISO 字符串、数字毫秒/秒时间戳。
 * @param {unknown} value
 * @returns {string|null}
 */
export function toIsoTimestamp(value) {
  if (value === null || value === undefined || value === '') return null;
  let ms;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    // 1e12 以下视为秒级 epoch
    ms = value < 1e12 ? value * 1000 : value;
  } else if (typeof value === 'string') {
    if (/^\d{10,13}$/.test(value)) {
      const n = Number(value);
      ms = value.length <= 10 ? n * 1000 : n;
    } else {
      ms = Date.parse(value);
    }
  } else {
    return null;
  }
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

/**
 * 安全非负整数转换；非法值归 0。
 * @param {unknown} value
 * @returns {number}
 */
export function toNonNegativeInt(value) {
  if (value === null || value === undefined) return 0;
  const n = typeof value === 'bigint' ? Number(value) : Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(Math.min(n, Number.MAX_SAFE_INTEGER));
}

export function emptyOpenclawCost() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
}

/**
 * 按首个 `/` 拆分 `provider/model`；不含 `/` 时使用 defaultProvider。
 * @param {unknown} rawModel
 * @param {string} defaultProvider
 * @returns {{ provider: string, model: string }}
 */
export function splitProviderModel(rawModel, defaultProvider) {
  if (typeof rawModel !== 'string' || !rawModel.trim()) {
    return { provider: defaultProvider || 'unknown', model: 'unknown' };
  }
  const text = rawModel.trim();
  const slashIdx = text.indexOf('/');
  if (slashIdx > 0 && slashIdx < text.length - 1) {
    return {
      provider: text.slice(0, slashIdx),
      model: text.slice(slashIdx + 1),
    };
  }
  return { provider: defaultProvider || 'unknown', model: text };
}

/**
 * 读取纯文本或 zstd 压缩文件（`.zst` / `.zstd`）。
 * @param {string} filePath
 * @returns {string}
 */
export function readTextOrZstd(filePath) {
  if (filePath.endsWith('.zst') || filePath.endsWith('.zstd')) {
    return zstdDecompressSync(readFileSync(filePath)).toString('utf8');
  }
  return readFileSync(filePath, 'utf8');
}

/**
 * 安全递归遍历目录，忽略 dotfiles、坏软链与 ENOENT，返回排序后的 POSIX 相对路径。
 * @param {string} rootDir
 * @param {(relPath: string, name: string) => boolean} predicate
 * @param {{ maxDepth?: number }} [options]
 * @returns {Array<{ relPath: string, fullPath: string, size: number, mtimeMs: number }>}
 */
export function walkFiles(rootDir, predicate, { maxDepth = 8 } = {}) {
  const results = [];
  const visit = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(fullPath, depth + 1);
      } else if (entry.isFile()) {
        const relPath = relative(rootDir, fullPath).split(sep).join('/');
        if (!predicate(relPath, entry.name)) continue;
        try {
          const st = statSync(fullPath);
          if (!st.isFile()) continue;
          results.push({
            relPath,
            fullPath,
            size: st.size,
            mtimeMs: Math.floor(st.mtimeMs),
          });
        } catch {
          // 跳过扫描途中消失或不可读的文件
        }
      }
    }
  };
  visit(rootDir, 0);
  results.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return results;
}

export function isRecentlyActive(mtimeMs, thresholdMs = RECENTLY_ACTIVE_MS) {
  if (!Number.isFinite(mtimeMs) || mtimeMs <= 0) return 'done';
  return Date.now() - mtimeMs <= thresholdMs ? 'active' : 'done';
}

export function dirExists(dirPath) {
  try {
    return !!dirPath && statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 简单 JSON 对象安全读取；不存在或损坏返回 null。
 * @param {string} filePath
 * @returns {object|null}
 */
export function tryReadJson(filePath) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}
