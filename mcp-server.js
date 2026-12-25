import { Server } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import {
  getStats,
  getPricingConfig,
  updatePricingConfig,
  refreshStatsCache,
} from "./stats-service.js";

/**
 * 创建一个配置完成的 MCP Server 实例（不连接 stdio）。
 * 返回的实例带有 `__handlers = { listTools, callTool }`，
 * 这是为测试开的“逃生门”：MCP SDK 未暴露已注册 handler 的公共 API，
 * 因此直接挂在实例上以便单元/集成测试绕过 stdio 传输直接调用。
 */
export function createMcpServer() {
  const server = new Server(
    {
      name: "openclaw-usage-stats",
      version: "1.0.0",
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  const selectAgentData = (data, agentId) => {
    if (!agentId || agentId === 'all') return data;
    if (data.statsByAgent && Object.hasOwn(data.statsByAgent, agentId)) {
      return data.statsByAgent[agentId];
    }
    return null;
  };

  const listToolsHandler = async () => ({
    tools: [
      {
        name: "list_agent_sources",
        description: "列出当前已纳入统计的 Agent 来源及状态（OpenClaw / Codex / Antigravity / Claude Code / dsh / Kimi Code 等） / List active agent sources and their status (OpenClaw, Codex, Antigravity, Claude Code, dsh, Kimi Code, etc.).",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "get_total_usage",
        description: "获取总体 Token 用量与费用汇总，可按 agent 筛选 / Get overall token usage and cost summary, optionally filtered by agent.",
        inputSchema: {
          type: "object",
          properties: {
            agent: { type: "string", description: "Optional agent ID filter (e.g. openclaw, codex, antigravity, claude-code, dsh, kimi-code)" },
          },
        },
      },
      {
        name: "get_usage_by_provider",
        description: "按 LLM 提供商查看用量与费用明细，可按 agent 筛选 / Get usage and cost breakdown by LLM provider, optionally filtered by agent.",
        inputSchema: {
          type: "object",
          properties: {
            agent: { type: "string", description: "Optional agent ID filter (e.g. openclaw, codex, antigravity, claude-code, dsh, kimi-code)" },
          },
        },
      },
      {
        name: "get_usage_by_model",
        description: "按具体模型查看用量与费用明细，可按 agent 筛选 / Get usage and cost breakdown by specific models, optionally filtered by agent.",
        inputSchema: {
          type: "object",
          properties: {
            agent: { type: "string", description: "Optional agent ID filter (e.g. openclaw, codex, antigravity, claude-code, dsh, kimi-code)" },
          },
        },
      },
      {
        name: "list_recent_sessions",
        description: "列出最近会话及其用量统计，可按 agent 筛选 / List the most recent sessions with usage statistics, optionally filtered by agent.",
        inputSchema: {
          type: "object",
          properties: {
            limit: { type: "number", description: "Number of sessions to return", default: 10 },
            agent: { type: "string", description: "Optional agent ID filter (e.g. openclaw, codex, antigravity, claude-code, dsh, kimi-code)" },
          },
        },
      },
      {
        name: "get_session_stats",
        description: "获取指定会话 ID 的详细用量统计 / Get detailed usage statistics for a specific session ID (usually UUID).",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string", description: "The UUID of the session" },
          },
          required: ["sessionId"],
        },
      },
      {
        name: "get_pricing_config",
        description: "读取当前价格配置 / Get current pricing configuration.",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "update_pricing_config",
        description: "更新价格配置并失效缓存；可选 baseRevision 启用乐观锁，冲突时返回 isError 与 { code, current } / Update pricing configuration and invalidate cached stats; optional baseRevision enables optimistic locking — conflicts return isError with { code, current }.",
        inputSchema: {
          type: "object",
          properties: {
            config: {
              type: "object",
              description: "完整价格配置对象 / Full pricing configuration object",
            },
            baseRevision: {
              type: "number",
              description: "Optimistic-lock revision from get_pricing_config / 来自 get_pricing_config 的乐观锁 revision",
            },
          },
          required: ["config"],
        },
      },
      {
        name: "refresh_stats_cache",
        description: "主动刷新统计缓存；默认增量检查并只解析变化会话，可选 agent 指定单个来源 / Refresh stats cache; default incremental (changed sessions only), use full:true for full rebuild, optional agent targets one source.",
        inputSchema: {
          type: "object",
          properties: {
            full: {
              type: "boolean",
              description: "If true, ignore per-session cache and re-read all sessions",
              default: false,
            },
            agent: {
              type: "string",
              description: "Optional agent ID to refresh (e.g. openclaw, codex, antigravity, claude-code, dsh, kimi-code)",
            },
          },
        },
      },
    ],
  });

  const callToolHandler = async (request) => {
    const { name, arguments: args } = request.params;

    try {
      switch (name) {
        case "list_agent_sources": {
          const data = await getStats({ waitForRefresh: true });
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(data.agents || [], null, 2),
              },
            ],
          };
        }

        case "get_total_usage": {
          const data = await getStats({ waitForRefresh: true });
          const scoped = selectAgentData(data, args?.agent);
          if (!scoped) {
            return {
              content: [{ type: "text", text: `Agent ${args.agent} not found.` }],
              isError: true,
            };
          }
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(scoped.summary, null, 2),
              },
            ],
          };
        }

        case "get_usage_by_provider": {
          const data = await getStats({ waitForRefresh: true });
          const scoped = selectAgentData(data, args?.agent);
          if (!scoped) {
            return {
              content: [{ type: "text", text: `Agent ${args.agent} not found.` }],
              isError: true,
            };
          }
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(scoped.byProvider, null, 2),
              },
            ],
          };
        }

        case "get_usage_by_model": {
          const data = await getStats({ waitForRefresh: true });
          const scoped = selectAgentData(data, args?.agent);
          if (!scoped) {
            return {
              content: [{ type: "text", text: `Agent ${args.agent} not found.` }],
              isError: true,
            };
          }
          const sortedModels = Object.values(scoped.byModel)
            .sort((a, b) => b.totalTokens - a.totalTokens);
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(sortedModels, null, 2),
              },
            ],
          };
        }

        case "list_recent_sessions": {
          const data = await getStats({ waitForRefresh: true });
          const scoped = selectAgentData(data, args?.agent);
          if (!scoped) {
            return {
              content: [{ type: "text", text: `Agent ${args.agent} not found.` }],
              isError: true,
            };
          }
          const limit = args?.limit || 10;
          const recent = scoped.sessions.slice(0, limit).map(s => ({
            id: s.id,
            ...(s.agent ? { agent: s.agent } : {}),
            status: s.status,
            providers: s.providers,
            models: s.models,
            totalTokens: s.totalTokens,
            totalCost: s.totalCost,
            lastActive: s.lastTimestamp,
          }));
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(recent, null, 2),
              },
            ],
          };
        }

        case "get_session_stats": {
          const data = await getStats({ waitForRefresh: true });
          const { sessionId } = args;
          let session = data.sessions.find(s => s.id === sessionId);
          let legacyRawLookup = false;
          if (!session && typeof sessionId === 'string' && !sessionId.includes(':')) {
            // Preserve the pre-sync single-source UUID contract. A raw ID is
            // accepted only when exactly one source-qualified session matches;
            // collisions across sources fail closed instead of guessing.
            const matches = data.sessions.filter((candidate) =>
              candidate.id.endsWith(`:${sessionId}`)
            );
            if (matches.length === 1) {
              session = matches[0];
              legacyRawLookup = data.sources?.length === 1;
            }
          }
          if (!session) {
            return {
              content: [{ type: "text", text: `Session with ID ${sessionId} not found.` }],
              isError: true,
            };
          }
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  legacyRawLookup ? { ...session, id: sessionId } : session,
                  null,
                  2
                ),
              },
            ],
          };
        }
        case "get_pricing_config": {
          const config = await getPricingConfig();
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(config, null, 2),
              },
            ],
          };
        }
        case "update_pricing_config": {
          try {
            const result = await updatePricingConfig(args.config, { baseRevision: args.baseRevision });
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(result, null, 2),
                },
              ],
            };
          } catch (error) {
            if (error.code === "PRICING_REVISION_CONFLICT") {
              return {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({ code: error.code, current: error.current }, null, 2),
                  },
                ],
                isError: true,
              };
            }
            throw error;
          }
        }
        case "refresh_stats_cache": {
          const result = await refreshStatsCache({
            full: args?.full === true,
            agent: typeof args?.agent === "string" ? args.agent : null,
          });
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(result, null, 2),
              },
            ],
          };
        }

        default:
          throw new Error(`Tool not found: ${name}`);
      }
    } catch (error) {
      return {
        content: [{ type: "text", text: `Error: ${error.message}` }],
        isError: true,
      };
    }
  };

  server.setRequestHandler("tools/list", listToolsHandler);
  server.setRequestHandler("tools/call", callToolHandler);

  server.__handlers = { listTools: listToolsHandler, callTool: callToolHandler };
  return server;
}

async function main() {
  serveStdio(createMcpServer, {
    legacy: "serve",
    onerror: (error) => console.error("MCP transport error:", error.message),
  });
  console.error("OpenClaw Usage MCP server running on stdio");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error("Fatal error in MCP server:", error);
    process.exit(1);
  });
}
