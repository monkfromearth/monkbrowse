import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { program } from "commander";

import { appConfig } from "@monkbrowse/config/app.config";
import { mcpConfig } from "@monkbrowse/config/mcp.config";

import {
  buildAllowedOrigins,
  parsePortOption,
  validateExtensionIds,
} from "./cli-options";
import { createRole } from "./control/role";
import { runDoctor } from "./doctor";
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

/** Parse a port option, or exit via stderr so stdout stays MCP-clean. */
function portOrExit(flag: string, raw: string): number {
  const parsed = parsePortOption(flag, raw);
  if ("error" in parsed) program.error(parsed.error);
  return parsed.port;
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
    const extensionPort = portOrExit("--port", opts.port);
    const controlPort = portOrExit("--control-port", opts.controlPort);
    if (extensionPort === controlPort) {
      program.error(
        `--port and --control-port are both ${extensionPort}; they must differ.`,
      );
    }
    const idError = validateExtensionIds(opts.allowExtension);
    if (idError) program.error(idError);
    const allowedOrigins = buildAllowedOrigins(opts.allowExtension);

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

// `doctor` never speaks MCP. If nothing holds the extension port it binds it
// and reports who connects (and who is refused); if a monkbrowse server already
// owns it, it attaches over the control port and reports what that server sees.
// Either way you do not have to quit your AI app.
program
  .command("doctor")
  .description(
    "Connectivity check: report which Chrome profiles connect, and why any are refused",
  )
  .option(
    "--probe",
    "Also read each profile's active shared tab once, to prove the full round trip",
  )
  // --port and --allow-extension belong to the root command, so commander does
  // not list them here. Spell them out or `doctor --help` looks like it takes
  // neither.
  .addHelpText(
    "after",
    `
Also accepted (from the root command):
  --port <port>              The extension WebSocket port (default: "${mcpConfig.extensionPort}")
  --control-port <port>      Where a running server is reached (default: "${mcpConfig.controlPort}")
  --allow-extension <id...>  Extra extension id(s) admitted, e.g. an unpacked build

Example:
  ${appConfig.name} doctor --probe --allow-extension abcdefghijklmnopabcdefghijklmnop`,
  )
  .action(
    async (opts: { probe?: boolean }) => {
      // `--port`, `--control-port` and `--allow-extension` are declared on the
      // root command and mean the same thing here. Redeclaring them on the
      // subcommand would shadow the root's parsing and keep the default.
      const root = program.opts<{
        port: string;
        controlPort: string;
        allowExtension: string[];
      }>();
      const port = portOrExit("--port", root.port);
      const controlPort = portOrExit("--control-port", root.controlPort);
      const idError = validateExtensionIds(root.allowExtension);
      if (idError) program.error(idError);

      const handle = await runDoctor({
        port,
        controlPort,
        version: pkg.version,
        allowedOrigins: buildAllowedOrigins(root.allowExtension),
        probe: opts.probe === true,
      });
      if (!handle.ok) {
        process.exit(1);
      }
      process.on("SIGINT", () => {
        handle.stop();
        process.exit(0);
      });
    },
  );

// parseAsync, not parse: both actions are async, and `parse` drops a rejected
// action promise — a server or doctor that failed to start would exit 0.
program.parseAsync(process.argv).catch((err: unknown) => {
  debugLog("[monkbrowse] failed to start:", err);
  process.exit(1);
});
