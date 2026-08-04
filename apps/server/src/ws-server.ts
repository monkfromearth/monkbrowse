import { WebSocket, WebSocketServer } from "ws";

import { mcpConfig } from "@monkbrowse/config/mcp.config";
import { Peer } from "@monkbrowse/messaging";
import { CONTROL, HelloSchema, TabsChangedSchema } from "@monkbrowse/protocol";

import { debugLog } from "./log";
import type { ConnectionRegistry } from "./registry";
import { wsToPeerSocket } from "./ws-adapter";

const HELLO_TIMEOUT_MS = 10_000;
const REBIND_INTERVAL_MS = 5_000;

/** Try to bind one port; resolve the server, or null if the port is taken. */
function bindPort(
  registry: ConnectionRegistry,
  port: number,
  host: string,
): Promise<WebSocketServer | null> {
  return new Promise((resolve) => {
    const wss = new WebSocketServer({ port, host });
    wss.once("listening", () => {
      wss.on("connection", (ws) => handleConnection(registry, port, ws));
      resolve(wss);
    });
    wss.once("error", (err: NodeJS.ErrnoException) => {
      // Port busy (another monkbrowse server, a doctor, or a zombie). Never
      // kill it — just skip this port. Killing risks a restart/kill loop.
      debugLog(
        `[ws] port ${port} unavailable (${err.code ?? err.message}); skipping`,
      );
      resolve(null);
    });
  });
}

export interface Listeners {
  /** Live WebSocket servers, one per successfully bound port. */
  readonly servers: WebSocketServer[];
  /** Stop the rebind timer and close every bound server. */
  close(): void;
}

/**
 * Bind one WebSocketServer per configured port and wire the handshake. Ports
 * that are taken (usually by another monkbrowse instance) are retried every
 * {@link REBIND_INTERVAL_MS}, so a half-bound instance heals itself when the
 * rival exits instead of staying silently dead. The registry is told which
 * ports are actually bound so tool errors can say the real reason.
 */
export async function startListeners(
  registry: ConnectionRegistry,
  ports: number[],
  host: string = mcpConfig.host,
  rebindIntervalMs: number = REBIND_INTERVAL_MS,
): Promise<Listeners> {
  const byPort = new Map<number, WebSocketServer>();
  const range = `${host}:${ports[0]}-${ports[ports.length - 1]}`;
  let closed = false;

  const bindMissing = async (): Promise<number[]> => {
    const missing = ports.filter((p) => !byPort.has(p));
    const bound = await Promise.all(
      missing.map(async (port) => {
        const wss = await bindPort(registry, port, host);
        if (!wss) return null;
        if (closed) {
          // Teardown began while this bind was in flight — don't leak it.
          wss.close();
          return null;
        }
        byPort.set(port, wss);
        return port;
      }),
    );
    if (!closed) registry.setBoundPorts([...byPort.keys()]);
    return bound.filter((p): p is number => p !== null);
  };

  await bindMissing();
  if (byPort.size === 0) {
    debugLog(
      `[ws] NO ports free in ${range} — another process holds them (another monkbrowse server, or a port forward). ` +
        `Retrying every ${rebindIntervalMs / 1000}s; this instance will take over when the ports free up.`,
    );
  } else {
    debugLog(`[ws] listening on ${range} (${byPort.size}/${ports.length} ports)`);
  }

  let timer: ReturnType<typeof setInterval> | null = null;
  let rebinding = false;
  if (byPort.size < ports.length) {
    timer = setInterval(() => {
      if (rebinding) return;
      rebinding = true;
      void bindMissing()
        .then((reclaimed) => {
          if (reclaimed.length > 0) {
            debugLog(
              `[ws] reclaimed port(s) ${reclaimed.join(", ")} (${byPort.size}/${ports.length} bound)`,
            );
          }
          if (byPort.size === ports.length && timer) {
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
    get servers() {
      return [...byPort.values()];
    },
    close() {
      if (closed) return; // idempotent
      closed = true;
      if (timer) clearInterval(timer);
      timer = null;
      for (const wss of byPort.values()) wss.close();
    },
  };
}

function handleConnection(
  registry: ConnectionRegistry,
  port: number,
  ws: WebSocket,
): void {
  let adopted = false;
  let helloTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;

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
        if (type === CONTROL.hello) {
          const hello = HelloSchema.parse(payload);
          const ack = registry.handleHello(port, peer, hello);
          if (ack.ok) {
            adopted = true;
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
        }
        throw new Error(`Unexpected request "${type}" before hello`);
      },
      onNotify: (type, payload) => {
        if (type === CONTROL.tabsChanged) {
          const { tabs } = TabsChangedSchema.parse(payload);
          registry.handleTabsChanged(port, peer, tabs);
        }
      },
      onClose: () => {
        stopTimers();
        registry.handleDisconnect(port, peer);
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
      debugLog(`[ws:${port}] closing unidentified socket (no hello)`);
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
