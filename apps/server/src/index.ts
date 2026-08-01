import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { program } from "commander";

import { appConfig } from "@monkbrowse/config/app.config";
import { mcpConfig } from "@monkbrowse/config/mcp.config";

import { createRole } from "./control/role";
import { debugLog } from "./log";
import { createMcpServer } from "./mcp";
import pkg from "../package.json";

// A long-running MCP server must not die on a stray error from a tool call or a
// dropped socket. Log and keep serving; the AI sees a normal tool error instead.
process.on("uncaughtException", (err) => {
  debugLog("[monkbrowse] uncaught exception:", err);
});
process.on("unhandledRejection", (reason) => {
  debugLog("[monkbrowse] unhandled rejection:", reason);
});

function setupExitWatchdog(cleanup: () => Promise<void>): void {
  process.stdin.on("close", async () => {
    setTimeout(() => process.exit(0), 15_000);
    await cleanup();
    process.exit(0);
  });
}

program
  .name(appConfig.name)
  .version(pkg.version)
  .option(
    "--port <port>",
    "The one extension WebSocket port (every Chrome profile connects here)",
    String(mcpConfig.extensionPort),
  )
  .option(
    "--control-port <port>",
    "Owner-election port shared by all monkbrowse processes",
    String(mcpConfig.controlPort),
  )
  .option(
    "--allow-extension <id...>",
    "Extra extension id(s) admitted on the extension port (e.g. an unpacked dev build). The Web Store id is always allowed.",
    [] as string[],
  )
  .action(async (opts: { port: string; controlPort: string; allowExtension: string[] }) => {
    const intOption = (name: string, raw: string, min: number, max: number): number => {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < min || n > max) {
        // program.error prints to stderr and exits — stdout stays MCP-clean.
        program.error(
          `Invalid ${name} "${raw}": expected an integer from ${min} to ${max}.`,
        );
      }
      return n;
    };
    const extensionPort = intOption("--port", opts.port, 1, 65535);
    const controlPort = intOption("--control-port", opts.controlPort, 1, 65535);
    if (extensionPort === controlPort) {
      program.error(
        `--port and --control-port are both ${extensionPort}; they must differ.`,
      );
    }
    for (const id of opts.allowExtension) {
      if (!/^[a-p]{32}$/.test(id)) {
        program.error(
          `Invalid --allow-extension "${id}": a Chrome extension id is 32 letters a-p.`,
        );
      }
    }
    const allowedOrigins = new Set(
      [appConfig.webStoreExtensionId, ...opts.allowExtension].map(
        (id) => `chrome-extension://${id}`,
      ),
    );

    // Owner election: first process to bind the control port runs the real
    // server; every other process forwards its session's tool calls to it.
    const role = await createRole({
      version: pkg.version,
      controlPort,
      extensionPort,
      allowedOrigins,
    });

    const server = createMcpServer({
      name: appConfig.name,
      version: pkg.version,
      callTool: (name, args) => role.callTool(name, args),
    });

    setupExitWatchdog(async () => {
      await role.close();
      await server.close();
    });

    const transport = new StdioServerTransport();
    await server.connect(transport);
    debugLog(
      `[monkbrowse] ready as ${role.mode().toUpperCase()} — extension port :${extensionPort}`,
    );
  });

program.parse(process.argv);
