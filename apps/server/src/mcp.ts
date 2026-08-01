import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { ALL_TOOLS } from "@monkbrowse/protocol";
import { toolInputSchema } from "@monkbrowse/protocol/json-schema";

import type { ToolResult } from "./tools";

/**
 * The stdio-facing MCP server. Tool execution is delegated to `callTool` —
 * the role decides whether that runs locally (owner) or is forwarded to the
 * owning process (forwarder). `callTool` must never throw; it returns
 * `{ isError: true }` results instead.
 */
export function createMcpServer(options: {
  name: string;
  version: string;
  callTool: (name: string, args: Record<string, unknown>) => Promise<ToolResult>;
}): Server {
  const { name, version, callTool } = options;

  const server = new Server(
    { name, version },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: ALL_TOOLS.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: toolInputSchema(tool),
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    callTool(request.params.name, request.params.arguments ?? {}),
  );

  return server;
}
