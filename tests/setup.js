import { afterEach, beforeEach } from 'vitest';

const ENV_KEYS = [
  'OPENCLAW_CONFIG_DIR',
  'OPENCLAW_DIR',
  'OPENCLAW_USAGE_HOST',
  'OPENCLAW_USAGE_PORT',
  'OPENCLAW_USAGE_PRICING_PATH',
  'OPENCLAW_USAGE_AGENTS_AUTO_DETECT',
  'OPENCLAW_USAGE_CODEX_DIR',
  'OPENCLAW_USAGE_ANTIGRAVITY_DIR',
  'OPENCLAW_USAGE_ANTIGRAVITY_CLI_DIR',
  'OPENCLAW_USAGE_CLAUDE_DIR',
  'OPENCLAW_USAGE_DSH_DIR',
  'OPENCLAW_USAGE_KIMI_DIR',
];
const saved = {};

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  // 隔离宿主机真实 ~/.codex / ~/.gemini/antigravity / ~/.claude / ~/.dsh / ~/.kimi-code
  // 多 Agent 用例显式覆盖为 '1' 并指向临时 fixture 目录
  process.env.OPENCLAW_USAGE_AGENTS_AUTO_DETECT = '0';
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});
