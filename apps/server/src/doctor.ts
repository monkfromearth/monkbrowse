/**
 * Connectivity check — `monkbrowse doctor`.
 *
 * Answers one question: why isn't my browser connected? It works in two modes,
 * chosen automatically, because the two failing situations are different:
 *
 * - **Nobody owns the extension port** (no AI app running). The doctor binds it
 *   itself and reports who connects — including, crucially, who is *refused*.
 * - **A monkbrowse server already owns it** (your AI app is running). Binding
 *   would be a fight the doctor should not pick, and quitting the AI app would
 *   destroy the very state worth inspecting. So it attaches to that server over
 *   the control port and reports what *it* sees, live.
 *
 * The refusal report is the point. An unpacked build has a path-derived
 * extension id that is not the Web Store id, so it is dropped before the
 * handshake — invisibly, because the server's stderr belongs to the AI app.
 * The doctor names the id and prints the exact flag that admits it.
 *
 * stdout is written here on purpose. `doctor` and the stdio MCP server are
 * mutually exclusive invocations of the binary, so no MCP transport exists in
 * this process to corrupt.
 */
import { createServer } from "node:net";

import { appConfig } from "@monkbrowse/config/app.config";
import { mcpConfig } from "@monkbrowse/config/mcp.config";
import type { RefusedOrigin } from "@monkbrowse/protocol";

import { openOwnerSession } from "./control/status-client";
import { type ProfileConnection, ConnectionRegistry } from "./registry";
import { type RefusalAdvice, RefusalLog, explainRefusals } from "./refusals";
import { startListeners } from "./ws-server";

export interface DoctorOptions {
  /** The extension port to listen on (or to diagnose, when it is taken). */
  port: number;
  /** The owner-election port, used to attach to a running server. */
  controlPort?: number;
  /** Interface to bind. Defaults to the configured loopback host. */
  host?: string;
  /** Exact `chrome-extension://<id>` Origins admitted. */
  allowedOrigins: ReadonlySet<string>;
  /** This build's version — the owner rejects a version mismatch. */
  version?: string;
  /** Read each profile's active shared tab once, to prove the round trip. */
  probe?: boolean;
  /** How often the connected set is re-checked. */
  pollIntervalMs?: number;
  /** Where the control token lives (test hook). */
  tokenPath?: string;
  /** Where the report goes. Injectable so tests can capture it. */
  write?: (line: string) => void;
}

export interface DoctorHandle {
  /** False when the doctor could not diagnose at all — the caller exits non-zero. */
  readonly ok: boolean;
  /** Which mode it ended up in, for tests and for the caller's messaging. */
  readonly mode: "listening" | "attached" | "failed";
  /** Stop polling and release everything. Idempotent. */
  stop(): void;
}

const DEFAULT_POLL_MS = 500;
/** The owner is polled over a socket, so it is asked less eagerly. */
const ATTACHED_POLL_MS = 1_500;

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

/** One profile line, in the shape both modes print. */
interface ProfileLine {
  profileId: string;
  slug: string;
  label: string;
  tabCount: number;
}

/**
 * Start the doctor. Resolves once it is listening — or has attached to the
 * running server, or has decided it can do neither. The returned handle keeps
 * reporting until {@link DoctorHandle.stop}.
 */
export async function runDoctor(opts: DoctorOptions): Promise<DoctorHandle> {
  const host = opts.host ?? mcpConfig.host;
  const port = opts.port;
  const controlPort = opts.controlPort ?? mcpConfig.controlPort;
  const out = opts.write ?? ((line: string) => console.log(line));
  const line = "─".repeat(62);
  const self = `${appConfig.name} doctor`;

  const header = (): void => {
    out(`\n${line}`);
    out(`  ${appConfig.name} doctor`);
  };

  /**
   * Print a changing set of profiles, but only when it changes, so an idle
   * doctor stays quiet. Shared by both modes.
   */
  const makeReporter = (
    onNewProfile?: (p: ProfileLine) => void,
  ): ((
    profiles: ProfileLine[],
    refused: readonly RefusedOrigin[],
    advice: RefusalAdvice,
  ) => void) => {
    // `null` (not "") so the first tick always reports — an empty set joins to
    // "", and starting there would swallow the "waiting…" line and look frozen.
    let signature: string | null = null;
    let refusalSignature = "";
    const seen = new Set<string>();
    return (profiles, refused, advice) => {
      const next = profiles
        .map((p) => `${p.slug}:${p.label}:${p.tabCount}`)
        .join("|");
      const nextRefusals = refused
        .map((r) => `${r.origin ?? ""}:${r.count}`)
        .join("|");
      if (next === signature && nextRefusals === refusalSignature) return;
      const profilesChanged = next !== signature;
      const refusalsChanged = nextRefusals !== refusalSignature;
      signature = next;
      refusalSignature = nextRefusals;
      const now = new Date().toLocaleTimeString();

      if (profilesChanged) {
        if (profiles.length === 0) {
          out(`  [${now}] no Chrome profile is connected.`);
        } else {
          out(`  [${now}] connected profiles:`);
          for (const p of profiles) {
            out(`      ✓ ${p.label}  ·  profile "${p.slug}"  ·  ${p.tabCount} tabs`);
            if (onNewProfile && !seen.has(p.profileId)) {
              seen.add(p.profileId);
              onNewProfile(p);
            }
          }
        }
      }
      if (refusalsChanged) {
        for (const l of explainRefusals(refused, advice)) out(l);
      }
    };
  };

  // --- mode 2: a monkbrowse server already owns the port ---------------------

  const attach = async (): Promise<DoctorHandle | null> => {
    const res = await openOwnerSession({
      host,
      controlPort,
      version: opts.version ?? "0.0.0",
      tokenPath: opts.tokenPath,
    });
    if (!res.ok) {
      header();
      out(`  Port ${host}:${port} is held by another process, and the doctor`);
      out("  could not ask it what is going on:");
      out("");
      out(`    ${res.reason}`);
      out(`${line}\n`);
      return { ok: false, mode: "failed", stop: () => {} };
    }

    const { session, first } = res;
    header();
    out(
      `  Attached to the running monkbrowse server (pid ${first.pid}, v${first.version}).`,
    );
    out(`  It owns the extension port ${host}:${first.extensionPort} — no need to quit your AI app.`);
    if (!first.extensionPortBound) {
      out("");
      out(
        `  ⚠ That server does NOT hold the extension port either — a third process has it.`,
      );
      out(
        `    Find it with: lsof -nP -iTCP:${first.extensionPort} -sTCP:LISTEN`,
      );
    }
    out("  Allowed extension ids:");
    for (const o of first.allowedOrigins) out(`      ${o}`);
    out("  Ctrl-C to stop watching.");
    out(`${line}\n`);

    // The advice must name the AI app's config, not the doctor: admitting the
    // extension here would do nothing — the server doing the refusing is the
    // one that needs the flag.
    const advice: RefusalAdvice = {
      command: appConfig.name,
      target: "mcp-config",
    };
    const report = makeReporter();
    const tick = async (): Promise<void> => {
      try {
        const s = await session.status();
        report(s.profiles, s.refusedOrigins, advice);
      } catch {
        out("  The monkbrowse server went away (your AI app probably exited).");
        out(`  Re-run "${self}" to take the port and test the extension directly.`);
        stop();
      }
    };
    void tick();
    const timer = setInterval(
      () => void tick(),
      opts.pollIntervalMs ?? ATTACHED_POLL_MS,
    );

    let stopped = false;
    function stop(): void {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      session.close();
    }
    return { ok: true, mode: "attached", stop };
  };

  // --- decide which mode -----------------------------------------------------

  const preflight = await bindError(host, port);
  if (preflight === "EADDRINUSE") {
    const attached = await attach();
    if (attached) return attached;
  } else if (preflight) {
    header();
    out(`  Cannot listen on ${host}:${port} — ${preflight}.`);
    out("");
    out("  The port could not be bound at all (a permission or address problem,");
    out("  not a rival server). Try a different --port.");
    out(`${line}\n`);
    return { ok: false, mode: "failed", stop: () => {} };
  }

  // --- mode 1: the doctor owns the port --------------------------------------

  const registry = new ConnectionRegistry(port, opts.version ?? "doctor");
  const refusals = new RefusalLog();
  const listeners = await startListeners(
    registry,
    port,
    host,
    opts.allowedOrigins,
    undefined,
    (origin) => refusals.record(origin),
  );
  // Lost a race between the preflight bind and the real one — someone started
  // a server in between. Try to attach to it rather than reporting failure.
  if (!listeners.server) {
    listeners.close();
    const attached = await attach();
    if (attached) return attached;
    return { ok: false, mode: "failed", stop: () => {} };
  }

  const probeTab = (conn: ProfileConnection): void => {
    void (async () => {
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
    })();
  };

  header();
  out(`  Listening on ${host}:${port} (nothing else was holding it).`);
  out("  Allowed extension ids:");
  for (const o of opts.allowedOrigins) out(`      ${o}`);
  out("");
  out("  1. Load the extension in Chrome (chrome://extensions).");
  out("  2. Open its popup — it connects on its own.");
  out("  3. Watch below. Ctrl-C to stop.");
  if (opts.probe) {
    out("  (probe mode: will read each profile's active shared tab)");
  }
  out(`${line}\n`);

  const byProfileId = new Map<string, ProfileConnection>();
  const report = makeReporter(
    opts.probe
      ? (p) => {
          const conn = byProfileId.get(p.profileId);
          if (conn) probeTab(conn);
        }
      : undefined,
  );
  const timer = setInterval(() => {
    const conns = registry.listConnected();
    byProfileId.clear();
    for (const c of conns) byProfileId.set(c.profileId, c);
    report(
      conns.map((c) => ({
        profileId: c.profileId,
        slug: c.slug,
        label: c.label,
        tabCount: c.tabs.size,
      })),
      refusals.list(),
      { command: self, target: "doctor" },
    );
  }, opts.pollIntervalMs ?? DEFAULT_POLL_MS);

  let stopped = false;
  return {
    ok: true,
    mode: "listening",
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      listeners.close();
      registry.closeAll();
    },
  };
}
