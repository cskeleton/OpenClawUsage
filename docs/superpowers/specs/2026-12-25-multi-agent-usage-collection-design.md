# 多 Agent 用量统一统计设计（Codex / Antigravity / Claude Code / dsh / Kimi Code）

**日期**：2026-12-25
**状态**：已实施（2026-12-25 Post-Implementation Sync Audit）

## 背景与目标

OpenClawUsage 原本仅统计 OpenClaw（`agents/main/agent/openclaw-agent.sqlite`）。本设计将本机运行的其他 5 个编码/桌面 Agent——**Codex**、**Antigravity**（含 Desktop 与 `agy` CLI）、**Claude Code**、**dsh（DeepSeek Harness）**、**Kimi Code**——纳入同一套增量缓存、定价重算、Web 仪表盘、MCP 工具、CLI 与 SSH 多机同步体系。

### 已确认产品决策

1. **自动探测并默认启用**：`autoDetect` 默认为 `true`，检测到本地数据目录即自动启用对应内置 Agent；范围严格限定为这 5 个外部 Agent + OpenClaw，不引入通用插件加载器。
2. **默认同步到 `claw` 汇总**：`syncIncludeExternalAgents` 默认为 `true`，本机出站快照默认包含已启用的外部 Agent 贡献并携带 `agent` 字段；接收端兼容缺失 `agent` 字段的旧快照（缺省 `'openclaw'`）；`'openclaw'` 贡献在出站快照中省略 `agent` 字段以保持字节级兼容。
3. **Claude Code 历史边界**：仅采集 `~/.claude/projects/**/*.jsonl` 精确逐请求记录，不导入 `~/.claude/stats-cache.json` 近似历史；文档提示用户可按需调大 Claude Code `cleanupPeriodDays`。
4. **Antigravity 早期 `.pb` 会话**：默认仅采集字段完整的 `.db`（Desktop 与 CLI）；提供可选开关 `options.includeTranscriptFallback`（默认 `false`）按需读取无 `.db` 会话的 `transcript.jsonl`。

## 架构概览

- **正交维度**：`source` 表达机器/实例（如 `local` / `mbp` / `claw`），`agent` 表达工具（`openclaw` / `codex` / `antigravity` / `claude-code` / `dsh` / `kimi-code`）。
- **独立增量缓存**：OpenClaw 继续使用 `cache/openclaw-usage/stats-v2.json`；5 个外部 Agent 各自独立维护 `cache/openclaw-usage/agents/<agentId>-v1.json` 与 `<agentId>-v1.lock`，仅保存价格无关的贡献映射、manifest 与 `revision`。
- **统一计费与合并**：`stats-service.js` 将本地 OpenClaw、已启用外部 Agent 与远端导入快照合并，统一通过 `pricing.js` v2 计算 API 等价估算成本；价格变更无需重扫会话即可实时重算。
- **零新增依赖**：仅使用 Node ≥ 24 内建模块（`node:sqlite`、`node:zlib` `zstdDecompressSync`、`fs`、`crypto` 等）。

## 内置 Agent 目录与解析口径

| Agent ID | 默认路径（环境变量覆盖） | 源格式 | Token 归一化 | 去重 / 归档 / 状态 |
| --- | --- | --- | --- | --- |
| `codex` | `~/.codex` (`OPENCLAW_USAGE_CODEX_DIR`) | `sessions/` 与 `archived_sessions/` 下的 `*.jsonl`、`*.jsonl.zst` | `input_tokens` **含缓存**：`cacheRead = cached_input_tokens`，`cacheWrite = cache_write_input_tokens`，`input = max(0, input_tokens - cacheRead - cacheWrite)`，`output = output_tokens` | 优先解析 `token_usage_record`；若文件无该事件则降级解析 `event_msg:token_count` 并按 `total_token_usage` 差分去重；`archived_sessions/` 为 `done` |
| `antigravity` | Desktop: `~/.gemini/antigravity` (`OPENCLAW_USAGE_ANTIGRAVITY_DIR`)<br>CLI: `~/.gemini/antigravity-cli` (`OPENCLAW_USAGE_ANTIGRAVITY_CLI_DIR`) | `conversations/*.db`（可选 `brain/<id>/.system_generated/logs/transcript.jsonl`） | 已互斥：`input = inputTokens`，`output = outputTokens`，`cacheRead = cacheReadTokens`，`cacheWrite = cacheWriteTokens` | 零依赖 protobuf 解码 `gen_metadata` 与 `steps.metadata` field 1 时间戳；manifest 同时记录 `.db` 与 `.db-wal` 的 size/mtimeMs |
| `claude-code` | `~/.claude` (`OPENCLAW_USAGE_CLAUDE_DIR`) | `projects/**/*.jsonl`（忽略 `.jsonl.record`） | 已互斥：`input = input_tokens`，`output = output_tokens`，`cacheRead = cache_read_input_tokens`，`cacheWrite = cache_creation_input_tokens` | 按 `message.id \|\| requestId \|\| uuid` 去重并取末条；模型名按首 `/` 拆为 `provider/model`（默认 `anthropic`） |
| `dsh` | `~/.dsh` (`OPENCLAW_USAGE_DSH_DIR`) | `sessions/*/*/session.v{3,4}.jsonl.zstd`（兼容未压缩 `.jsonl`） | 已互斥：`inputTokens` / `outputTokens` / `cacheReadTokens` / `cacheWriteTokens` | `assistant/message` 优先取 `data.message.source`，兜底 `request/header` 的 `data.header.config` |
| `kimi-code` | `~/.kimi-code` (`OPENCLAW_USAGE_KIMI_DIR`) | `sessions/*/*/agents/*/wire.jsonl` | 已互斥：`input = inputOther`，`output = output`，`cacheRead = inputCacheRead`，`cacheWrite = inputCacheCreation` | `main` 与 `agent-*` 独立记录各自 `agentId`，子会话 ID 为 `<sid>#<agentName>`；读 `state.json` 判定 `archived` |

## 配置文件与安全边界

路径：`$OPENCLAW_CONFIG_DIR/openclaw-usage-agents.json`（默认目录 `~/.openclaw`，目录 `0700`、文件 `0600`，原子写入）。

```json
{
  "version": 1,
  "autoDetect": true,
  "syncIncludeExternalAgents": true,
  "agents": {
    "codex": { "enabled": true, "label": "Codex" },
    "antigravity": { "enabled": true, "label": "Antigravity", "options": { "includeTranscriptFallback": false } },
    "claude-code": { "enabled": true, "label": "Claude Code" },
    "dsh": { "enabled": true, "label": "dsh" },
    "kimi-code": { "enabled": true, "label": "Kimi Code" }
  }
}
```

### 信任边界

- HTTP API 与 Web UI **严禁**接收任意文件系统路径字段（`dir` / `path` / `dirs` 等），仅允许修改 `autoDetect`、`syncIncludeExternalAgents` 以及内置 5 个 Agent 的 `enabled`、`label` 与 `antigravity.options.includeTranscriptFallback`。
- 环境变量 `OPENCLAW_USAGE_AGENTS_AUTO_DETECT=0` 在配置文件缺失时关闭自动探测与外部 Agent 默认启用，主要用于测试隔离。
- HTTP `GET /api/agents` 不返回宿主机绝对路径。

## 聚合、API、CLI 与 MCP

- **`GET /api/stats`**：保留既有顶层字段、`instance`、`sources`、`statsBySource`，新增：
  - `agents[]`：`{ id, label, kind: 'builtin'|'imported', enabled, detected, status, sessionCount, lastScannedAt }`
  - `statsByAgent`：`{ [agentId]: Stats }`
  - `statsBySourceAgent`：`{ [sourceId]: { [agentId]: Stats } }`（不相交分片，支撑任意 `Source × Agent` 精确切片）
- **HTTP 新增**：
  - `GET /api/agents`
  - `PUT /api/agents/settings`（经 `writeRequestGuard`）
  - `GET /api/refresh?agent=<id>&full=1`
- **CLI 新增**：
  - `openclaw-usage agents [--json]`
  - `openclaw-usage refresh [--agent <id>] [--full]`
- **MCP 扩展**：
  - 新增 `list_agent_sources`
  - `get_total_usage` / `get_usage_by_provider` / `get_usage_by_model` / `list_recent_sessions` / `refresh_stats_cache` 支持可选 `agent` 参数

## Web UI

- **Dashboard**：多 Agent（≥2）时显示 Agent 筛选下拉、`Agent 概览` 卡片（复用 `Source 概览` 视觉与键盘无障碍交互）与 Session 表 `Agent` 列；单 Agent 时隐藏相关元素保持简洁。
- **Settings**：新增「本地 Agent 数据源」设置卡片，支持逐个开关、改名、切换 Antigravity `.pb` 回退及切换 `syncIncludeExternalAgents`；若 `/api/agents` 不可用则降级隐藏，不破坏既有同步设置页。
- **i18n**：`src/locales/zh-CN.js` 与 `src/locales/en-US.js` 保持键集完全一致。

## SSH 同步兼容性

- `sync-snapshot.js` 的 contribution schema 增加可选字段 `agent`（需符合 `strictIdentifier`）；`'openclaw'` 或缺省不写出该字段。
- `getLocalContributionCache()` 在 `syncIncludeExternalAgents !== false` 时将启用的外部 Agent 贡献合并进本地快照（贡献键以 `${agentId}:` 前缀防碰撞）。
- 接收端 `stats-service.js` 自动从导入快照中发现 `contribution.agent`，即使接收端（如 `claw`）未安装某 Agent 也能正确展示和筛选。

## Post-Implementation Sync Audit（2026-12-25）

以下为实际实现与初始设计规格的核对与补充，以实际实现为后续维护事实源：

1. **Codex 超大 `.jsonl.zst` 流式解压**：本机真实数据冒烟测试发现存在解压后超过 V8 最大字符串长度（`0x1fffffe8`）的归档文件 `rollout-2026-04-22T01-24-00-019db112-010a-7c12-925f-e2a33a6d355d.jsonl.zst`。`collectors/codex-collector.js` 已改用 `createReadStream().pipe(createZstdDecompress())` + `readline` 逐行流式处理（零新增依赖），完整解析全部 481 个会话。
2. **Settings 加载兼容性**：为不破坏既有 `tests/unit/frontend/settings.test.js` 对 `loadSettingsData()` 严格只发 2 个请求（`/api/sync/config`、`/api/sync/status`）的契约，`/api/agents` 读取拆为 `loadAgentsSettingsData()`，由 `initSettings(fetchImpl, { includeAgents = false })` 控制；真实页面入口传 `{ includeAgents: true }`，且在 `/api/agents` 不可用时优雅降级隐藏 Agent 卡片。
3. **测试隔离**：`tests/setup.js` 在每个用例前默认注入 `OPENCLAW_USAGE_AGENTS_AUTO_DETECT='0'`，并保存/还原 6 个新增目录环境变量，确保既有测试不会误扫宿主机真实 Agent 目录。
4. **单 OpenClaw 形状兼容**：`stats-contribution.js` 的 `namespaceFileContributions` 与 `mergeFileContributions` 仅在 `contribution.agent` 存在时透传该字段；`sync-snapshot.js` 的 `mapContribution` 仅在 `agent !== 'openclaw'` 时写出 `agent` 字段，保证 OpenClaw-only 快照字节级兼容。
5. **本机实测基线（隔离临时 `OPENCLAW_CONFIG_DIR`）**：
   - `codex`：481 会话（30,698+ 请求，含流式大归档）
   - `antigravity`：660 会话（26,563 请求，3.66B tokens）
   - `claude-code`：7 会话（363 请求，83.2M tokens）
   - `dsh`：334 会话（39,790 请求，6.02B tokens）
   - `kimi-code`：203 会话（9,675 请求，1.14B tokens）
   - 合并外部快照：`2,053 / 10,000` contributions，`1.53 MiB / 10.00 MiB`，通过 `validateSourceSnapshot`。
   - 冷启动全量扫描约 24s，热缓存增量扫描 **0.28s**。
