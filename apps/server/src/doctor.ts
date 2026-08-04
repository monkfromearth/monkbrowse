/**
 * Connectivity check. Runs the real server networking (same code the MCP server
 * uses) but instead of speaking MCP, it just prints when Chrome profiles connect
 * so you can confirm the extension half works before wiring an MCP client.
 *
 *   bun run --cwd apps/server doctor [--probe] [--allow-extension <id> ...]
 *
 * Unpacked/dev builds have path-derived ids — pass them with --allow-extension
 * exactly like the server binary.
 */
import { appConfig } from "@monkbrowse/config/app.config";
import { mcpConfig } from "@monkbrowse/config/mcp.config";

import type { ProfileConnection } from "./registry";
import { ConnectionRegistry } from "./registry";
import { startListeners } from "./ws-server";

/** With --probe, read each profile's active tab once to prove the round-trip. */
const PROBE = process.argv.includes("--probe");

/** Every value following an --allow-extension flag. */
const extraIds = process.argv.flatMap((arg, i) =>
  arg === "--allow-extension" && process.argv[i + 1]
    ? [process.argv[i + 1]!]
    : [],
);
const allowedOrigins = new Set(
  [appConfig.webStoreExtensionId, ...extraIds].map(
    (id) => `chrome-extension://${id}`,
  ),
);

const port = mcpConfig.extensionPort;
const registry = new ConnectionRegistry(port, "doctor");
await startListeners(registry, port, mcpConfig.host, allowedOrigins);

const probed = new Set<string>();
async function probeTab(conn: ProfileConnection): Promise<void> {
  try {
    const snap = await registry.send(conn, "browser_snapshot", {});
    const refs = (snap.snapshot.match(/\[ref=/g) ?? []).length;
    console.log(
      `      ↳ read active tab: "${snap.title}" (${snap.url}) — ${refs} elements found`,
    );
  } catch (err) {
    console.log(
      `      ↳ could not read active tab: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

const line = "─".repeat(48);
console.log(`\n${line}`);
console.log("  monkbrowse doctor");
console.log(`  Listening on ${mcpConfig.host}:${port}`);
console.log("  1. Load the extension in Chrome (chrome://extensions).");
console.log("     (Unpacked build? Re-run with --allow-extension <its id>.)");
console.log("  2. Open its popup — it connects on its own.");
console.log("  3. Watch below. Ctrl-C to stop.");
if (PROBE) {
  console.log("  (probe mode: will read each profile's active shared tab)");
}
console.log(`${line}\n`);

let signature = "";
setInterval(() => {
  const conns = registry.listConnected();
  const next = conns
    .map((c) => `${c.slug}:${c.label}:${c.tabs.size}`)
    .join("|");
  if (next === signature) return;
  signature = next;
  const now = new Date().toLocaleTimeString();
  if (conns.length === 0) {
    console.log(`  [${now}] waiting for a Chrome profile to connect…`);
    return;
  }
  console.log(`  [${now}] connected profiles:`);
  for (const c of conns) {
    console.log(
      `      ✓ ${c.label}  ·  profile "${c.slug}"  ·  ${c.tabs.size} tabs`,
    );
    if (PROBE && !probed.has(c.profileId)) {
      probed.add(c.profileId);
      void probeTab(c);
    }
  }
}, 500);
