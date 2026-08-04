import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { program } from "commander";

import { appConfig } from "@monkbrowse/config/app.config";
import { listPorts, mcpConfig } from "@monkbrowse/config/mcp.config";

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
    "--base-port <port>",
    "First WebSocket port (one per Chrome profile)",
    String(mcpConfig.basePort),
  )
  .option(
    "--ports <count>",
    "Number of consecutive profile ports to bind",
    String(mcpConfig.portCount),
  )
  .option(
    "--control-port <port>",
    "Owner-election port shared by all monkbrowse processes",
    String(mcpConfig.controlPort),
  )
  .action(async (opts: { basePort: string; ports: string; controlPort: string }) => {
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
    const basePort = intOption("--base-port", opts.basePort, 1, 65535);
    const portCount = intOption("--ports", opts.ports, 1, 100);
    const controlPort = intOption("--control-port", opts.controlPort, 1, 65535);
    const ports = listPorts({ basePort, portCount });
    if (ports.includes(controlPort)) {
      program.error(
        `--control-port ${controlPort} falls inside the profile port range ${ports[0]}-${ports[ports.length - 1]}; pick a port outside it.`,
      );
    }

    // Owner election: first process to bind the control port runs the real
    // server; every other process forwards its session's tool calls to it.
    const role = await createRole({
      ports,
      version: pkg.version,
      controlPort,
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
      `[monkbrowse] ready as ${role.mode().toUpperCase()} — ${ports.length} profile ports from :${basePort}`,
    );
  });

program.parse(process.argv);
