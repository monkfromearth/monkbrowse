import { WebSocket, WebSocketServer } from "ws";

import { mcpConfig } from "@monkbrowse/config/mcp.config";
import { Peer } from "@monkbrowse/messaging";
import {
  CONTROL,
  type HelloAck,
  HelloProbeSchema,
  HelloSchema,
  PROTOCOL_VERSION,
  TabsChangedSchema,
} from "@monkbrowse/protocol";

import { debugLog } from "./log";
import type { ConnectionRegistry } from "./registry";
import { wsToPeerSocket } from "./ws-adapter";

const HELLO_TIMEOUT_MS = 10_000;
const REBIND_INTERVAL_MS = 5_000;

/** Try to bind the port; resolve the server, or null if the port is taken. */
function bindPort(port: number, host: string): Promise<WebSocketServer | null> {
  return new Promise((resolve) => {
    const wss = new WebSocketServer({ port, host });
    wss.once("listening", () => resolve(wss));
    wss.once("error", (err: NodeJS.ErrnoException) => {
      // Port busy (another monkbrowse server, a doctor, or a zombie). Never
      // kill it — just skip. Killing risks a restart/kill loop.
      debugLog(
        `[ws] port ${port} unavailable (${err.code ?? err.message}); will retry`,
      );
      resolve(null);
    });
  });
}

export interface Listeners {
  /** The live WebSocket server, if the port is currently bound. */
  readonly server: WebSocketServer | null;
  /** Stop the rebind timer and close the bound server. */
  close(): void;
}

/**
 * Bind THE extension port and wire the handshake for every profile. If the
 * port is taken (usually by another monkbrowse instance) it is retried every
 * {@link REBIND_INTERVAL_MS}, so a half-bound instance heals itself when the
 * rival exits instead of staying silently dead. The registry is told whether
 * the port is ours so tool errors can say the real reason.
 *
 * `allowedOrigins` is the exact set of `chrome-extension://<id>` Origins
 * admitted — web pages can open WebSockets to 127.0.0.1, and an arbitrary
 * extension must not get a free pass either, so anything else is dropped
 * before the handshake. Every refusal is reported to `onRefusedOrigin`: it is
 * the likeliest cause of "the extension won't connect", and a stderr line
 * alone never reaches the user (the AI app swallows the server's stderr).
 */
export async function startListeners(
  registry: ConnectionRegistry,
  port: number,
  host: string = mcpConfig.host,
  allowedOrigins: ReadonlySet<string>,
  rebindIntervalMs: number = REBIND_INTERVAL_MS,
  onRefusedOrigin?: (origin: string | undefined) => void,
): Promise<Listeners> {
  let wss: WebSocketServer | null = null;
  let closed = false;
  // Sockets that have not completed hello. Bounded separately from the
  // profile cap so unidentified connections can't accumulate unboundedly.
  let pendingSockets = 0;

  const acceptConnections = (server: WebSocketServer): void => {
    server.on("connection", (ws, req) => {
      const origin = req.headers.origin;
      if (typeof origin !== "string" || !allowedOrigins.has(origin)) {
        onRefusedOrigin?.(typeof origin === "string" ? origin : undefined);
        debugLog(
          `[ws] REFUSED a connection from ${origin ?? "(no Origin header)"} — not on the extension allow-list. ` +
            `If that is your unpacked monkbrowse build, restart with --allow-extension <id>, or run "monkbrowse doctor" for the exact command.`,
        );
        ws.close();
        return;
      }
      if (pendingSockets >= mcpConfig.maxPendingSockets) {
        debugLog("[ws] pending-socket pool full; refusing connection");
        ws.close();
        return;
      }
      pendingSockets += 1;
      handleConnection(registry, ws, () => {
        pendingSockets -= 1;
      });
    });
  };

  const tryBind = async (): Promise<boolean> => {
    const bound = await bindPort(port, host);
    if (!bound) return false;
    if (closed) {
      // Teardown began while this bind was in flight — don't leak it.
      bound.close();
      return false;
    }
    wss = bound;
    acceptConnections(bound);
    registry.setExtensionPortBound(true);
    return true;
  };

  if (await tryBind()) {
    debugLog(`[ws] listening on ${host}:${port}`);
  } else {
    registry.setExtensionPortBound(false);
    debugLog(
      `[ws] extension port ${host}:${port} is TAKEN — another process holds it (another monkbrowse server, or a port forward). ` +
        `Retrying every ${rebindIntervalMs / 1000}s; this instance will take over when it frees up.`,
    );
  }

  let timer: ReturnType<typeof setInterval> | null = null;
  let rebinding = false;
  if (!wss) {
    timer = setInterval(() => {
      if (rebinding) return;
      rebinding = true;
      void tryBind()
        .then((bound) => {
          if (bound && timer) {
            debugLog(`[ws] reclaimed extension port ${port}`);
            clearInterval(timer);
            timer = null;
          }
        })
        .catch((err: unknown) => {
          // bindPort resolves rather than rejects, but a retry loop must
          // never be the source of an unhandled rejection.
          debugLog(`[ws] rebind attempt failed: ${String(err)}`);
        })
        .finally(() => {
          rebinding = false;
        });
    }, rebindIntervalMs);
    // The retry loop must not keep an otherwise-finished process alive.
    timer.unref?.();
  }

  return {
    get server() {
      return wss;
    },
    close() {
      if (closed) return; // idempotent
      closed = true;
      if (timer) clearInterval(timer);
      timer = null;
      wss?.close();
    },
  };
}

function handleConnection(
  registry: ConnectionRegistry,
  ws: WebSocket,
  onSettled: () => void,
): void {
  let adopted = false;
  let settled = false;
  // The profileId this socket first identified as. One socket = one profile:
  // a rebind to a different id would leave the first profile's slot pointing
  // at a live peer it no longer owns.
  let boundProfileId: string | null = null;
  let helloTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;

  // The socket leaves the pending pool once it either completes hello or dies.
  const settle = () => {
    if (!settled) {
      settled = true;
      onSettled();
    }
  };

  const stopTimers = () => {
    if (helloTimer) {
      clearTimeout(helloTimer);
      helloTimer = null;
    }
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  };

  const peer = new Peer(
    wsToPeerSocket(ws),
    {
      onRequest: async (type, payload) => {
        if (type !== CONTROL.hello) {
          throw new Error(`Unexpected request "${type}" before hello`);
        }
        // Lenient pre-parse: a legacy (0.2) hello has no `protocol` field and
        // would fail the strict schema silently. It still deserves an explicit
        // rejection it can parse — including the `assignedPort` its ack schema
        // requires (dead weight to 0.3 clients, ignored by non-strict zod).
        const probe = HelloProbeSchema.safeParse(payload);
        const clientProtocol = probe.success ? probe.data.protocol : undefined;
        if (clientProtocol !== PROTOCOL_VERSION) {
          const reason =
            clientProtocol === undefined
              ? "This monkbrowse extension predates the single-port protocol. Update the extension (Chrome Web Store, or reload the unpacked build), then reconnect."
              : `Protocol mismatch: extension speaks v${clientProtocol}, server speaks v${PROTOCOL_VERSION}. Update the older side.`;
          setTimeout(() => peer.close(), 50);
          return {
            ok: false,
            protocol: PROTOCOL_VERSION,
            serverVersion: registry.serverVersion,
            reason,
            assignedPort: 0,
          };
        }
        const hello = HelloSchema.parse(payload);
        if (boundProfileId && hello.profileId !== boundProfileId) {
          setTimeout(() => peer.close(), 50);
          return {
            ok: false,
            protocol: PROTOCOL_VERSION,
            serverVersion: registry.serverVersion,
            reason:
              "This socket already identified as a different profile. Reconnect to switch profiles.",
          } satisfies HelloAck;
        }
        const ack: HelloAck = registry.handleHello(peer, hello);
        if (ack.ok) {
          adopted = true;
          boundProfileId = hello.profileId;
          settle();
          if (helloTimer) {
            clearTimeout(helloTimer);
            helloTimer = null;
          }
          if (pingTimer) clearInterval(pingTimer); // a duplicate hello must not leak
          pingTimer = startPing(peer, () => stopTimers());
        } else {
          // Deliver the rejection ack, then drop the socket.
          setTimeout(() => peer.close(), 50);
        }
        return ack;
      },
      onNotify: (type, payload) => {
        if (type === CONTROL.tabsChanged) {
          const { tabs } = TabsChangedSchema.parse(payload);
          registry.handleTabsChanged(peer, tabs);
        }
      },
      onClose: () => {
        stopTimers();
        settle();
        if (adopted) registry.handleDisconnect(peer);
      },
    },
    { defaultTimeoutMs: mcpConfig.defaultTimeoutMs },
  );

  // An ECONNRESET on a raw ws socket emits 'error'; without a listener Node would
  // throw. The Peer's close handling does the real teardown.
  ws.on("error", () => {});

  // Drop sockets that never identify themselves.
  helloTimer = setTimeout(() => {
    if (!adopted) {
      debugLog("[ws] closing unidentified socket (no hello)");
      peer.close();
    }
  }, HELLO_TIMEOUT_MS);
}

/** Server -> extension liveness pings; close after too many misses. */
function startPing(
  peer: Peer,
  onDead: () => void,
): ReturnType<typeof setInterval> {
  let missed = 0;
  // Timeout well under the interval so a ping always settles before the next one
  // fires (no overlapping pings -> the FIFO pong matching stays correct).
  const pingTimeout = Math.max(2_000, Math.floor(mcpConfig.pingIntervalMs / 2));
  const timer = setInterval(() => {
    peer.ping(pingTimeout).then(
      () => {
        missed = 0;
      },
      () => {
        missed += 1;
        if (missed >= mcpConfig.maxMissedPongs) {
          onDead();
          peer.close();
        }
      },
    );
  }, mcpConfig.pingIntervalMs);
  return timer;
}
