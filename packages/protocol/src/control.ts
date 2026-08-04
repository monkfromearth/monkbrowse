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

/** Request type names on the control wire. */
export const FWD = {
  hello: "fwd_hello",
  callTool: "call_tool",
} as const;
