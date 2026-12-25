import { randomBytes } from 'crypto';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'fs/promises';
import { join } from 'path';
import { getOpenClawConfigDir } from './openclaw-config.js';
import { BUILTIN_AGENTS, EXTERNAL_AGENT_IDS } from './collectors/types-and-utils.js';

export const AGENTS_CONFIG_VERSION = 1;
export const AGENTS_CONFIG_FILENAME = 'openclaw-usage-agents.json';

const MAX_LABEL_LENGTH = 120;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function configPath(options = {}) {
  if (typeof options.configPath === 'string' && options.configPath) return options.configPath;
  const configDir = options.configDir || getOpenClawConfigDir();
  return join(configDir, AGENTS_CONFIG_FILENAME);
}

function assertObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(value, keys) {
  return Object.keys(value).every((key) => keys.includes(key));
}

function validLabel(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_LABEL_LENGTH &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function invalidConfig(message = 'invalid agents config') {
  const err = new Error(message);
  err.code = 'AGENTS_CONFIG_INVALID';
  return err;
}

function autoDetectDefaultEnabled() {
  return process.env.OPENCLAW_USAGE_AGENTS_AUTO_DETECT !== '0';
}

export function buildDefaultAgentsConfig({ autoDetect = autoDetectDefaultEnabled() } = {}) {
  const agents = {};
  for (const id of EXTERNAL_AGENT_IDS) {
    const entry = {
      enabled: autoDetect,
      label: BUILTIN_AGENTS[id].defaultLabel,
    };
    if (id === 'antigravity') {
      entry.options = { includeTranscriptFallback: false };
    }
    agents[id] = entry;
  }
  return {
    version: AGENTS_CONFIG_VERSION,
    autoDetect,
    syncIncludeExternalAgents: true,
    agents,
  };
}

function validateAgentEntry(agentId, entry) {
  if (!EXTERNAL_AGENT_IDS.includes(agentId)) {
    throw invalidConfig(`unknown agent id: ${agentId}`);
  }
  if (!assertObject(entry)) {
    throw invalidConfig(`invalid agent config: ${agentId}`);
  }
  const allowedKeys = agentId === 'antigravity'
    ? ['enabled', 'label', 'options']
    : ['enabled', 'label'];
  if (!hasOnlyKeys(entry, allowedKeys)) {
    throw invalidConfig(`disallowed field in agent config: ${agentId}`);
  }
  if (typeof entry.enabled !== 'boolean') {
    throw invalidConfig(`invalid enabled flag for agent: ${agentId}`);
  }
  if (!validLabel(entry.label)) {
    throw invalidConfig(`invalid label for agent: ${agentId}`);
  }
  if (Object.hasOwn(entry, 'options')) {
    if (agentId !== 'antigravity' || !assertObject(entry.options)) {
      throw invalidConfig(`invalid options for agent: ${agentId}`);
    }
    if (!hasOnlyKeys(entry.options, ['includeTranscriptFallback'])) {
      throw invalidConfig(`disallowed option for agent: ${agentId}`);
    }
    if (typeof entry.options.includeTranscriptFallback !== 'boolean') {
      throw invalidConfig('includeTranscriptFallback must be boolean');
    }
  }
}

export function validateAgentsConfig(value) {
  if (
    !assertObject(value) ||
    !hasOnlyKeys(value, ['version', 'autoDetect', 'syncIncludeExternalAgents', 'agents']) ||
    value.version !== AGENTS_CONFIG_VERSION ||
    typeof value.autoDetect !== 'boolean' ||
    typeof value.syncIncludeExternalAgents !== 'boolean' ||
    !assertObject(value.agents)
  ) {
    throw invalidConfig();
  }
  for (const [agentId, entry] of Object.entries(value.agents)) {
    validateAgentEntry(agentId, entry);
  }
  // 补齐缺失的内置 Agent 条目，保持内存视图完整
  const normalized = clone(value);
  for (const id of EXTERNAL_AGENT_IDS) {
    if (!Object.hasOwn(normalized.agents, id)) {
      normalized.agents[id] = {
        enabled: normalized.autoDetect,
        label: BUILTIN_AGENTS[id].defaultLabel,
        ...(id === 'antigravity' ? { options: { includeTranscriptFallback: false } } : {}),
      };
    } else if (id === 'antigravity' && !normalized.agents[id].options) {
      normalized.agents[id].options = { includeTranscriptFallback: false };
    }
  }
  return normalized;
}

/**
 * 读取本地多 Agent 配置。
 * 文件缺失时按当前环境返回默认视图（OPENCLAW_USAGE_AGENTS_AUTO_DETECT=0 时关闭外部探测）。
 * 文件存在但损坏时 fail closed 抛错。
 */
export async function loadAgentsConfig(options = {}) {
  if (options.agentsConfig !== undefined) return validateAgentsConfig(options.agentsConfig);

  let raw;
  try {
    raw = await readFile(configPath(options), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return buildDefaultAgentsConfig();
    throw new Error('unable to read agents config');
  }

  try {
    return validateAgentsConfig(JSON.parse(raw));
  } catch (err) {
    if (err?.code === 'AGENTS_CONFIG_INVALID') throw err;
    throw invalidConfig();
  }
}

async function writeAgentsConfigAtomic(value, options = {}) {
  const destination = configPath(options);
  const directory = join(destination, '..');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);

  const temporary = join(
    directory,
    `.${AGENTS_CONFIG_FILENAME}.${process.pid}.${Date.now()}.${randomBytes(6).toString('hex')}.tmp`
  );
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, destination);
    await chmod(destination, 0o600);
  } catch {
    try {
      await unlink(temporary);
    } catch {
      // ignore cleanup error
    }
    throw new Error('unable to write agents config');
  }
}

/**
 * Web 安全的配置更新边界：严格白名单，禁止任意路径字段或非内置 Agent。
 */
export async function updateAgentsSettings(patch, options = {}) {
  if (!assertObject(patch)) throw invalidConfig('invalid agents setting patch');
  if (!hasOnlyKeys(patch, ['autoDetect', 'syncIncludeExternalAgents', 'agents'])) {
    throw invalidConfig('unknown agents setting field');
  }

  const current = await loadAgentsConfig(options);
  const next = clone(current);

  if (Object.hasOwn(patch, 'autoDetect')) {
    if (typeof patch.autoDetect !== 'boolean') throw invalidConfig('autoDetect must be boolean');
    next.autoDetect = patch.autoDetect;
  }
  if (Object.hasOwn(patch, 'syncIncludeExternalAgents')) {
    if (typeof patch.syncIncludeExternalAgents !== 'boolean') {
      throw invalidConfig('syncIncludeExternalAgents must be boolean');
    }
    next.syncIncludeExternalAgents = patch.syncIncludeExternalAgents;
  }
  if (Object.hasOwn(patch, 'agents')) {
    if (!assertObject(patch.agents)) throw invalidConfig('agents must be an object');
    for (const [agentId, entryPatch] of Object.entries(patch.agents)) {
      if (!EXTERNAL_AGENT_IDS.includes(agentId)) {
        throw invalidConfig(`unknown agent id: ${agentId}`);
      }
      if (!assertObject(entryPatch)) {
        throw invalidConfig(`invalid patch for agent: ${agentId}`);
      }
      const allowedPatchKeys = agentId === 'antigravity'
        ? ['enabled', 'label', 'options']
        : ['enabled', 'label'];
      if (!hasOnlyKeys(entryPatch, allowedPatchKeys)) {
        throw invalidConfig(`disallowed field for agent: ${agentId}`);
      }
      const target = next.agents[agentId];
      if (Object.hasOwn(entryPatch, 'enabled')) {
        if (typeof entryPatch.enabled !== 'boolean') {
          throw invalidConfig(`enabled must be boolean for agent: ${agentId}`);
        }
        target.enabled = entryPatch.enabled;
      }
      if (Object.hasOwn(entryPatch, 'label')) {
        if (!validLabel(entryPatch.label)) {
          throw invalidConfig(`invalid label for agent: ${agentId}`);
        }
        target.label = entryPatch.label;
      }
      if (Object.hasOwn(entryPatch, 'options')) {
        if (agentId !== 'antigravity' || !assertObject(entryPatch.options)) {
          throw invalidConfig(`invalid options for agent: ${agentId}`);
        }
        if (!hasOnlyKeys(entryPatch.options, ['includeTranscriptFallback'])) {
          throw invalidConfig(`disallowed option for agent: ${agentId}`);
        }
        if (typeof entryPatch.options.includeTranscriptFallback !== 'boolean') {
          throw invalidConfig('includeTranscriptFallback must be boolean');
        }
        target.options = {
          ...(target.options || {}),
          includeTranscriptFallback: entryPatch.options.includeTranscriptFallback,
        };
      }
    }
  }

  const validated = validateAgentsConfig(next);
  await writeAgentsConfigAtomic(validated, options);
  return getPublicAgentsConfig({ ...options, agentsConfig: validated });
}

/**
 * 判定某个外部 Agent 当前是否实际启用。
 */
export function isAgentEffectivelyEnabled(agentId, config, detected) {
  if (!EXTERNAL_AGENT_IDS.includes(agentId)) return false;
  if (!detected) return false;
  const entry = config?.agents?.[agentId];
  if (entry && typeof entry.enabled === 'boolean') return entry.enabled;
  return config?.autoDetect !== false;
}

/**
 * 返回不包含宿主机路径的公开配置投影。
 */
export async function getPublicAgentsConfig(options = {}) {
  const config = await loadAgentsConfig(options);
  return {
    version: config.version,
    autoDetect: config.autoDetect,
    syncIncludeExternalAgents: config.syncIncludeExternalAgents,
    agents: clone(config.agents),
  };
}
