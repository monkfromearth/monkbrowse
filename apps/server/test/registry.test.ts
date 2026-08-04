import { beforeEach, describe, expect, test } from "bun:test";

import { type Peer, RequestTimeoutError } from "@monkbrowse/messaging";
import { type Hello, PROTOCOL_VERSION } from "@monkbrowse/protocol";

import { ConnectionRegistry } from "../src/registry";

const PORT = 9222;

function hello(
  profileId: string,
  label: string,
  extra: Partial<Hello> = {},
): Hello {
  return {
    protocol: PROTOCOL_VERSION,
    profileId,
    label,
    extVersion: "0.3.0",
    tabs: [],
    ...extra,
  };
}

/** Minimal fake Peer whose request() is driven by `handler`. */
function fakePeer(
  handler: (type: string, payload: unknown) => Promise<unknown> = async () => ({}),
): Peer & { closed: boolean } {
  const p = {
    closed: false,
    request: (t: string, pl: unknown) => handler(t, pl),
    notify: () => {},
    ping: async () => {},
    rejectAllPending: () => {},
    close() {
      p.closed = true;
    },
  };
  return p as unknown as Peer & { closed: boolean };
}

function slugOf(reg: ConnectionRegistry, profileId: string): string {
  return reg.get(profileId)!.slug;
}

describe("ConnectionRegistry — handshake (profileId keying)", () => {
  let reg: ConnectionRegistry;
  beforeEach(() => {
    reg = new ConnectionRegistry(PORT, "test");
  });

  test("adopts a fresh profile and acks its label + slug", () => {
    const ack = reg.handleHello(fakePeer(), hello("uuid-a", "Work Laptop 💻"));
    expect(ack).toMatchObject({
      ok: true,
      protocol: PROTOCOL_VERSION,
      assignedLabel: "Work Laptop 💻",
      assignedSlug: "work-laptop",
    });
    expect(reg.get("uuid-a")!.status).toBe("connected");
  });

  test("many profiles coexist on the one socket port (no eviction, no rejection)", () => {
    expect(reg.handleHello(fakePeer(), hello("uuid-a", "Work")).ok).toBe(true);
    expect(reg.handleHello(fakePeer(), hello("uuid-b", "Home")).ok).toBe(true);
    expect(reg.handleHello(fakePeer(), hello("uuid-c", "Test")).ok).toBe(true);
    expect(reg.listConnected().length).toBe(3);
  });

  test("same profileId reconnecting replaces its own socket, closes the stale peer", () => {
    const first = fakePeer();
    reg.handleHello(
      first,
      hello("uuid-a", "Work", {
        tabs: [{ tabId: 1, slot: 1, url: "u", title: "t", active: true, windowId: 1 }],
      }),
    );
    const second = fakePeer();
    const ack = reg.handleHello(second, hello("uuid-a", "Work"));
    expect(ack.ok).toBe(true);
    expect(first.closed).toBe(true);
    expect(reg.get("uuid-a")!.peer).toBe(second);
    expect(reg.listConnected().length).toBe(1);
  });

  test("empty labels get unique server defaults (chrome-1, chrome-2)", () => {
    const a = reg.handleHello(fakePeer(), hello("uuid-a", ""));
    const b = reg.handleHello(fakePeer(), hello("uuid-b", "   "));
    expect(a).toMatchObject({ ok: true, assignedLabel: "chrome-1", assignedSlug: "chrome-1" });
    expect(b).toMatchObject({ ok: true, assignedLabel: "chrome-2", assignedSlug: "chrome-2" });
  });

  test("a symbols-only label falls back to a server default slug, keeps the label", () => {
    const ack = reg.handleHello(fakePeer(), hello("uuid-a", "💻💻"));
    expect(ack).toMatchObject({ ok: true, assignedLabel: "💻💻", assignedSlug: "chrome-1" });
  });

  test("profile cap: new profiles rejected, same-id reconnect still replaces", () => {
    for (let i = 0; i < 32; i++) {
      expect(reg.handleHello(fakePeer(), hello(`uuid-${i}`, `P${i}`)).ok).toBe(true);
    }
    const over = reg.handleHello(fakePeer(), hello("uuid-fresh", "New"));
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.reason).toMatch(/cap/i);
    // A flapping extension can always reconnect, even at the cap.
    const again = reg.handleHello(fakePeer(), hello("uuid-3", "P3"));
    expect(again.ok).toBe(true);
  });
});

describe("ConnectionRegistry — slugs", () => {
  let reg: ConnectionRegistry;
  beforeEach(() => {
    reg = new ConnectionRegistry(PORT, "test");
  });

  test("derived slug collisions get numeric suffixes in connection order", () => {
    reg.handleHello(fakePeer(), hello("uuid-a", "Work"));
    reg.handleHello(fakePeer(), hello("uuid-b", "work "));
    reg.handleHello(fakePeer(), hello("uuid-c", "WORK"));
    expect(slugOf(reg, "uuid-a")).toBe("work");
    expect(slugOf(reg, "uuid-b")).toBe("work-2");
    expect(slugOf(reg, "uuid-c")).toBe("work-3");
  });

  test("an announced slug survives an owner restart even when a rival derived it first", () => {
    // Fresh owner: profile B (merely deriving "work") connects before profile
    // A, which had "work" ASSIGNED by the previous owner and re-announces it.
    reg.handleHello(fakePeer(), hello("uuid-b", "Work"));
    const a = reg.handleHello(
      fakePeer(),
      hello("uuid-a", "Work", { slug: "work" }),
    );
    expect(a.ok && a.assignedSlug).toBe("work"); // the announcer owns the name
    expect(slugOf(reg, "uuid-b")).toBe("work-2"); // the deriver is re-suffixed
    // The old name still routes to the SAME profile it did before the steal.
    expect(reg.resolveProfile("work").profileId).toBe("uuid-a");
  });

  test("two announced claims tie-break deterministically by profileId sort", () => {
    reg.handleHello(fakePeer(), hello("uuid-z", "Work", { slug: "work" }));
    const a = reg.handleHello(
      fakePeer(),
      hello("uuid-a", "Work", { slug: "work" }),
    );
    expect(a.ok && a.assignedSlug).toBe("work"); // uuid-a sorts first
    expect(slugOf(reg, "uuid-z")).toBe("work-2");
  });

  test("a reconnect with the same label keeps the same slug", () => {
    reg.handleHello(fakePeer(), hello("uuid-a", "Work"));
    const again = reg.handleHello(fakePeer(), hello("uuid-a", "Work"));
    expect(again.ok && again.assignedSlug).toBe("work");
  });

  test("a label edit re-slugs; the old slug stays reserved for the same profile", () => {
    reg.handleHello(fakePeer(), hello("uuid-a", "Work"));
    const ack = reg.handleHello(fakePeer(), hello("uuid-a", "Deep Focus"));
    expect(ack.ok && ack.assignedSlug).toBe("deep-focus");
    // An in-flight conversation using the old name reaches the same profile.
    expect(reg.resolveProfile("work").profileId).toBe("uuid-a");
  });
});

describe("ConnectionRegistry — resolveProfile", () => {
  let reg: ConnectionRegistry;
  beforeEach(() => {
    reg = new ConnectionRegistry(PORT, "test");
    reg.handleHello(fakePeer(), hello("aaaa-1111", "Work Laptop"));
    reg.handleHello(fakePeer(), hello("bbbb-2222", "Personal"));
  });

  test("by exact slug, whatever the casing/spacing typed", () => {
    expect(reg.resolveProfile("work-laptop").profileId).toBe("aaaa-1111");
    expect(reg.resolveProfile("Work Laptop").profileId).toBe("aaaa-1111");
  });

  test("by exact profileId (the escape hatch)", () => {
    expect(reg.resolveProfile("bbbb-2222").slug).toBe("personal");
  });

  test("by unique slug prefix", () => {
    expect(reg.resolveProfile("per").profileId).toBe("bbbb-2222");
  });

  test("by unique profileId prefix", () => {
    expect(reg.resolveProfile("aaaa").profileId).toBe("aaaa-1111");
  });

  test("an ambiguous prefix throws with the candidates listed", () => {
    reg.handleHello(fakePeer(), hello("cccc-3333", "Work Desktop"));
    expect(() => reg.resolveProfile("work")).toThrow(/matches several/);
    expect(() => reg.resolveProfile("work")).toThrow(/work-laptop \(aaaa-111/);
  });

  test("an exact slug is never treated as a prefix", () => {
    reg.handleHello(fakePeer(), hello("cccc-3333", "Work Laptop Old"));
    // "work-laptop" prefixes both, but matches one exactly — no ambiguity.
    expect(reg.resolveProfile("work-laptop").profileId).toBe("aaaa-1111");
  });

  test("focused = most recently used when several are connected", () => {
    reg.markUsed("bbbb-2222");
    expect(reg.resolveProfile().profileId).toBe("bbbb-2222");
  });

  test("unknown selector throws with candidates", () => {
    expect(() => reg.resolveProfile("zzz")).toThrow(/No profile matches/);
  });

  test("a disconnected explicit target throws an actionable message", () => {
    reg.handleDisconnect(reg.get("aaaa-1111")!.peer as Peer);
    expect(() => reg.resolveProfile("work-laptop")).toThrow(/not connected/i);
  });

  test("no profiles connected throws", () => {
    const empty = new ConnectionRegistry(PORT, "test");
    expect(() => empty.resolveProfile()).toThrow(/No browser profile/);
  });
});

describe("ConnectionRegistry — disconnect", () => {
  test("disconnect keeps the record (slug, label, tabs) but drops the peer", () => {
    const reg = new ConnectionRegistry(PORT, "test");
    const peer = fakePeer();
    reg.handleHello(
      peer,
      hello("uuid-a", "Work", {
        tabs: [{ tabId: 1, slot: 1, url: "u", title: "t", active: true, windowId: 1 }],
      }),
    );
    reg.handleDisconnect(peer);
    const conn = reg.get("uuid-a")!;
    expect(conn.status).toBe("disconnected");
    expect(conn.peer).toBeNull();
    expect(conn.label).toBe("Work");
    expect(conn.slug).toBe("work");
    expect(conn.tabs.size).toBe(1);
  });

  test("a stale peer's disconnect is ignored", () => {
    const reg = new ConnectionRegistry(PORT, "test");
    const first = fakePeer();
    reg.handleHello(first, hello("uuid-a", "Work"));
    const second = fakePeer();
    reg.handleHello(second, hello("uuid-a", "Work")); // reconnect
    reg.handleDisconnect(first); // stale
    expect(reg.get("uuid-a")!.status).toBe("connected");
    expect(reg.get("uuid-a")!.peer).toBe(second);
  });
});

describe("ConnectionRegistry — extension-port awareness", () => {
  test("port bound (the default assumption) keeps the generic messages", () => {
    const reg = new ConnectionRegistry(PORT, "test");
    expect(() => reg.resolveProfile()).toThrow(/No browser profile/);
  });

  test("port lost blames the rival process, not the extension", () => {
    const reg = new ConnectionRegistry(PORT, "test");
    reg.setExtensionPortBound(false);
    expect(() => reg.resolveProfile()).toThrow(/could not bind/);
  });

  test("reclaiming the port restores the generic messages", () => {
    const reg = new ConnectionRegistry(PORT, "test");
    reg.setExtensionPortBound(false);
    reg.setExtensionPortBound(true); // the rebind retry won it back
    expect(() => reg.resolveProfile()).toThrow(/No browser profile/);
  });
});

describe("ConnectionRegistry — tab resolution", () => {
  const tab = (tabId: number, slot: number, active = false) => ({
    tabId,
    slot,
    url: "u",
    title: "t",
    active,
    windowId: 1,
  });
  function connWith(tabs: ReturnType<typeof tab>[]) {
    const reg = new ConnectionRegistry(PORT, "test");
    reg.handleHello(fakePeer(), hello("a", "Work", { tabs }));
    return { reg, conn: reg.get("a")! };
  }

  test("tabIdForSlot maps a slot number to a chrome tab id", () => {
    const { reg, conn } = connWith([tab(101, 1, true), tab(102, 2)]);
    expect(reg.tabIdForSlot(conn, 2)).toBe(102);
    expect(reg.tabIdForSlot(conn, 9)).toBeUndefined();
  });

  test("defaultSharedTab prefers the active shared tab", () => {
    const { reg, conn } = connWith([tab(101, 1), tab(102, 2, true)]);
    expect(reg.defaultSharedTab(conn)).toBe(102);
  });

  test("defaultSharedTab uses the only shared tab when none is active", () => {
    const { reg, conn } = connWith([tab(101, 1)]);
    expect(reg.defaultSharedTab(conn)).toBe(101);
  });

  test("defaultSharedTab throws when nothing is shared", () => {
    const { reg, conn } = connWith([]);
    expect(() => reg.defaultSharedTab(conn)).toThrow(/No tabs are shared/);
  });

  test("defaultSharedTab throws when ambiguous (many shared, none active)", () => {
    const { reg, conn } = connWith([tab(101, 1), tab(102, 2)]);
    expect(() => reg.defaultSharedTab(conn)).toThrow(/say which/);
  });
});

describe("ConnectionRegistry — send", () => {
  const okSnapshot = {
    tabId: 1,
    url: "https://x.com",
    title: "X",
    snapshot: "- link [ref=e1]",
  };

  test("validates and returns the response", async () => {
    const reg = new ConnectionRegistry(PORT, "test");
    reg.handleHello(fakePeer(async () => okSnapshot), hello("a", "Work"));
    const res = await reg.send(reg.get("a")!, "browser_snapshot", {});
    expect(res).toMatchObject({ tabId: 1, title: "X" });
  });

  test("retries an idempotent read once on timeout", async () => {
    let calls = 0;
    const reg = new ConnectionRegistry(PORT, "test");
    reg.handleHello(
      fakePeer(async () => {
        calls++;
        if (calls === 1) throw new RequestTimeoutError("browser_snapshot", 10);
        return okSnapshot;
      }),
      hello("a", "Work"),
    );
    const res = await reg.send(reg.get("a")!, "browser_snapshot", {});
    expect(calls).toBe(2);
    expect(res).toMatchObject({ tabId: 1 });
  });

  test("does NOT retry a mutating action on timeout", async () => {
    let calls = 0;
    const reg = new ConnectionRegistry(PORT, "test");
    reg.handleHello(
      fakePeer(async () => {
        calls++;
        throw new RequestTimeoutError("browser_click", 10);
      }),
      hello("a", "Work"),
    );
    await expect(
      reg.send(reg.get("a")!, "browser_click", { ref: "e1", element: "x" }),
    ).rejects.toBeInstanceOf(RequestTimeoutError);
    expect(calls).toBe(1);
  });

  test("sending to a disconnected profile throws", async () => {
    const reg = new ConnectionRegistry(PORT, "test");
    const peer = fakePeer();
    reg.handleHello(peer, hello("a", "Work"));
    reg.handleDisconnect(peer);
    await expect(reg.send(reg.get("a")!, "getUrl", {})).rejects.toThrow(
      /not connected/i,
    );
  });
});
