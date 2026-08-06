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
  type StatusReport,
} from "@monkbrowse/protocol";
import { backoffDelay } from "@monkbrowse/utils";

import { debugLog } from "../log";
import { TargetQueueManager } from "../queue";
import { RefusalLog } from "../refusals";
import { ConnectionRegistry } from "../registry";
import { type ToolContext, type ToolResult, toolHandlers } from "../tools";
import { wsToPeerSocket } from "../ws-adapter";
import { type Listeners, startListeners } from "../ws-server";
import {
  defaultTokenPath,
  readControlToken,
  tokenMatches,
  writeControlToken,
} from "./token";

/**
 * Owner election. Every monkbrowse process races to bind the control port:
 * the winner (OWNER) runs the real server — the extension port, registry,
 * queues, plus a control listener that serves other sessions. Losers
 * (FORWARDERS) proxy their session's tool calls to the owner over the control
 * socket, authenticating with a token only same-user processes can read.
 * When the owner exits, forwarders re-race with jitter; the winner promotes.
 */

/**
 * Budget for one forwarded call. The owner enforces the real per-message
 * timeouts and always returns a result, so this only needs to catch a hung or
 * dead owner. Flat and generous on purpose: an action tool is a wire call plus
 * an aria snapshot, and per-tab serialization can queue it behind another
 * session's slow call — a per-tool figure would under-cut those cases.
 */
const PROXY_CALL_TIMEOUT_MS = 120_000;
const FWD_HELLO_TIMEOUT_MS = 5_000;

export interface RoleOptions {
  version: string;
  host?: string;
  controlPort?: number;
  extensionPort?: number;
  /** Exact `chrome-extension://<id>` Origins admitted on the extension port. */
  allowedOrigins: ReadonlySet<string>;
  /** Where the control token lives (test hook). */
  tokenPath?: string;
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

type ResolvedOptions = Required<
  Pick<
    RoleOptions,
    "version" | "host" | "controlPort" | "extensionPort" | "tokenPath"
  >
> &
  Pick<RoleOptions, "allowedOrigins">;

/** Race to bind the control port. Resolves the listening server, or null if it's taken. */
function bindControlPort(
  controlPort: number,
  host: string,
): Promise<WebSocketServer | null> {
  return new Promise((resolve) => {
    const wss = new WebSocketServer({ port: controlPort, host });
    let electing = true;
    wss.on("error", (err: NodeJS.ErrnoException) => {
      if (electing) {
        electing = false;
        debugLog(
          `[control] port ${controlPort} taken (${err.code ?? err.message}) — running as forwarder`,
        );
        resolve(null);
        return;
      }
      // Post-election errors must not become uncaught exceptions.
      debugLog(`[control] listener error: ${err.code ?? err.message}`);
    });
    wss.once("listening", () => {
      electing = false;
      resolve(wss);
    });
  });
}

/** Snapshot of what the owner currently sees, for a `status` request. */
function buildStatusReport(
  ctx: ToolContext,
  opts: ResolvedOptions,
  refusals: RefusalLog,
): StatusReport {
  return {
    version: opts.version,
    pid: process.pid,
    extensionPort: opts.extensionPort,
    extensionPortBound: ctx.registry.isExtensionPortBound(),
    allowedOrigins: [...opts.allowedOrigins],
    profiles: ctx.registry.listConnected().map((c) => ({
      profileId: c.profileId,
      slug: c.slug,
      label: c.label,
      tabCount: c.tabs.size,
    })),
    refusedOrigins: refusals.list(),
  };
}

/** Serve one control-port client: gate on origin + token + hello, then run its tool calls. */
function serveControlClient(
  ws: WebSocket,
  req: { headers: Record<string, unknown> },
  ctx: ToolContext,
  version: string,
  token: string,
  status: () => StatusReport,
): void {
  // A browser context always sends an Origin header; native monkbrowse
  // processes never do. Web pages can open WebSockets to 127.0.0.1, and this
  // port executes tool calls — so any Origin at all (https, null,
  // chrome-extension, anything) is refused.
  if (req.headers.origin != null) {
    debugLog(
      `[control] refused browser-origin connection (${String(req.headers.origin)})`,
    );
    ws.close();
    return;
  }
  // call_tool is gated behind an accepted hello: an unidentified, wrong-token
  // or version-rejected client must not be able to drive the browser. Requests
  // drive everything — there are no owner->forwarder pushes, so nobody needs
  // to hold the Peer.
  let authed = false;
  new Peer(wsToPeerSocket(ws), {
    onRequest: async (type, payload) => {
      if (type === FWD.hello) {
        const hello = FwdHelloSchema.parse(payload);
        if (!tokenMatches(hello.token, token)) {
          debugLog("[control] refused client with a wrong control token");
          return {
            ok: false,
            version,
            reason:
              "Control token mismatch: this session could not present the owner's token (~/.monkbrowse/control-token). " +
              "If both sessions run as the same user this heals on the next reconnect; otherwise run them as one user.",
          };
        }
        if (hello.version !== version) {
          return {
            ok: false,
            version,
            reason:
              `Version mismatch: the session that owns the browser connection runs monkbrowse ${version}, this session runs ${hello.version}. ` +
              `Update both (e.g. clear the npx/bunx cache) so every session runs the same version.`,
          };
        }
        authed = true;
        debugLog(`[control] forwarder pid ${hello.pid} connected`);
        return { ok: true, version };
      }
      if (type === FWD.callTool) {
        if (!authed) {
          throw new Error("Not authorized: complete fwd_hello first");
        }
        const { name, args } = CallToolSchema.parse(payload);
        return await runLocalTool(ctx, name, args);
      }
      // Read-only, but still gated: it names the user's profiles.
      if (type === FWD.status) {
        if (!authed) {
          throw new Error("Not authorized: complete fwd_hello first");
        }
        return status();
      }
      throw new Error(`Unknown control request "${type}"`);
    },
  });
  ws.on("error", () => {});
}

/** Try to become the owner. Resolves null if the control port is taken. */
async function tryStartOwner(opts: ResolvedOptions): Promise<OwnerRuntime | null> {
  const wss = await bindControlPort(opts.controlPort, opts.host);
  if (!wss) return null;

  const registry = new ConnectionRegistry(opts.extensionPort, opts.version);
  const queue = new TargetQueueManager();
  const ctx: ToolContext = { registry, queue };
  // Refusals happen deep inside the listener and are otherwise invisible: this
  // process's stderr goes to the AI app, not the user. Keep them so `doctor`
  // can ask for them over the control port while this server keeps running.
  const refusals = new RefusalLog();
  let listeners: Listeners;
  let token: string;
  try {
    token = writeControlToken(opts.tokenPath);
    listeners = await startListeners(
      registry,
      opts.extensionPort,
      opts.host,
      opts.allowedOrigins,
      undefined,
      (origin) => refusals.record(origin),
    );
  } catch (err) {
    // Owner startup failed after winning the bind. Release the control port
    // so someone (maybe us, next round) can win it cleanly — returning null
    // drops us into the forwarder/retry path.
    debugLog(
      `[control] owner startup failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    registry.closeAll();
    wss.close();
    return null;
  }

  wss.on(
    "connection",
    (ws: WebSocket, req: { headers: Record<string, unknown> }) =>
      serveControlClient(ws, req, ctx, opts.version, token, () =>
        buildStatusReport(ctx, opts, refusals),
      ),
  );
  debugLog(`[control] OWNER on ${opts.host}:${opts.controlPort}`);
  return {
    ctx,
    close: async () => {
      for (const client of wss.clients) client.close();
      // Note: no await on the close callback — it never fires under Bun's
      // http server when the test runner drives teardown; ws frees the
      // listening socket synchronously either way.
      wss.close();
      registry.closeAll();
      listeners.close();
    },
  };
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
  opts: ResolvedOptions,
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

    const handshake = async (): Promise<void> => {
      try {
        const ack = FwdHelloAckSchema.parse(
          await peer.request(
            FWD.hello,
            {
              pid: process.pid,
              version: opts.version,
              // Missing file (owner mid-startup, or a cross-user setup) sends
              // "" — the owner rejects with the actionable reason.
              token: readControlToken(opts.tokenPath) ?? "",
            },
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
          helloError: ack.ok ? null : (ack.reason ?? "Rejected by the owner."),
          close: () => peer.close(),
        });
      } catch {
        peer.close(); // onClose resolves null
      }
    };
    ws.on("open", () => void handshake());
  });
}

/**
 * Start as owner or forwarder and keep re-electing across owner deaths.
 * The returned Role outlives any single runtime.
 */
export async function createRole(options: RoleOptions): Promise<Role> {
  const opts: ResolvedOptions = {
    version: options.version,
    host: options.host ?? mcpConfig.host,
    controlPort: options.controlPort ?? mcpConfig.controlPort,
    extensionPort: options.extensionPort ?? mcpConfig.extensionPort,
    allowedOrigins: options.allowedOrigins,
    tokenPath: options.tokenPath ?? defaultTokenPath(),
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
      try {
        const res = await fwd.peer.request(
          FWD.callTool,
          { name, args },
          { timeoutMs: PROXY_CALL_TIMEOUT_MS },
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
