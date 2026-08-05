/**
 * Connectivity check — `monkbrowse doctor`.
 *
 * Runs the real server networking (the same listener, registry and handshake
 * the MCP server uses) but speaks no MCP at all: it just prints which Chrome
 * profiles connect, so you can tell the browser half from the AI half when
 * something does not work. With `--probe` it also reads each new profile's
 * active shared tab once, which proves the whole round trip (server → offscreen
 * socket → service worker → content script → DOM).
 *
 * stdout is written here on purpose. `doctor` and the stdio MCP server are
 * mutually exclusive invocations of the binary, so no MCP transport exists in
 * this process to corrupt.
 */
import { createServer } from "node:net";

import { mcpConfig } from "@monkbrowse/config/mcp.config";

import type { ProfileConnection } from "./registry";
import { ConnectionRegistry } from "./registry";
import { startListeners } from "./ws-server";

export interface DoctorOptions {
  /** The extension port to listen on. */
  port: number;
  /** Interface to bind. Defaults to the configured loopback host. */
  host?: string;
  /** Exact `chrome-extension://<id>` Origins admitted. */
  allowedOrigins: ReadonlySet<string>;
  /** Read each profile's active shared tab once, to prove the round trip. */
  probe?: boolean;
  /** How often the connected set is re-checked. */
  pollIntervalMs?: number;
  /** Where the report goes. Injectable so tests can capture it. */
  write?: (line: string) => void;
}

export interface DoctorHandle {
  /** False when the port was already held — the caller should exit non-zero. */
  readonly ok: boolean;
  /** Stop polling and release the port. Idempotent. */
  stop(): void;
}

const DEFAULT_POLL_MS = 500;

/**
 * Try to bind host:port. Resolves null when it is free, otherwise the errno
 * ("EADDRINUSE", "EACCES", …) — a busy port and an unusable one need different
 * advice, so the code is kept rather than flattened to a boolean.
 */
function bindError(host: string, port: number): Promise<string | null> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", (err: NodeJS.ErrnoException) =>
      resolve(err.code ?? err.message),
    );
    probe.once("listening", () => probe.close(() => resolve(null)));
    probe.listen(port, host);
  });
}

/**
 * Start the doctor. Resolves as soon as it is listening (or has decided it
 * cannot listen); the returned handle keeps polling until {@link DoctorHandle.stop}.
 */
export async function runDoctor(opts: DoctorOptions): Promise<DoctorHandle> {
  const host = opts.host ?? mcpConfig.host;
  const port = opts.port;
  const out = opts.write ?? ((line: string) => console.log(line));
  const line = "─".repeat(48);

  const cannotBind = (code: string): DoctorHandle => {
    out(`\n${line}`);
    out("  monkbrowse doctor");
    if (code === "EADDRINUSE") {
      out(`  Port ${host}:${port} is already in use.`);
      out("");
      out("  Something else is holding the extension port — almost always a");
      out("  monkbrowse server your AI app started. Quit that app (or stop the");
      out("  server) and run the doctor again; only one can hold the port.");
    } else {
      out(`  Cannot listen on ${host}:${port} — ${code}.`);
      out("");
      out("  The port could not be bound at all (a permission or address");
      out("  problem, not a rival server). Try a different --port.");
    }
    out(`${line}\n`);
    return { ok: false, stop: () => {} };
  };

  const preflight = await bindError(host, port);
  if (preflight) return cannotBind(preflight);

  const registry = new ConnectionRegistry(port, "doctor");
  const listeners = await startListeners(
    registry,
    port,
    host,
    opts.allowedOrigins,
  );
  // Lost a race between the preflight bind and the real one.
  if (!listeners.server) {
    listeners.close();
    return cannotBind("EADDRINUSE");
  }

  const probed = new Set<string>();
  const probeTab = async (conn: ProfileConnection): Promise<void> => {
    try {
      const snap = await registry.send(conn, "browser_snapshot", {});
      const refs = (snap.snapshot.match(/\[ref=/g) ?? []).length;
      out(
        `      ↳ read active tab: "${snap.title}" (${snap.url}) — ${refs} elements found`,
      );
    } catch (err) {
      out(
        `      ↳ could not read active tab: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  out(`\n${line}`);
  out("  monkbrowse doctor");
  out(`  Listening on ${host}:${port}`);
  out("  1. Load the extension in Chrome (chrome://extensions).");
  out("     (Unpacked build? Re-run with --allow-extension <its id>.)");
  out("  2. Open its popup — it connects on its own.");
  out("  3. Watch below. Ctrl-C to stop.");
  if (opts.probe) {
    out("  (probe mode: will read each profile's active shared tab)");
  }
  out(`${line}\n`);

  // Only changes are printed, so an idle doctor stays quiet. `null` (not "")
  // so the first tick always reports — an empty set joins to "", and starting
  // there would swallow the "waiting…" line and look frozen.
  let signature: string | null = null;
  const timer = setInterval(() => {
    const conns = registry.listConnected();
    const next = conns.map((c) => `${c.slug}:${c.label}:${c.tabs.size}`).join("|");
    if (next === signature) return;
    signature = next;
    const now = new Date().toLocaleTimeString();
    if (conns.length === 0) {
      out(`  [${now}] waiting for a Chrome profile to connect…`);
      return;
    }
    out(`  [${now}] connected profiles:`);
    for (const c of conns) {
      out(`      ✓ ${c.label}  ·  profile "${c.slug}"  ·  ${c.tabs.size} tabs`);
      if (opts.probe && !probed.has(c.profileId)) {
        probed.add(c.profileId);
        void probeTab(c);
      }
    }
  }, opts.pollIntervalMs ?? DEFAULT_POLL_MS);

  let stopped = false;
  return {
    ok: true,
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      listeners.close();
      registry.closeAll();
    },
  };
}
