import { z } from "zod";

import { TabInfoSchema } from "./tabs";

/**
 * Control messages that are initiated by the EXTENSION rather than the server.
 * `hello` is a request (server replies with `hello_ack`); `tabs_changed` is a
 * fire-and-forget notification.
 */

/**
 * Wire protocol version, bumped on breaking changes to these shapes. The
 * hello carries it and the ack echoes the server's; a mismatch on either
 * side is rejected with a message naming both numbers — never best-effort.
 * 1 = the single-port model (0.3): identity is profileId, ports are gone.
 */
export const PROTOCOL_VERSION = 1;

export const HelloSchema = z.object({
  /** See {@link PROTOCOL_VERSION}. */
  protocol: z.number().int(),
  /** Stable per-profile uuid, persisted in chrome.storage.local. */
  profileId: z.string(),
  /** Friendly label chosen in the options UI ("" lets the server assign one). */
  label: z.string(),
  /**
   * The slug a previous owner assigned (persisted by the extension), so a
   * restarted/promoted owner rebuilds the same slug -> profileId map from the
   * extensions themselves.
   */
  slug: z.string().optional(),
  /** Cosmetic Chrome profile name, best-effort. */
  chromeProfileName: z.string().optional(),
  /** Extension version. */
  extVersion: z.string(),
  /** Initial tab enumeration so browser_list_tabs works immediately. */
  tabs: z.array(TabInfoSchema),
});
export type Hello = z.infer<typeof HelloSchema>;

/**
 * Lenient pre-parse of a hello, applied BEFORE {@link HelloSchema} so even a
 * legacy (pre-protocol-field) hello gets an explicit, parseable rejection ack
 * instead of a silent schema error.
 */
export const HelloProbeSchema = z
  .object({ protocol: z.number().int().optional() })
  .passthrough();

export const HelloAckSchema = z.union([
  z.object({
    ok: z.literal(true),
    /** The server's {@link PROTOCOL_VERSION}. */
    protocol: z.number().int(),
    serverVersion: z.string(),
    /** Server-chosen display label (the hello's, or a generated default). */
    assignedLabel: z.string(),
    /** The slug this profile is addressable by; persist and re-announce it. */
    assignedSlug: z.string(),
  }),
  z.object({
    ok: z.literal(false),
    protocol: z.number().int(),
    serverVersion: z.string(),
    /** Why the connection was rejected. */
    reason: z.string().min(1),
  }),
]);
export type HelloAck = z.infer<typeof HelloAckSchema>;

export const TabsChangedSchema = z.object({
  tabs: z.array(TabInfoSchema),
});
export type TabsChanged = z.infer<typeof TabsChangedSchema>;

/** Reserved request/notify type names used on the wire. */
export const CONTROL = {
  hello: "hello",
  tabsChanged: "tabs_changed",
} as const;
