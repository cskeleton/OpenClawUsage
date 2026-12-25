import { mkdir, readFile, rename, unlink, writeFile } from 'fs/promises';
import { join } from 'path';
import { getCacheDir } from './stats-cache-store.js';

export const AGENT_CACHE_SCHEMA_VERSION = 1;
const MANIFEST_SCAN_COALESCE_MS = 1000;
const LOCK_STALE_MS = 120_000;

/** @type {Map<string, { files: object, manifest: object, revision: number, sourceKey: string, checkedAt: string, lastScanAt: number, lastScanResult: object|null }>} */
const memoryByAgent = new Map();

function getAgentsCacheDir() {
  return join(getCacheDir(), 'agents');
}

function getAgentCachePath(agentId) {
  return join(getAgentsCacheDir(), `${agentId}-v1.json`);
}

function getAgentLockPath(agentId) {
  return join(getAgentsCacheDir(), `${agentId}-v1.lock`);
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function tryAcquireAgentLock(agentId) {
  const dir = getAgentsCacheDir();
  const lockPath = getAgentLockPath(agentId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const payload = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });
  try {
    await writeFile(lockPath, payload, { flag: 'wx', mode: 0o600 });
    return true;
  } catch (err) {
    if (err.code !== 'EEXIST') return false;
  }
  try {
    const data = JSON.parse(await readFile(lockPath, 'utf8'));
    const stale = Date.now() - new Date(data.startedAt).getTime() > LOCK_STALE_MS;
    if (stale && !isProcessAlive(data.pid)) {
      await unlink(lockPath);
      await writeFile(lockPath, payload, { flag: 'wx', mode: 0o600 });
      return true;
    }
  } catch {
    // 无法确认持有进程已退出时不强抢
  }
  return false;
}

async function releaseAgentLock(agentId) {
  try {
    const lockPath = getAgentLockPath(agentId);
    const data = JSON.parse(await readFile(lockPath, 'utf8'));
    if (data.pid === process.pid) {
      await unlink(lockPath);
    }
  } catch {
    // ignore
  }
}

async function readAgentDiskCache(agentId) {
  try {
    const raw = await readFile(getAgentCachePath(agentId), 'utf8');
    const cache = JSON.parse(raw);
    if (cache?.schemaVersion !== AGENT_CACHE_SCHEMA_VERSION) return null;
    if (cache?.agentId !== agentId) return null;
    return cache;
  } catch {
    return null;
  }
}

async function writeAgentDiskCacheAtomic(agentId, payload) {
  const dir = getAgentsCacheDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `${agentId}-v1.${process.pid}.${Date.now()}.tmp`);
  try {
    await writeFile(tmpPath, JSON.stringify(payload), { mode: 0o600 });
    await rename(tmpPath, getAgentCachePath(agentId));
  } catch (err) {
    try {
      await unlink(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

function diffEntries(oldEntries = {}, newEntries = {}) {
  const added = [];
  const changed = [];
  const removed = [];

  for (const [key, identity] of Object.entries(newEntries)) {
    if (!Object.hasOwn(oldEntries, key)) {
      added.push(key);
    } else if (JSON.stringify(oldEntries[key]) !== JSON.stringify(identity)) {
      changed.push(key);
    }
  }
  for (const key of Object.keys(oldEntries)) {
    if (!Object.hasOwn(newEntries, key)) {
      removed.push(key);
    }
  }
  return { added, changed, removed };
}

function countSessionsWithRecords(files) {
  let count = 0;
  for (const c of Object.values(files || {})) {
    if (c?.hasRecords) count += 1;
  }
  return count;
}

/**
 * 获取单个外部 Agent 的增量贡献集合。
 * - manifest 1 秒内 coalesce，避免频繁 stat。
 * - sourceKey（根目录路径组合）变化时自动丢弃旧基线全量重建。
 * - 单文件损坏由 collector 内部跳过 warn，不拖垮整体。
 */
export async function getAgentContributions(
  collector,
  agentConfig = {},
  { forceFresh = false, full = false } = {}
) {
  const agentId = collector.id;
  const now = Date.now();
  let mem = memoryByAgent.get(agentId);

  let scan;
  if (
    !forceFresh &&
    !full &&
    mem?.lastScanResult &&
    now - mem.lastScanAt < MANIFEST_SCAN_COALESCE_MS
  ) {
    scan = mem.lastScanResult;
  } else {
    scan = collector.scanManifest(agentConfig);
    if (!mem) {
      mem = {
        files: Object.create(null),
        manifest: Object.create(null),
        revision: 0,
        sourceKey: '',
        checkedAt: '',
        lastScanAt: now,
        lastScanResult: scan,
      };
      memoryByAgent.set(agentId, mem);
    } else {
      mem.lastScanAt = now;
      mem.lastScanResult = scan;
    }
  }

  if (!scan.exists) {
    mem.files = Object.create(null);
    mem.manifest = Object.create(null);
    mem.sourceKey = scan.sourceKey || '';
    mem.checkedAt = new Date(now).toISOString();
    return {
      exists: false,
      files: Object.create(null),
      revision: mem.revision,
      checkedAt: mem.checkedAt,
      sessionCount: 0,
    };
  }

  const diskCache = !full && (mem.sourceKey !== scan.sourceKey || Object.keys(mem.manifest).length === 0)
    ? await readAgentDiskCache(agentId)
    : null;

  const memUsable = !full && mem.sourceKey === scan.sourceKey && mem.revision > 0;
  const diskUsable = !full && diskCache && diskCache.sourceKey === scan.sourceKey;

  let baselineFiles;
  let baselineManifest;
  let baselineRevision = mem.revision || 0;
  if (memUsable && (!diskUsable || mem.revision >= (diskCache.revision || 0))) {
    baselineFiles = mem.files;
    baselineManifest = mem.manifest;
    baselineRevision = mem.revision;
  } else if (diskUsable) {
    baselineFiles = diskCache.files || Object.create(null);
    baselineManifest = diskCache.manifest || Object.create(null);
    baselineRevision = diskCache.revision || 0;
    mem.files = baselineFiles;
    mem.manifest = baselineManifest;
    mem.revision = baselineRevision;
    mem.sourceKey = diskCache.sourceKey;
    mem.checkedAt = diskCache.checkedAt || new Date(now).toISOString();
  } else {
    baselineFiles = Object.create(null);
    baselineManifest = Object.create(null);
  }

  const diff = diffEntries(baselineManifest, scan.entries);
  const unchanged = !full && diff.added.length === 0 && diff.changed.length === 0 && diff.removed.length === 0;
  if (unchanged && (memUsable || diskUsable)) {
    return {
      exists: true,
      files: mem.files,
      revision: mem.revision,
      checkedAt: mem.checkedAt,
      sessionCount: countSessionsWithRecords(mem.files),
    };
  }

  const locked = await tryAcquireAgentLock(agentId);
  try {
    const nextFiles = Object.create(null);
    for (const [k, v] of Object.entries(baselineFiles)) {
      if (Object.hasOwn(scan.entries, k)) {
        nextFiles[k] = v;
      }
    }

    const effectiveDiff = full
      ? { added: Object.keys(scan.entries), changed: [], removed: [] }
      : diff;

    if (effectiveDiff.added.length > 0 || effectiveDiff.changed.length > 0) {
      const { contributions } = await collector.buildContributions(effectiveDiff, agentConfig);
      for (const [k, contribution] of Object.entries(contributions || {})) {
        if (contribution && typeof contribution === 'object') {
          nextFiles[k] = {
            ...contribution,
            agent: agentId,
          };
        }
      }
    }

    const checkedAt = new Date().toISOString();
    const nextRevision = Math.max(baselineRevision, diskCache?.revision || 0) + 1;
    mem.files = nextFiles;
    mem.manifest = { ...scan.entries };
    mem.sourceKey = scan.sourceKey;
    mem.revision = nextRevision;
    mem.checkedAt = checkedAt;

    if (locked) {
      try {
        await writeAgentDiskCacheAtomic(agentId, {
          schemaVersion: AGENT_CACHE_SCHEMA_VERSION,
          agentId,
          sourceKey: scan.sourceKey,
          manifest: mem.manifest,
          files: mem.files,
          revision: nextRevision,
          checkedAt,
        });
      } catch (err) {
        console.warn(`[agent-cache-store] 写入 ${agentId} 缓存失败:`, err.message);
      }
    }

    return {
      exists: true,
      files: mem.files,
      revision: nextRevision,
      checkedAt,
      sessionCount: countSessionsWithRecords(mem.files),
    };
  } finally {
    if (locked) {
      await releaseAgentLock(agentId);
    }
  }
}

export function getCachedAgentMeta(agentId) {
  const mem = memoryByAgent.get(agentId);
  if (!mem || mem.revision === 0) {
    return { sessionCount: 0, lastScannedAt: null, revision: 0 };
  }
  return {
    sessionCount: countSessionsWithRecords(mem.files),
    lastScannedAt: mem.checkedAt || null,
    revision: mem.revision,
  };
}

export function resetAgentCacheForTests() {
  memoryByAgent.clear();
}
