import { mcpConfig } from "@monkbrowse/config/mcp.config";
import { Peer, RequestTimeoutError } from "@monkbrowse/messaging";
import {
  type Hello,
  type HelloAck,
  type MessageType,
  PROTOCOL_VERSION,
  type RequestOf,
  type ResponseOf,
  type TabInfo,
  messageTimeouts,
  retryableMessages,
  socketMessages,
} from "@monkbrowse/protocol";
import { slugify } from "@monkbrowse/utils";

import { debugLog } from "./log";

/** One Chrome profile's connection slot, keyed by its announced profileId. */
export interface ProfileConnection {
  /** Stable uuid announced by the extension. The routing key. */
  profileId: string;
  /** The addressable name derived from the label (unique per registry). */
  slug: string;
  /**
   * True when the slug was announced by the extension (assigned by a previous
   * owner and persisted) rather than derived this session. Announced slugs
   * win collisions against derived ones — a promoted owner must rebuild the
   * same slug -> profileId map, never silently repoint a slug.
   */
  announcedSlug: boolean;
  /** Friendly display label (user-chosen, or server-assigned `chrome-N`). */
  label: string;
  /** Cosmetic Chrome profile name, best-effort. */
  chromeProfileName?: string;
  /** Live messaging peer, or null while disconnected. */
  peer: Peer | null;
  status: "connected" | "disconnected";
  connectedAt: number | null;
  /** Last known tab enumeration for this profile. */
  tabs: Map<number, TabInfo>;
}

/**
 * Holds one {@link ProfileConnection} per profileId. All profiles share one
 * WebSocket port; identity comes from the hello, so a new connection never
 * evicts a different profile and nothing is ever rejected as "in use" — only
 * a reconnect of the same profileId replaces its own socket.
 */
export class ConnectionRegistry {
  private readonly byProfileId = new Map<string, ProfileConnection>();
  /**
   * slug -> profileId. Superseded slugs (after a label edit or a collision
   * steal) stay in the map pointing at their original profile for this
   * owner's lifetime: an in-flight conversation either reaches the same
   * profile or gets a clear "unknown profile" error — never a misroute.
   */
  private readonly bySlug = new Map<string, string>();
  private lastUsedProfileId: string | null = null;
  /** False when a rival process holds the extension port (listener reports). */
  private extensionPortBound = true;

  constructor(
    private readonly extensionPort: number,
    readonly serverVersion: string,
  ) {}

  get(profileId: string): ProfileConnection | undefined {
    return this.byProfileId.get(profileId);
  }

  /** Called by the listener layer when the extension port is gained/lost. */
  setExtensionPortBound(bound: boolean): void {
    this.extensionPortBound = bound;
  }

  isExtensionPortBound(): boolean {
    return this.extensionPortBound;
  }

  listConnected(): ProfileConnection[] {
    return [...this.byProfileId.values()].filter(
      (c) => c.status === "connected",
    );
  }

  /**
   * Adopt (or reconnect) a profile. A hello whose profileId already holds a
   * slot replaces its own socket — even at the profile cap, so a flapping
   * extension can always reconnect. New profiles beyond the cap are rejected
   * (never evict a live one).
   */
  handleHello(peer: Peer, hello: Hello): HelloAck {
    const existing = this.byProfileId.get(hello.profileId);
    if (
      !existing &&
      this.listConnected().length >= mcpConfig.maxProfiles
    ) {
      return {
        ok: false,
        protocol: PROTOCOL_VERSION,
        serverVersion: this.serverVersion,
        reason: `Profile cap reached (${mcpConfig.maxProfiles} connected). Disconnect an unused profile before adding another.`,
      };
    }

    // Same profile reconnecting: drop the stale socket before swapping.
    if (existing?.peer && existing.peer !== peer) {
      try {
        existing.peer.close();
      } catch {
        // already gone
      }
    }

    const conn: ProfileConnection = existing ?? {
      profileId: hello.profileId,
      slug: "",
      announcedSlug: false,
      label: "",
      peer: null,
      status: "disconnected",
      connectedAt: null,
      tabs: new Map(),
    };

    const label =
      hello.label.trim() || conn.label || this.nextDefaultLabel();
    this.assignSlug(conn, label, slugify(hello.slug ?? ""));

    conn.label = label;
    conn.chromeProfileName = hello.chromeProfileName;
    conn.peer = peer;
    conn.status = "connected";
    conn.connectedAt = Date.now();
    conn.tabs = new Map(hello.tabs.map((t) => [t.tabId, t]));
    this.byProfileId.set(conn.profileId, conn);
    if (this.lastUsedProfileId === null) {
      this.lastUsedProfileId = conn.profileId;
    }
    debugLog(
      `[registry] profile "${conn.label}" connected as "${conn.slug}" (${conn.profileId.slice(0, 8)})`,
    );
    return {
      ok: true,
      protocol: PROTOCOL_VERSION,
      serverVersion: this.serverVersion,
      assignedLabel: conn.label,
      assignedSlug: conn.slug,
    };
  }

  /**
   * Pick (or keep) `conn`'s slug. Precedence: a slug announced by the
   * extension > the current slug when the label is unchanged > one derived
   * from the label. Collisions: an announced slug takes the name from a
   * profile that merely derived it (the loser is re-suffixed); equal-strength
   * claims tie-break by profileId sort; everything else gets `-2`, `-3`, …
   */
  private assignSlug(
    conn: ProfileConnection,
    label: string,
    announced: string,
  ): void {
    if (announced && announced === conn.slug) return; // steady state
    if (!announced && conn.slug && label === conn.label) return; // reconnect, no changes

    // A label that normalizes to nothing (symbols-only, pure emoji) falls
    // back to a server default slug instead of an empty one.
    const base =
      announced || slugify(label) || slugify(this.nextDefaultLabel());
    const holderId = this.bySlug.get(base);
    const holder = holderId ? this.byProfileId.get(holderId) : undefined;

    if (!holder || holder.profileId === conn.profileId) {
      this.setSlug(conn, base, Boolean(announced));
      return;
    }

    const incomingWins =
      Boolean(announced) &&
      (!holder.announcedSlug ||
        conn.profileId.localeCompare(holder.profileId) < 0);
    if (incomingWins) {
      this.setSlug(conn, base, true);
      // Re-suffix the previous holder; its old entry now points at us, which
      // is the exact repoint the steal is FOR (the announcer owned the name).
      this.setSlug(holder, this.uniqueSuffix(base), holder.announcedSlug);
      return;
    }
    this.setSlug(conn, this.uniqueSuffix(base), Boolean(announced));
  }

  /** First free `base-N` suffix (N >= 2). */
  private uniqueSuffix(base: string): string {
    for (let n = 2; ; n++) {
      const candidate = `${base}-${n}`;
      if (!this.bySlug.has(candidate)) return candidate;
    }
  }

  private setSlug(
    conn: ProfileConnection,
    slug: string,
    announced: boolean,
  ): void {
    conn.slug = slug;
    conn.announcedSlug = announced;
    this.bySlug.set(slug, conn.profileId);
  }

  /** Smallest `chrome-N` not already in use as a label. */
  private nextDefaultLabel(): string {
    const labels = new Set(
      [...this.byProfileId.values()].map((c) => c.label),
    );
    for (let n = 1; ; n++) {
      const label = `chrome-${n}`;
      if (!labels.has(label)) return label;
    }
  }

  /** Mark a profile disconnected — but keep the slot, slug, label, and tabs. */
  handleDisconnect(peer: Peer): void {
    const conn = this.byPeer(peer);
    if (!conn) return; // stale socket from a replaced connection
    conn.peer = null;
    conn.status = "disconnected";
    conn.connectedAt = null;
    debugLog(`[registry] profile "${conn.label}" disconnected`);
  }

  /** Refresh a profile's tab list from an extension push. */
  handleTabsChanged(peer: Peer, tabs: TabInfo[]): void {
    const conn = this.byPeer(peer);
    if (!conn) return;
    conn.tabs = new Map(tabs.map((t) => [t.tabId, t]));
  }

  private byPeer(peer: Peer): ProfileConnection | undefined {
    for (const conn of this.byProfileId.values()) {
      if (conn.peer === peer) return conn;
    }
    return undefined;
  }

  markUsed(profileId: string): void {
    this.lastUsedProfileId = profileId;
  }

  /** Map a user-facing tab slot number to a real chrome tab id, or undefined. */
  tabIdForSlot(conn: ProfileConnection, slot: number): number | undefined {
    for (const t of conn.tabs.values()) {
      if (t.slot === slot) return t.tabId;
    }
    return undefined;
  }

  /**
   * Pick the default tab when the AI omits `tab`: the active shared tab, else
   * the only shared tab. Throws (actionably) if zero or ambiguous. `conn.tabs`
   * only ever holds SHARED tabs, so this can never pick an unshared tab.
   */
  defaultSharedTab(conn: ProfileConnection): number {
    const shared = [...conn.tabs.values()];
    if (shared.length === 0) {
      throw new Error(
        `No tabs are shared with the AI in profile "${conn.label}". Open the monkbrowse popup and toggle a tab on.`,
      );
    }
    const active = shared.find((t) => t.active);
    if (active) return active.tabId;
    if (shared.length === 1) return shared[0]!.tabId;
    throw new Error(
      `Multiple tabs are shared in "${conn.label}" — say which with \`tab\` (see browser_list_tabs).`,
    );
  }

  /** Re-fetch a profile's tabs from its extension and refresh the cache. */
  async refreshTabs(conn: ProfileConnection): Promise<TabInfo[]> {
    const { tabs } = await this.send(conn, "list_tabs", {});
    conn.tabs = new Map(tabs.map((t) => [t.tabId, t]));
    return tabs;
  }

  /**
   * Resolve a `{ profile }` selector to a connected profile, in order:
   * exact profileId (the escape hatch — never shadowed by a slug), exact slug
   * (input is slugified first, so any casing/spacing of the label lands),
   * unique slug prefix, unique profileId prefix. Ambiguity and misses throw
   * with the candidates listed.
   */
  resolveProfile(selector?: string): ProfileConnection {
    if (selector !== undefined && selector !== "") {
      const conn = this.matchSelector(selector);
      if (!conn) {
        throw new Error(
          `No profile matches "${selector}". ${this.candidatesHint()}`,
        );
      }
      if (conn.status !== "connected") {
        throw new Error(this.noConnectionMessage(conn));
      }
      return conn;
    }

    const connected = this.listConnected();
    if (connected.length === 1) {
      return connected[0]!;
    }
    if (this.lastUsedProfileId !== null) {
      const last = this.byProfileId.get(this.lastUsedProfileId);
      if (last && last.status === "connected") {
        return last;
      }
    }
    if (connected.length === 0) {
      throw new Error(this.noProfilesMessage());
    }
    throw new Error(
      `Multiple profiles are connected — specify which with the "profile" argument. ${this.candidatesHint()}`,
    );
  }

  private matchSelector(selector: string): ProfileConnection | undefined {
    const byId = this.byProfileId.get(selector);
    if (byId) return byId;

    const slug = slugify(selector);
    const bySlug = slug ? this.bySlug.get(slug) : undefined;
    if (bySlug) return this.byProfileId.get(bySlug);

    if (slug) {
      const prefixIds = new Set(
        [...this.bySlug.entries()]
          .filter(([s]) => s.startsWith(slug))
          .map(([, id]) => id),
      );
      if (prefixIds.size === 1) {
        return this.byProfileId.get([...prefixIds][0]!);
      }
      if (prefixIds.size > 1) {
        throw new Error(
          `"${selector}" matches several profiles. ${this.candidatesHint()}`,
        );
      }
    }

    const idMatches = [...this.byProfileId.keys()].filter((id) =>
      id.startsWith(selector),
    );
    if (idMatches.length === 1) return this.byProfileId.get(idMatches[0]!);
    if (idMatches.length > 1) {
      throw new Error(
        `"${selector}" matches several profiles. ${this.candidatesHint()}`,
      );
    }
    return undefined;
  }

  /** Send a request to a profile's extension and return the typed response. */
  async send<T extends MessageType>(
    conn: ProfileConnection,
    type: T,
    payload: RequestOf<T>,
    opts: { timeoutMs?: number } = {},
  ): Promise<ResponseOf<T>> {
    const timeoutMs =
      opts.timeoutMs ?? messageTimeouts[type] ?? mcpConfig.defaultTimeoutMs;

    const doSend = async (): Promise<ResponseOf<T>> => {
      // Re-check on every attempt: the profile may have disconnected between the
      // first request's timeout and the retry (else `conn.peer!` would throw).
      if (!conn.peer || conn.status !== "connected") {
        throw new Error(this.noConnectionMessage(conn));
      }
      const raw = await conn.peer.request(type, payload, { timeoutMs });
      const schema = socketMessages[type].response;
      return schema.parse(raw) as ResponseOf<T>;
    };

    try {
      return await doSend();
    } catch (err) {
      if (err instanceof RequestTimeoutError && retryableMessages.has(type)) {
        return await doSend();
      }
      throw err;
    }
  }

  closeAll(): void {
    for (const conn of this.byProfileId.values()) {
      conn.peer?.close();
    }
  }

  private candidatesHint(): string {
    const connected = this.listConnected();
    if (connected.length === 0) {
      return "No profiles are currently connected.";
    }
    const list = connected
      .map((c) => `${c.slug} (${c.profileId.slice(0, 8)})`)
      .join(", ");
    return `Connected profiles: ${list}.`;
  }

  private noConnectionMessage(conn: ProfileConnection): string {
    if (!this.extensionPortBound) {
      return this.portTakenMessage();
    }
    return `Profile "${conn.label}" is not connected. Open the Monkbrowse extension in that Chrome profile and click Connect.`;
  }

  private noProfilesMessage(): string {
    if (!this.extensionPortBound) {
      return this.portTakenMessage();
    }
    return "No browser profile is connected. Open the Monkbrowse extension in a Chrome profile and click Connect.";
  }

  private portTakenMessage(): string {
    return `This monkbrowse server could not bind its extension port (:${this.extensionPort}) — another process is holding it (usually another monkbrowse server, or a port forward into a VM), so extensions are connected to that one instead. Stop the other process (this instance retries the port every few seconds and will take over), or use the instance that owns the port.`;
  }
}
