import { afterAll, describe, expect, test } from "bun:test";

import { Peer, type PeerSocket } from "@monkbrowse/messaging";
import { HelloSchema } from "@monkbrowse/protocol";

// Real SERVER registry (pure — no `ws` dependency on this import path).
import { ConnectionRegistry } from "../../server/src/registry";
// Real EXTENSION constants (no literals drifting from the code under test).
import { KIND, TO } from "../lib/constants";

/**
 * The offscreen document's connection logic against a REAL WebSocket server
 * and the REAL registry: happy-path connect, the bug-#1 rejection path
 * ("port already in use" must surface as a status error, not a silent
 * offline), status re-query, and recovery once the rival goes away.
 *
 * The socket layer is Bun.serve (test-only glue) because `ws` belongs to
 * apps/server alone; everything that matters — registry semantics, the Peer
 * protocol, the offscreen module — is production code.
 */

const HOST = "127.0.0.1";
const PORT_A = 22400;
const PORT_B = 22401;

function startServer(port: number): {
  registry: ConnectionRegistry;
  stop(): void;
} {
  const registry = new ConnectionRegistry([port], "test");
  interface Rec {
    onMsg?: (d: string) => void;
    onClose?: () => void;
  }
  const conns = new Map<unknown, Rec>();
  const server = Bun.serve({
    port,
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
            if (type === "hello") {
              return registry.handleHello(port, peer, HelloSchema.parse(payload));
            }
            throw new Error(`Unexpected request "${type}"`);
          },
          onClose: () => registry.handleDisconnect(port, peer),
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
  return { registry, stop: () => server.stop(true) };
}

/** A rival extension install: browser-style WebSocket + Peer, real hello. */
async function connectRival(port: number, profileId: string): Promise<Peer> {
  const ws = new WebSocket(`ws://${HOST}:${port}`);
  const socket: PeerSocket = {
    send: (d) => ws.send(d),
    close: () => ws.close(),
    onMessage: (cb) =>
      ws.addEventListener("message", (e) => {
        if (typeof e.data === "string") cb(e.data);
      }),
    onClose: (cb) => ws.addEventListener("close", () => cb()),
  };
  const peer = new Peer(socket);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("rival connect failed")));
  });
  const ack = (await peer.request(
    "hello",
    { profileId, label: "Rival", extVersion: "0", tabs: [] },
    { timeoutMs: 3000 },
  )) as { ok: boolean };
  expect(ack.ok).toBe(true);
  return peer;
}

// --- chrome.runtime stub: just enough for the offscreen module ---
interface StatusReport {
  connected: boolean;
  error: string | null;
}
const statusReports: StatusReport[] = [];
let assignedPort = PORT_A;
const offscreenListeners: ((msg: unknown) => void)[] = [];

(globalThis as unknown as { chrome: unknown }).chrome = {
  runtime: {
    sendMessage: async (m: { to?: string; kind?: string; [k: string]: unknown }) => {
      if (m?.to !== TO.bg) return undefined;
      if (m.kind === KIND.helloInfo) {
        return {
          ok: true,
          result: {
            hello: { profileId: "me", label: "Me", extVersion: "0", tabs: [] },
            assignedPort,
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

const serverA = startServer(PORT_A);
const serverB = startServer(PORT_B);
afterAll(() => {
  serverA.stop();
  serverB.stop();
});

describe("offscreen connection lifecycle (real sockets + real registry)", () => {
  test("connects and reports connected:true", async () => {
    await import("../entrypoints/offscreen/main"); // module boots + connects
    await until(
      () => statusReports.some((s) => s.connected),
      "initial connect",
    );
    expect(serverA.registry.listConnected().length).toBe(1);
    expect(statusReports.at(-1)?.error).toBeNull();
  });

  test("a rival on the target port surfaces the rejection reason (bug #1)", async () => {
    await connectRival(PORT_B, "rival-profile");
    statusReports.length = 0;
    assignedPort = PORT_B; // user re-points at the contested port
    toOffscreen(KIND.reconnect);
    await until(
      () => statusReports.some((s) => !s.connected && s.error != null),
      "rejection report",
    );
    const rejected = statusReports.find((s) => s.error != null)!;
    expect(rejected.error).toContain("already in use");
    // The rival keeps its slot — no eviction.
    expect(serverB.registry.listConnected()[0]?.label).toBe("Rival");
  });

  test("a status query re-reports the offline state with the reason", async () => {
    statusReports.length = 0;
    toOffscreen(KIND.statusQuery);
    await until(() => statusReports.length > 0, "status re-report");
    expect(statusReports[0]?.connected).toBe(false);
    expect(statusReports[0]?.error).toContain("already in use");
  });

  test("recovers once the rival disconnects and a reconnect is asked", async () => {
    serverB.registry.closeAll(); // the rival install goes away
    await until(
      () => serverB.registry.listConnected().length === 0,
      "rival gone",
    );
    statusReports.length = 0;
    toOffscreen(KIND.reconnect);
    await until(
      () => statusReports.some((s) => s.connected),
      "reconnect after rival left",
    );
    expect(serverB.registry.listConnected()[0]?.label).toBe("Me");
    expect(statusReports.at(-1)?.error).toBeNull();
  });
});
