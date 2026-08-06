/**
 * Ask the running owner what it sees.
 *
 * The doctor cannot bind the extension port while an AI app's monkbrowse server
 * owns it, and telling the user to quit their AI app is a non-answer — the state
 * worth inspecting only exists while that server is running. So instead of
 * competing for the port, the doctor connects to the owner's control port and
 * asks, repeatedly, over one connection. Read-only: this speaks `fwd_hello` and
 * `status`, never `call_tool`.
 */
import { WebSocket } from "ws";

import { mcpConfig } from "@monkbrowse/config/mcp.config";
import { Peer } from "@monkbrowse/messaging";
import {
  FWD,
  FwdHelloAckSchema,
  type StatusReport,
  StatusReportSchema,
} from "@monkbrowse/protocol";

import { wsToPeerSocket } from "../ws-adapter";
import { defaultTokenPath, readControlToken } from "./token";

const CONNECT_TIMEOUT_MS = 5_000;

export interface StatusQueryOptions {
  host?: string;
  controlPort?: number;
  /** This process's version. The owner rejects a mismatch at hello. */
  version: string;
  tokenPath?: string;
}

export interface OwnerSession {
  /** Re-read the owner's state. Rejects if the link dropped. */
  status(): Promise<StatusReport>;
  close(): void;
}

export type OwnerSessionResult =
  | { ok: true; session: OwnerSession; first: StatusReport }
  | { ok: false; reason: string };

/**
 * Connect to the owner, authenticate, and fetch a first {@link StatusReport}.
 * Never throws: every failure mode here is itself a diagnosis, so it comes back
 * as a `reason` the doctor prints verbatim.
 */
export function openOwnerSession(
  opts: StatusQueryOptions,
): Promise<OwnerSessionResult> {
  const host = opts.host ?? mcpConfig.host;
  const controlPort = opts.controlPort ?? mcpConfig.controlPort;
  const tokenPath = opts.tokenPath ?? defaultTokenPath();

  return new Promise((resolve) => {
    let settled = false;
    const fail = (reason: string): void => {
      if (settled) return;
      settled = true;
      peer.close();
      resolve({ ok: false, reason });
    };

    const ws = new WebSocket(`ws://${host}:${controlPort}`, {
      handshakeTimeout: CONNECT_TIMEOUT_MS,
    });
    const peer = new Peer(wsToPeerSocket(ws), {
      // Only meaningful before we hand the session out; afterwards a drop
      // surfaces as a rejected status() call.
      onClose: () =>
        fail(
          `Nothing answered the control port ${host}:${controlPort}, so the process holding the ` +
            `extension port is not a monkbrowse server. Find out what it is with: ` +
            `lsof -nP -iTCP:${mcpConfig.extensionPort} -sTCP:LISTEN`,
        ),
    });
    ws.on("error", () => {}); // 'close' follows and settles

    const requestStatus = async (): Promise<StatusReport> =>
      StatusReportSchema.parse(
        await peer.request(FWD.status, {}, { timeoutMs: CONNECT_TIMEOUT_MS }),
      );

    ws.on("open", () => {
      void (async () => {
        try {
          const token = readControlToken(tokenPath);
          if (token === null) {
            fail(
              `A monkbrowse server owns the port, but its control token could not be read (${tokenPath}). ` +
                `The owner writes that file mode 0600 — if the server runs as a different user, run the doctor as that user.`,
            );
            return;
          }
          const ack = FwdHelloAckSchema.parse(
            await peer.request(
              FWD.hello,
              { pid: process.pid, version: opts.version, token },
              { timeoutMs: CONNECT_TIMEOUT_MS },
            ),
          );
          if (!ack.ok) {
            fail(ack.reason);
            return;
          }
          const first = await requestStatus();
          if (settled) return;
          settled = true;
          resolve({
            ok: true,
            first,
            session: { status: requestStatus, close: () => peer.close() },
          });
        } catch (err) {
          fail(
            `Could not query the running monkbrowse server: ${err instanceof Error ? err.message : String(err)}. ` +
              `An older build will not answer status requests — update it (clear the npx/bunx cache) so every session runs ${opts.version}.`,
          );
        }
      })();
    });
  });
}
