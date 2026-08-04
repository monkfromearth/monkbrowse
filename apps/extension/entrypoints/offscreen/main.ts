import { mcpConfig } from "@monkbrowse/config/mcp.config";
import { Peer, type PeerSocket } from "@monkbrowse/messaging";
import { type Hello, HelloAckSchema } from "@monkbrowse/protocol";
import { backoffDelay } from "@monkbrowse/utils";

import { KIND, TO } from "../../lib/constants";

/**
 * Owns the single WebSocket to the server's extension port (shared by every
 * profile; identity is the profileId in the hello). Lives in an offscreen
 * document so the socket survives service-worker suspension. All Chrome API
 * work is delegated back to the service worker via runtime messages.
 */

let peer: Peer | null = null;
let ws: WebSocket | null = null;
let attempt = 0;
// Each connect() bumps this. A socket only reconnects if it's still the current
// generation — so a superseded socket's late `close` can't spawn a rival socket
// (the old reconnect-storm bug).
let generation = 0;
// True only after a hello was acked ok, so a SW status query gets the truth
// even mid-handshake.
let isConnected = false;
// Why the last connection attempt failed (e.g. the server's rejection reason),
// so the popup can show it instead of a bare "Offline". Cleared on success.
let lastError: string | null = null;

async function bgSend(kind: string, extra: Record<string, unknown> = {}) {
  const res = (await chrome.runtime.sendMessage({ to: TO.bg, kind, ...extra })) as
    | { ok: true; result: unknown }
    | { ok: false; error: string }
    | undefined;
  if (!res?.ok) {
    throw new Error(res?.error ?? "service worker error");
  }
  return res.result;
}

function reportStatus(connected: boolean): void {
  isConnected = connected;
  if (connected) lastError = null;
  // Fire-and-forget. A sleeping/restarting service worker rejects the promise
  // ("Receiving end does not exist"); an invalidated extension context makes
  // sendMessage THROW synchronously. Both are harmless here — swallow both.
  try {
    chrome.runtime
      .sendMessage({
        to: TO.bg,
        kind: KIND.socketStatus,
        connected,
        error: connected ? null : lastError,
      })
      .catch(() => {});
  } catch {
    // context gone — nobody left to tell
  }
}

function browserSocket(socket: WebSocket): PeerSocket {
  return {
    send: (d) => socket.send(d),
    close: () => socket.close(),
    onMessage: (cb) =>
      socket.addEventListener("message", (e) => {
        if (typeof e.data === "string") cb(e.data);
      }),
    onClose: (cb) => socket.addEventListener("close", () => cb()),
  };
}

// With scheduleReconnect's 1s base, backoffDelay is at its 30s cap from
// attempt 8 on (1s · 2^8 > 30s) — the "slow retries" a rejection jumps to.
const ATTEMPT_AT_BACKOFF_CAP = 8;

function scheduleReconnect(gen: number): void {
  const delay = backoffDelay(attempt++, 1_000, 30_000);
  setTimeout(() => {
    if (gen === generation) void connect();
  }, delay);
}

async function connect(): Promise<void> {
  const gen = ++generation; // this call is now the active generation
  // Drop any prior socket; its onClose sees a stale gen and won't reconnect.
  try {
    ws?.close();
  } catch {
    // already closing
  }
  ws = null;
  peer = null;

  let info: { hello: Hello };
  try {
    info = (await bgSend(KIND.helloInfo)) as { hello: Hello };
  } catch (err) {
    // Can't even reach the service worker for connection info — still a
    // failure the popup should be able to explain.
    lastError = err instanceof Error ? err.message : String(err);
    reportStatus(false);
    scheduleReconnect(gen);
    return;
  }
  if (gen !== generation) return; // superseded while awaiting

  const socket = new WebSocket(
    `ws://${mcpConfig.host}:${mcpConfig.extensionPort}`,
  );
  ws = socket;
  const p = new Peer(
    browserSocket(socket),
    {
      onRequest: (type, payload) => bgSend(KIND.exec, { type, payload }),
      onClose: () => {
        if (gen !== generation) return; // a newer socket has taken over
        reportStatus(false);
        peer = null;
        scheduleReconnect(gen);
      },
    },
    { defaultTimeoutMs: mcpConfig.defaultTimeoutMs },
  );
  peer = p;

  socket.addEventListener("open", () => {
    void (async () => {
      if (gen !== generation) {
        socket.close();
        return;
      }
      try {
        const raw = await p.request("hello", info.hello, { timeoutMs: 10_000 });
        const parsed = HelloAckSchema.safeParse(raw);
        if (!parsed.success) {
          // A pre-0.3 server acks with `assignedPort` and no `protocol` —
          // recognizably legacy, so say the actual fix instead of a shape error.
          const legacy =
            typeof raw === "object" && raw !== null && "assignedPort" in raw;
          throw new Error(
            legacy
              ? "This extension needs a monkbrowse server 0.3+. Update the server (npx monkbrowse@latest), then reconnect."
              : "Unrecognized hello ack from the server.",
          );
        }
        const ack = parsed.data;
        if (ack.ok) {
          attempt = 0;
          reportStatus(true);
          // Persist the server's label/slug so addressing survives owner
          // restarts. Best-effort: the next ack re-delivers it.
          void bgSend(KIND.assigned, {
            label: ack.assignedLabel,
            slug: ack.assignedSlug,
          }).catch(() => {});
        } else {
          // Rejected (protocol mismatch, profile cap). Surface the reason and
          // keep retrying, but only at the backoff cap — the condition may
          // clear (e.g. the extension gets updated, a profile disconnects).
          console.error("[offscreen] hello rejected:", ack.reason);
          lastError = ack.reason;
          attempt = Math.max(attempt, ATTEMPT_AT_BACKOFF_CAP); // jump straight to the slow retries
          reportStatus(false);
          socket.close(); // onClose schedules the retry
        }
      } catch (err) {
        // Transient handshake failure — report now (with the reason), then
        // let onClose schedule the reconnect.
        console.error("[offscreen] handshake failed:", err);
        lastError = err instanceof Error ? err.message : String(err);
        reportStatus(false);
        socket.close();
      }
    })();
  });
}

// Service-worker -> offscreen messages.
chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.to !== TO.offscreen) {
    return undefined;
  }
  if (msg.kind === KIND.tabsPush) {
    peer?.notify("tabs_changed", { tabs: msg.tabs });
  } else if (msg.kind === KIND.reconnect) {
    attempt = 0;
    void connect(); // supersedes + reconnects with fresh settings
  } else if (msg.kind === KIND.statusQuery) {
    // A restarted service worker is asking whether we're connected.
    reportStatus(isConnected);
  }
  return undefined;
});

void connect();
