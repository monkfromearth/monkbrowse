import { afterAll, describe, expect, test } from "bun:test";

import { mcpConfig } from "@monkbrowse/config/mcp.config";
import { Peer, type PeerSocket } from "@monkbrowse/messaging";
import { HelloSchema } from "@monkbrowse/protocol";

// Real SERVER registry (pure — no `ws` dependency on this import path).
import { ConnectionRegistry } from "../../server/src/registry";
// Real EXTENSION constants (no literals drifting from the code under test).
import { KIND, TO } from "../lib/constants";

/**
 * The offscreen document's connection logic against a REAL WebSocket server
 * and the REAL registry: happy-path connect (assigned label/slug persisted),
 * server rejection surfacing as a status error (not a silent offline), the
 * legacy-0.2-server detection, status re-query, and recovery.
 *
 * The socket layer is Bun.serve (test-only glue) because `ws` belongs to
 * apps/server alone; everything that matters — registry semantics, the Peer
 * protocol, the offscreen module — is production code.
 */

const HOST = "127.0.0.1";
const PORT = 22400;
// The offscreen module dials mcpConfig.extensionPort. Point it at the test
// server BEFORE the module import below; config objects are plain (not
// frozen) precisely so tests can do this.
(mcpConfig as { extensionPort: number }).extensionPort = PORT;

/**
 * How the stub server answers a hello:
 * accept  — real registry adoption (the production path)
 * reject  — a canned ok:false (stands in for protocol mismatch / cap)
 * legacy  — a 0.2-shaped ack (assignedPort, no protocol)
 */
let helloMode: "accept" | "reject" | "legacy" = "accept";
const registry = new ConnectionRegistry(PORT, "test");

interface Rec {
  onMsg?: (d: string) => void;
  onClose?: () => void;
}
const conns = new Map<unknown, Rec>();
const server = Bun.serve({
  port: PORT,
  hostname: HOST,
  fetch(req, srv) {
    if (srv.upgrade(req)) return undefined;
    return new Response("websocket only", { status: 400 });
  },
  websocket: {
    open(ws) {
      const rec: Rec = {};
      conns.set(ws, rec);
      const socket: PeerSocket = {
        send: (d) => ws.send(d),
        close: () => ws.close(),
        onMessage: (cb) => {
          rec.onMsg = cb;
        },
        onClose: (cb) => {
          rec.onClose = cb;
        },
      };
      const peer: Peer = new Peer(socket, {
        onRequest: (type, payload) => {
          if (type !== "hello") throw new Error(`Unexpected request "${type}"`);
          if (helloMode === "reject") {
            return {
              ok: false,
              protocol: 1,
              serverVersion: "test",
              reason: "Profile cap reached (test rejection).",
            };
          }
          if (helloMode === "legacy") {
            return { ok: true, assignedPort: PORT, serverVersion: "0.2.1" };
          }
          return registry.handleHello(peer, HelloSchema.parse(payload));
        },
        onClose: () => registry.handleDisconnect(peer),
      });
    },
    message(ws, data) {
      conns.get(ws)?.onMsg?.(String(data));
    },
    close(ws) {
      conns.get(ws)?.onClose?.();
      conns.delete(ws);
    },
  },
});
afterAll(() => server.stop(true));

// --- chrome.runtime stub: just enough for the offscreen module ---
interface StatusReport {
  connected: boolean;
  error: string | null;
}
const statusReports: StatusReport[] = [];
const assignedReports: { label: string; slug: string }[] = [];
const offscreenListeners: ((msg: unknown) => void)[] = [];

(globalThis as unknown as { chrome: unknown }).chrome = {
  runtime: {
    sendMessage: async (m: { to?: string; kind?: string; [k: string]: unknown }) => {
      if (m?.to !== TO.bg) return undefined;
      if (m.kind === KIND.helloInfo) {
        return {
          ok: true,
          result: {
            hello: {
              protocol: 1,
              profileId: "me-uuid",
              label: "Me",
              extVersion: "0",
              tabs: [],
            },
          },
        };
      }
      if (m.kind === KIND.socketStatus) {
        statusReports.push({
          connected: Boolean(m.connected),
          error: (m.error as string | null) ?? null,
        });
        return { ok: true, result: { ok: true } };
      }
      if (m.kind === KIND.assigned) {
        assignedReports.push({
          label: String(m.label),
          slug: String(m.slug),
        });
        return { ok: true, result: { ok: true } };
      }
      return { ok: true, result: { tabId: 1 } };
    },
    onMessage: {
      addListener: (fn: (msg: unknown) => void) => offscreenListeners.push(fn),
    },
  },
};

function toOffscreen(kind: string): void {
  for (const fn of offscreenListeners) fn({ to: TO.offscreen, kind });
}

async function until(cond: () => boolean, what: string, ms = 4_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  if (!cond()) throw new Error(`Timed out waiting for ${what}`);
}

describe("offscreen connection lifecycle (real socket + real registry, one port)", () => {
  test("connects, reports connected:true, persists the assigned label + slug", async () => {
    await import("../entrypoints/offscreen/main"); // module boots + connects
    await until(() => statusReports.some((s) => s.connected), "initial connect");
    expect(registry.listConnected().length).toBe(1);
    expect(statusReports.at(-1)?.error).toBeNull();
    await until(() => assignedReports.length > 0, "assigned persistence");
    expect(assignedReports.at(-1)).toEqual({ label: "Me", slug: "me" });
  });

  test("a server rejection surfaces the reason (not a silent offline)", async () => {
    helloMode = "reject";
    statusReports.length = 0;
    toOffscreen(KIND.reconnect);
    await until(
      () => statusReports.some((s) => !s.connected && s.error != null),
      "rejection report",
    );
    const rejected = statusReports.find((s) => s.error != null)!;
    expect(rejected.error).toContain("cap");
  });

  test("a status query re-reports the offline state with the reason", async () => {
    statusReports.length = 0;
    toOffscreen(KIND.statusQuery);
    await until(() => statusReports.length > 0, "status re-report");
    expect(statusReports[0]?.connected).toBe(false);
    expect(statusReports[0]?.error).toContain("cap");
  });

  test("a legacy (0.2) server is detected and named as the fix", async () => {
    helloMode = "legacy";
    statusReports.length = 0;
    toOffscreen(KIND.reconnect);
    await until(
      () => statusReports.some((s) => s.error != null),
      "legacy-server report",
    );
    expect(statusReports.find((s) => s.error != null)!.error).toMatch(
      /[Uu]pdate the server/,
    );
  });

  test("recovers once the server behaves and a reconnect is asked", async () => {
    helloMode = "accept";
    statusReports.length = 0;
    toOffscreen(KIND.reconnect);
    await until(
      () => statusReports.some((s) => s.connected),
      "reconnect after recovery",
    );
    expect(registry.listConnected()[0]?.label).toBe("Me");
    expect(statusReports.at(-1)?.error).toBeNull();
  });
});
