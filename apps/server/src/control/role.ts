import { WebSocket, WebSocketServer } from "ws";

import { mcpConfig } from "@monkbrowse/config/mcp.config";
import { Peer } from "@monkbrowse/messaging";
import {
  ALL_TOOLS,
  CallToolResultSchema,
  CallToolSchema,
  FWD,
  FwdHelloAckSchema,
  FwdHelloSchema,
  messageTimeouts,
} from "@monkbrowse/protocol";
import { backoffDelay } from "@monkbrowse/utils";

import { debugLog } from "../log";
import { TargetQueueManager } from "../queue";
import { ConnectionRegistry } from "../registry";
import { type ToolContext, type ToolResult, toolHandlers } from "../tools";
import { wsToPeerSocket } from "../ws-adapter";
import { startListeners } from "../ws-server";

/**
 * Owner election. Every monkbrowse process races to bind the control port:
 * the winner (OWNER) runs the real server — extension ports, registry, queues,
 * plus a control listener that serves other sessions. Losers (FORWARDERS)
 * proxy their session's tool calls to the owner over the control socket.
 * When the owner exits, forwarders re-race with jitter; the winner promotes.
 */

/** Margin added to a forwarded call's timeout over the tool's own budget. */
const PROXY_TIMEOUT_MARGIN_MS = 5_000;
const FWD_HELLO_TIMEOUT_MS = 5_000;

export interface RoleOptions {
  ports: number[];
  version: string;
  host?: string;
  controlPort?: number;
  /** Max jitter before re-racing after the owner dies (test hook). */
  reassumeJitterMs?: number;
}

export interface Role {
  mode(): "owner" | "forwarder";
  /** Run a tool call — locally when owner, via the owner when forwarding. Never throws. */
  callTool(name: string, args: Record<string, unknown>): Promise<ToolResult>;
  close(): Promise<void>;
}

function errResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/** Validate + run a tool against a local ToolContext (the owner path). */
async function runLocalTool(
  ctx: ToolContext,
  name: string,
  rawArgs: Record<string, unknown>,
): Promise<ToolResult> {
  const tool = ALL_TOOLS.find((t) => t.name === name);
  const handler = toolHandlers[name];
  if (!tool || !handler) {
    return errResult(`Tool "${name}" not found`);
  }
  try {
    const args = tool.arguments.parse(rawArgs);
    return await handler(ctx, args);
  } catch (error) {
    return errResult(error instanceof Error ? error.message : String(error));
  }
}

interface OwnerRuntime {
  ctx: ToolContext;
  close(): Promise<void>;
}

/** Try to become the owner. Resolves null if the control port is taken. */
function tryStartOwner(
  opts: Required<
    Pick<RoleOptions, "ports" | "version" | "host" | "controlPort">
  >,
): Promise<OwnerRuntime | null> {
  return new Promise((resolve) => {
    const wss = new WebSocketServer({
      port: opts.controlPort,
      host: opts.host,
    });
    let electing = true;
    wss.on("error", (err: NodeJS.ErrnoException) => {
      if (electing) {
        electing = false;
        debugLog(
          `[control] port ${opts.controlPort} taken (${err.code ?? err.message}) — running as forwarder`,
        );
        resolve(null);
        return;
      }
      // Post-election errors must not become uncaught exceptions.
      debugLog(`[control] listener error: ${err.code ?? err.message}`);
    });
    wss.once("listening", () => {
      electing = false;
      void (async () => {
        // Hoisted so the catch can tear down whatever was already created.
        let registry: ConnectionRegistry | null = null;
        let listeners: { close(): void } | null = null;
        try {
          registry = new ConnectionRegistry(opts.ports, opts.version);
          const queue = new TargetQueueManager();
          const ctx: ToolContext = { registry, queue };
          listeners = await startListeners(registry, opts.ports, opts.host);
          const boundRegistry = registry;
          const boundListeners = listeners;

          wss.on("connection", (ws: WebSocket, req: { headers: Record<string, unknown> }) => {
            // A browser context always sends an Origin header; native
            // monkbrowse processes never do. Web pages can open WebSockets to
            // 127.0.0.1, and this port executes tool calls — so any Origin at
            // all (https, null, chrome-extension, anything) is refused.
            if (req.headers.origin != null) {
              debugLog(
                `[control] refused browser-origin connection (${String(req.headers.origin)})`,
              );
              ws.close();
              return;
            }
            // call_tool is gated behind an accepted hello: an unidentified or
            // version-rejected client must not be able to drive the browser.
            let authed = false;
            const peer = new Peer(wsToPeerSocket(ws), {
              onRequest: async (type, payload) => {
                if (type === FWD.hello) {
                  const hello = FwdHelloSchema.parse(payload);
                  if (hello.version !== opts.version) {
                    return {
                      ok: false,
                      version: opts.version,
                      reason:
                        `Version mismatch: the session that owns the browser connection runs monkbrowse ${opts.version}, this session runs ${hello.version}. ` +
                        `Update both (e.g. clear the npx/bunx cache) so every session runs the same version.`,
                    };
                  }
                  authed = true;
                  debugLog(`[control] forwarder pid ${hello.pid} connected`);
                  return { ok: true, version: opts.version };
                }
                if (type === FWD.callTool) {
                  if (!authed) {
                    throw new Error("Not authorized: complete fwd_hello first");
                  }
                  const { name, args } = CallToolSchema.parse(payload);
                  return await runLocalTool(ctx, name, args);
                }
                throw new Error(`Unknown control request "${type}"`);
              },
            });
            void peer; // requests drive everything; no owner->forwarder pushes
            ws.on("error", () => {});
          });

          debugLog(`[control] OWNER on ${opts.host}:${opts.controlPort}`);
          resolve({
            ctx,
            close: async () => {
              for (const client of wss.clients) client.close();
              // Note: no await on the close callback — it never fires under Bun's
              // http server when the test runner drives teardown; ws frees the
              // listening socket synchronously either way.
              wss.close();
              boundRegistry.closeAll();
              boundListeners.close();
            },
          });
        } catch (err) {
          // Owner startup failed after winning the bind. Release everything
          // that did come up so someone (maybe us, next round) can win it
          // cleanly — resolving null drops us into the forwarder/retry path.
          debugLog(
            `[control] owner startup failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          listeners?.close();
          registry?.closeAll();
          wss.close();
          resolve(null);
        }
      })();
    });
  });
}

interface ForwarderRuntime {
  peer: Peer;
  /** Rejection reason from the owner's hello ack, if any. */
  helloError: string | null;
  close(): void;
}

/**
 * Try to connect to the owner. Resolves null if nobody answers (the owner may
 * have just died — the caller re-races). `onDown` fires when an established
 * connection later drops.
 */
function tryStartForwarder(
  opts: Required<Pick<RoleOptions, "version" | "host" | "controlPort">>,
  onDown: () => void,
): Promise<ForwarderRuntime | null> {
  return new Promise((resolve) => {
    // handshakeTimeout: a stalled TCP connect must settle (via 'error' →
    // 'close') instead of hanging the election loop.
    const ws = new WebSocket(`ws://${opts.host}:${opts.controlPort}`, {
      handshakeTimeout: FWD_HELLO_TIMEOUT_MS,
    });
    let established = false;
    const peer = new Peer(wsToPeerSocket(ws), {
      onClose: () => {
        if (established) onDown();
        else resolve(null);
      },
    });
    ws.on("error", () => {}); // 'close' follows and settles the promise

    ws.on("open", () => {
      void (async () => {
        try {
          const ack = FwdHelloAckSchema.parse(
            await peer.request(
              FWD.hello,
              { pid: process.pid, version: opts.version },
              { timeoutMs: FWD_HELLO_TIMEOUT_MS },
            ),
          );
          established = true;
          if (!ack.ok) {
            debugLog(`[control] owner rejected us: ${ack.reason}`);
          } else {
            debugLog(`[control] FORWARDER -> owner at :${opts.controlPort}`);
          }
          resolve({
            peer,
            helloError: ack.ok
              ? null
              : (ack.reason ?? "Rejected by the owner."),
            close: () => peer.close(),
          });
        } catch {
          peer.close(); // onClose resolves null
        }
      })();
    });
  });
}

/**
 * Start as owner or forwarder and keep re-electing across owner deaths.
 * The returned Role outlives any single runtime.
 */
export async function createRole(options: RoleOptions): Promise<Role> {
  const opts = {
    ports: options.ports,
    version: options.version,
    host: options.host ?? mcpConfig.host,
    controlPort: options.controlPort ?? mcpConfig.controlPort,
  };
  const reassumeJitterMs = options.reassumeJitterMs ?? 2_000;

  let owner: OwnerRuntime | null = null;
  let fwd: ForwarderRuntime | null = null;
  let closed = false;
  let attempt = 0;
  let reassumeTimer: ReturnType<typeof setTimeout> | null = null;

  async function assume(): Promise<void> {
    if (closed) return;
    const nextOwner = await tryStartOwner(opts);
    if (closed) {
      // close() ran while we were binding — don't leak the runtime.
      await nextOwner?.close();
      return;
    }
    if (nextOwner) {
      owner = nextOwner;
      attempt = 0;
      return;
    }
    const nextFwd = await tryStartForwarder(opts, () => {
      // The owner died. Re-race with jitter so one forwarder wins cleanly.
      fwd = null;
      scheduleReassume();
    });
    if (closed) {
      nextFwd?.close();
      return;
    }
    if (nextFwd) {
      fwd = nextFwd;
      attempt = 0;
      return;
    }
    // Neither role worked (owner died mid-race). Back off and try again.
    scheduleReassume();
  }

  function scheduleReassume(): void {
    if (closed || reassumeTimer) return;
    const delay = backoffDelay(attempt++, 250, reassumeJitterMs);
    reassumeTimer = setTimeout(() => {
      reassumeTimer = null;
      void assume();
    }, delay);
  }

  await assume();

  return {
    mode: () => (owner ? "owner" : "forwarder"),

    async callTool(name, args) {
      if (owner) {
        return runLocalTool(owner.ctx, name, args);
      }
      if (!fwd) {
        return errResult(
          "Not connected to the monkbrowse owner — it may have just exited and a new owner is being elected. Try the tool again in a moment.",
        );
      }
      if (fwd.helloError) {
        return errResult(fwd.helloError);
      }
      const timeoutMs =
        ((messageTimeouts as Record<string, number>)[name] ??
          mcpConfig.defaultTimeoutMs) + PROXY_TIMEOUT_MARGIN_MS;
      try {
        const res = await fwd.peer.request(
          FWD.callTool,
          { name, args },
          { timeoutMs },
        );
        return CallToolResultSchema.parse(res);
      } catch (err) {
        // The call may or may not have executed before the link dropped —
        // never invite a blind retry of a mutation.
        return errResult(
          `Lost the owning monkbrowse session mid-call (${err instanceof Error ? err.message : String(err)}). ` +
            `The outcome is unknown: re-run reads freely, but check the page state (e.g. browser_snapshot) before retrying an action.`,
        );
      }
    },

    async close() {
      closed = true;
      if (reassumeTimer) {
        clearTimeout(reassumeTimer);
        reassumeTimer = null;
      }
      fwd?.close();
      fwd = null;
      await owner?.close();
      owner = null;
    },
  };
}
