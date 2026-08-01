/**
 * Runtime configuration shared by the server and the extension.
 *
 * Port model: ONE PORT FOR EVERYTHING. Every Chrome profile's extension
 * connects to `extensionPort`; identity is the `profileId` announced in the
 * hello, not the socket it arrived on. `controlPort` carries the owner
 * election between monkbrowse processes.
 */
export const mcpConfig = {
  /** The one extension WebSocket port. All profiles, all installs connect here. */
  extensionPort: 9222,

  /** Bound host for every WebSocket listener. Localhost only. */
  host: "127.0.0.1",

  /**
   * Owner-election port. The first monkbrowse process to bind it becomes the
   * owner; later processes connect to it and forward their sessions' tool
   * calls to the owner.
   */
  controlPort: 9219,

  /** Server -> extension liveness ping interval (ms). */
  pingIntervalMs: 10_000,
  /** Missed pongs before the server considers a socket dead. */
  maxMissedPongs: 3,

  /** Default request timeout when a message type has no specific override (ms). */
  defaultTimeoutMs: 30_000,

  /** Hard cap on concurrently connected profiles (reject new, never evict). */
  maxProfiles: 32,
  /** Cap on sockets that have not completed hello yet (the pending pool). */
  maxPendingSockets: 16,

  errors: {
    /** Marker the extension returns when it has no tab to act on. */
    noConnectedTab: "No connected tab",
  },
} as const;

export type McpConfig = typeof mcpConfig;
