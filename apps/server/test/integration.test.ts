import { afterEach, describe, expect, test } from "bun:test";
import { WebSocket } from "ws";

import { Peer } from "@monkbrowse/messaging";
import { type Hello, type HelloAck, PROTOCOL_VERSION } from "@monkbrowse/protocol";

import { TargetQueueManager } from "../src/queue";
import { ConnectionRegistry } from "../src/registry";
import { type ToolContext, toolHandlers } from "../src/tools";
import { wsToPeerSocket } from "../src/ws-adapter";
import { startListeners } from "../src/ws-server";

let uniquePort = 19230;
function nextPort(): number {
  return uniquePort++;
}

/** The allow-listed "installed extension" origin every fake profile presents. */
const TEST_EXT_ID = "a".repeat(32);
const TEST_ORIGIN = `chrome-extension://${TEST_EXT_ID}`;
const ALLOWED = new Set([TEST_ORIGIN]);

interface Server {
  ctx: ToolContext;
  close: () => void;
}

async function startServer(port: number): Promise<Server> {
  const registry = new ConnectionRegistry(port, "test");
  const queue = new TargetQueueManager();
  const listeners = await startListeners(registry, port, "127.0.0.1", ALLOWED);
  return {
    ctx: { registry, queue },
    close: () => {
      registry.closeAll();
      listeners.close();
    },
  };
}

interface FakeProfile {
  peer: Peer;
  seen: string[];
  seenTabs: (number | undefined)[];
  ack: HelloAck;
}

/** Connect a simulated extension: WebSocket + Peer that answers wire requests. */
function connectProfile(
  port: number,
  profileId: string,
  label: string,
  opts: { slug?: string; origin?: string | null } = {},
): Promise<FakeProfile> {
  const tabs = [
    { tabId: 101, slot: 1, url: `https://${label}.example`, title: label, active: true, windowId: 1 },
    { tabId: 102, slot: 2, url: "https://other.example", title: "Other", active: false, windowId: 1 },
  ];
  const seen: string[] = [];
  const seenTabs: (number | undefined)[] = [];
  const exec = (type: string, payload: Record<string, unknown>) => {
    seen.push(type);
    seenTabs.push(payload.tabId as number | undefined);
    const tabId = (payload.tabId as number | undefined) ?? 101;
    switch (type) {
      case "list_tabs":
        return { tabs };
      case "browser_snapshot":
        return { tabId, url: `https://${label}.example`, title: label, snapshot: `- link "${label}" [ref=e1]` };
      case "getUrl":
        return { tabId, url: `https://${label}.example` };
      case "getTitle":
        return { tabId, title: label };
      case "browser_screenshot":
        return { tabId, data: "AAAA" };
      case "browser_get_console_logs":
        return { tabId, logs: [] };
      case "browser_switch_tab":
        return { activeTabId: tabId };
      default:
        return { tabId };
    }
  };
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (opts.origin !== null) headers.origin = opts.origin ?? TEST_ORIGIN;
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers });
    ws.on("error", reject);
    ws.on("open", async () => {
      const peer = new Peer(wsToPeerSocket(ws), {
        onRequest: (type, payload) => exec(type, (payload as Record<string, unknown>) ?? {}),
      });
      const hello: Hello = {
        protocol: PROTOCOL_VERSION,
        profileId,
        label,
        slug: opts.slug,
        extVersion: "0.3.0",
        tabs,
      };
      try {
        const ack = (await peer.request("hello", hello, { timeoutMs: 3000 })) as HelloAck;
        resolve({ peer, seen, seenTabs, ack });
      } catch (err) {
        ws.close();
        reject(err as Error);
      }
    });
  });
}

function textOf(result: { content: { text?: string }[] }): string {
  return result.content.map((c) => c.text ?? "").join("\n");
}

let current: Server | null = null;
afterEach(() => {
  current?.close();
  current = null;
});

describe("server integration (real WS + Peer + tools, ONE port)", () => {
  test("handshake + list_tabs for one profile", async () => {
    const port = nextPort();
    current = await startServer(port);
    const { ack } = await connectProfile(port, "uuid-a", "Work");
    expect(ack.ok).toBe(true);
    if (ack.ok) expect(ack.assignedSlug).toBe("work");

    const r = await toolHandlers.browser_list_tabs!(current.ctx, {});
    const text = textOf(r);
    expect(text).toContain("Work");
    expect(text).toContain('"work"'); // the addressable slug is shown
    expect(text).toContain("1."); // slot-numbered tabs
  });

  test("MANY profiles coexist on the same socket port — the new guarantee", async () => {
    const port = nextPort();
    current = await startServer(port);
    const a = await connectProfile(port, "uuid-a", "Work");
    const b = await connectProfile(port, "uuid-b", "Home");
    const c = await connectProfile(port, "uuid-c", "Test");
    expect([a.ack.ok, b.ack.ok, c.ack.ok]).toEqual([true, true, true]);

    const text = textOf(await toolHandlers.browser_list_tabs!(current.ctx, {}));
    expect(text).toContain("Work");
    expect(text).toContain("Home");
    expect(text).toContain("Test");
  });

  test("addressing by slug routes to the named profile", async () => {
    const port = nextPort();
    current = await startServer(port);
    const a = await connectProfile(port, "uuid-a", "Work");
    const b = await connectProfile(port, "uuid-b", "Home");

    const r = await toolHandlers.browser_navigate!(current.ctx, {
      profile: "home",
      url: "https://home.example",
    });
    // snapshot title comes from the fake it was routed to
    expect(textOf(r)).toContain("Home");
    expect(b.seen).toContain("browser_navigate");
    expect(a.seen).not.toContain("browser_navigate");
  });

  test("addressing by tab slot resolves to the right chrome tab id", async () => {
    const port = nextPort();
    current = await startServer(port);
    const a = await connectProfile(port, "uuid-a", "Work");
    // slot 2 -> tabId 102 in the fake's tabs
    await toolHandlers.browser_snapshot!(current.ctx, { profile: "work", tab: 2 });
    expect(a.seenTabs).toContain(102);
    expect(a.seenTabs).not.toContain(101);
  });

  test("concurrent calls to two profiles both succeed", async () => {
    const port = nextPort();
    current = await startServer(port);
    await connectProfile(port, "uuid-a", "Work");
    await connectProfile(port, "uuid-b", "Home");
    const [ra, rb] = await Promise.all([
      toolHandlers.browser_snapshot!(current.ctx, { profile: "work" }),
      toolHandlers.browser_snapshot!(current.ctx, { profile: "home" }),
    ]);
    expect(textOf(ra)).toContain("Work");
    expect(textOf(rb)).toContain("Home");
  });

  test("reconnect with the same profileId replaces its own socket", async () => {
    const port = nextPort();
    current = await startServer(port);
    const first = await connectProfile(port, "uuid-a", "Work");
    first.peer.close();
    await new Promise((r) => setTimeout(r, 50));
    const again = await connectProfile(port, "uuid-a", "Work", { slug: "work" });
    expect(again.ack.ok).toBe(true);
    if (again.ack.ok) expect(again.ack.assignedSlug).toBe("work");
    expect(current.ctx.registry.listConnected().length).toBe(1);
  });

  test("a legacy (0.2-shaped) hello gets a parseable 'update the extension' rejection", async () => {
    const port = nextPort();
    current = await startServer(port);
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { origin: TEST_ORIGIN },
    });
    const ack = await new Promise<Record<string, unknown>>((resolve, reject) => {
      ws.on("error", reject);
      ws.on("open", async () => {
        const peer = new Peer(wsToPeerSocket(ws));
        resolve(
          (await peer.request(
            "hello",
            // Exactly what a 0.2 extension sends: no protocol, no slug.
            { profileId: "uuid-old", label: "Old", extVersion: "0.2.1", tabs: [] },
            { timeoutMs: 3000 },
          )) as Record<string, unknown>,
        );
      });
    });
    expect(ack.ok).toBe(false);
    expect(String(ack.reason)).toMatch(/[Uu]pdate the extension/);
    // The fields the 0.2 ack parser requires are all present.
    expect(typeof ack.assignedPort).toBe("number");
    expect(typeof ack.serverVersion).toBe("string");
  });
});

describe("extension-port origin gate", () => {
  test("a web-page origin is dropped before the handshake", async () => {
    const port = nextPort();
    current = await startServer(port);
    await expect(
      connectProfile(port, "uuid-x", "Evil", { origin: "https://evil.example" }),
    ).rejects.toThrow();
    expect(current.ctx.registry.listConnected().length).toBe(0);
  });

  test("a non-allow-listed extension id is dropped too", async () => {
    const port = nextPort();
    current = await startServer(port);
    await expect(
      connectProfile(port, "uuid-x", "Rogue", {
        origin: `chrome-extension://${"b".repeat(32)}`,
      }),
    ).rejects.toThrow();
    expect(current.ctx.registry.listConnected().length).toBe(0);
  });

  test("a missing origin (native client) is dropped as well", async () => {
    const port = nextPort();
    current = await startServer(port);
    await expect(
      connectProfile(port, "uuid-x", "Native", { origin: null }),
    ).rejects.toThrow();
    expect(current.ctx.registry.listConnected().length).toBe(0);
  });
});

describe("extension port taken: loud errors + rebind retry", () => {
  test("port taken -> tools explain the rival instance, then rebind heals", async () => {
    const port = nextPort();
    // A rival process (e.g. another monkbrowse server) already owns the port.
    const rivalRegistry = new ConnectionRegistry(port, "rival");
    const rival = await startListeners(rivalRegistry, port, "127.0.0.1", ALLOWED, 50);
    expect(rival.server).not.toBeNull();

    const registry = new ConnectionRegistry(port, "test");
    const listeners = await startListeners(registry, port, "127.0.0.1", ALLOWED, 50);
    try {
      // Half-alive, but no longer silent: the error names the real cause.
      expect(listeners.server).toBeNull();
      expect(() => registry.resolveProfile()).toThrow(/could not bind/);

      // The rival exits; the retry loop must reclaim the port.
      rival.close();
      const deadline = Date.now() + 3_000;
      while (listeners.server === null && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(listeners.server).not.toBeNull();

      // And a real extension handshake now lands on THIS instance.
      const { ack, peer } = await connectProfile(port, "uuid-a", "Work");
      expect(ack.ok).toBe(true);
      expect(registry.listConnected().length).toBe(1);
      peer.close();
    } finally {
      listeners.close();
      rival.close();
    }
  });
});
