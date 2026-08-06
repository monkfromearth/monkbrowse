import { z } from "zod";

/**
 * Owner <-> forwarder control protocol. MCP-over-stdio spawns one monkbrowse
 * process per AI session, but only one process can own the extension ports.
 * The others become forwarders: they proxy tool calls to the owner over a
 * local WebSocket on the control port, speaking these messages.
 */

export const FwdHelloSchema = z.object({
  /** The forwarder's process id, for the owner's logs. */
  pid: z.number(),
  /** The forwarder's package version; the owner rejects a mismatch. */
  version: z.string(),
  /**
   * Proof the forwarder is a same-user native process: the contents of the
   * owner's token file (~/.monkbrowse/control-token, mode 0600). Web pages
   * can open WebSockets to 127.0.0.1 but cannot read files; a wrong or
   * missing token is rejected.
   */
  token: z.string(),
});
export type FwdHello = z.infer<typeof FwdHelloSchema>;

export const FwdHelloAckSchema = z.union([
  z.object({
    ok: z.literal(true),
    /** The owner's version, so both sides can be compared in logs. */
    version: z.string(),
  }),
  z.object({
    ok: z.literal(false),
    version: z.string(),
    /** Required on rejection: why the forwarder was turned away. */
    reason: z.string().min(1),
  }),
]);
export type FwdHelloAck = z.infer<typeof FwdHelloAckSchema>;

/** A forwarded MCP tool call: raw (unvalidated) args; the owner validates. */
export const CallToolSchema = z.object({
  name: z.string(),
  args: z.record(z.unknown()),
});
export type CallTool = z.infer<typeof CallToolSchema>;

/** The MCP tool result shipped back: text and image content only. */
export const CallToolResultSchema = z.object({
  content: z.array(
    z.union([
      z.object({ type: z.literal("text"), text: z.string() }),
      z.object({
        type: z.literal("image"),
        data: z.string(),
        mimeType: z.string(),
      }),
    ]),
  ),
  isError: z.boolean().optional(),
});
export type CallToolResult = z.infer<typeof CallToolResultSchema>;

/**
 * A `chrome-extension://<id>` Origin the owner turned away at the extension
 * port, with how often. This is the doctor's whole reason for existing: the
 * refusal happens inside the owner's process, so without it the diagnosis is
 * invisible to anyone who did not tail the owner's stderr.
 */
export const RefusedOriginSchema = z.object({
  /** The rejected Origin header, verbatim. `null` when none was sent. */
  origin: z.string().nullable(),
  /** How many sockets from this Origin were dropped. */
  count: z.number(),
  /** Epoch ms of the most recent refusal. */
  lastAt: z.number(),
});
export type RefusedOrigin = z.infer<typeof RefusedOriginSchema>;

/** What the owner reports about itself when a doctor asks. */
export const StatusReportSchema = z.object({
  version: z.string(),
  /** The owner's pid, so the user can identify (or kill) the right process. */
  pid: z.number(),
  extensionPort: z.number(),
  /** False when even the owner lost the extension port to a third process. */
  extensionPortBound: z.boolean(),
  /** Extension ids the owner admits, as full `chrome-extension://<id>` Origins. */
  allowedOrigins: z.array(z.string()),
  profiles: z.array(
    z.object({
      profileId: z.string(),
      slug: z.string(),
      label: z.string(),
      tabCount: z.number(),
    }),
  ),
  refusedOrigins: z.array(RefusedOriginSchema),
});
export type StatusReport = z.infer<typeof StatusReportSchema>;

/** Request type names on the control wire. */
export const FWD = {
  hello: "fwd_hello",
  callTool: "call_tool",
  status: "status",
} as const;
