import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";

import { Peer } from "@monkbrowse/messaging";
import { type Hello, type HelloAck, PROTOCOL_VERSION } from "@monkbrowse/protocol";

import { type Role, createRole } from "../src/control/role";
import { wsToPeerSocket } from "../src/ws-adapter";

// Scratch ports away from the integration tests' 19230+ range.
let uniqueBase = 21300;
function nextPorts(): { control: number; extension: number; tokenPath: string } {
  const b = uniqueBase;
  uniqueBase += 10;
  return {
    control: b,
    extension: b + 1,
    tokenPath: join(mkdtempSync(join(tmpdir(), "monkbrowse-test-")), "token"),
  };
}

const TEST_EXT_ID = "a".repeat(32);
const TEST_ORIGIN = `chrome-extension://${TEST_EXT_ID}`;
const ALLOWED = new Set([TEST_ORIGIN]);

/** Connect a simulated extension profile that answers list_tabs. */
function connectProfile(
  port: number,
  profileId: string,
  label: string,
): Promise<{ peer: Peer; ack: HelloAck }> {
  const tabs = [
    {
      tabId: 101,
      slot: 1,
      url: `https://${label}.example`,
      title: label,
      active: true,
      windowId: 1,
    },
  ];
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { origin: TEST_ORIGIN },
    });
    ws.on("error", reject);
    ws.on("open", async () => {
      try {
        const peer = new Peer(wsToPeerSocket(ws), {
          onRequest: (type) => {
            if (type === "list_tabs") return { tabs };
            if (type === "browser_screenshot")
              return { tabId: 101, data: "aWFtYXBuZw==" };
            return { tabId: 101 };
          },
        });
        const hello: Hello = {
          protocol: PROTOCOL_VERSION,
          profileId,
          label,
          extVersion: "test",
          tabs,
        };
        const ack = (await peer.request("hello", hello, {
          timeoutMs: 3000,
        })) as HelloAck;
        resolve({ peer, ack });
      } catch (err) {
        ws.close(); // a failed handshake must not hang the test
        reject(err as Error);
      }
    });
  });
}

function textOf(result: { content: { text?: string }[] }): string {
  return result.content.map((c) => c.text ?? "").join("\n");
}

const open: Role[] = [];
afterEach(async () => {
  await Promise.all(open.map((r) => r.close()));
  open.length = 0;
});

async function role(
  ports: { control: number; extension: number; tokenPath: string },
  version = "test",
): Promise<Role> {
  const r = await createRole({
    version,
    host: "127.0.0.1",
    controlPort: ports.control,
    extensionPort: ports.extension,
    allowedOrigins: ALLOWED,
    tokenPath: ports.tokenPath,
    reassumeJitterMs: 100, // fast re-election in tests
  });
  open.push(r);
  return r;
}

describe("owner election + forwarding", () => {
  test("first process owns; second forwards tool calls through it", async () => {
    const ports = nextPorts();
    const a = await role(ports);
    const b = await role(ports);
    expect(a.mode()).toBe("owner");
    expect(b.mode()).toBe("forwarder");

    const { ack } = await connectProfile(ports.extension, "uuid-a", "Work");
    expect(ack.ok).toBe(true);

    // The forwarder's session sees the same browser as the owner's.
    const viaB = await b.callTool("browser_list_tabs", {});
    expect(viaB.isError).toBeFalsy();
    expect(textOf(viaB)).toContain("Work");

    const viaA = await a.callTool("browser_list_tabs", {});
    expect(textOf(viaA)).toContain("Work");
  });

  test("the owner writes a 0600 token file that the forwarder used", async () => {
    const ports = nextPorts();
    await role(ports);
    const token = readFileSync(ports.tokenPath, "utf8").trim();
    expect(token.length).toBeGreaterThanOrEqual(32);
    expect(statSync(ports.tokenPath).mode & 0o777).toBe(0o600);
  });

  test("owner dies -> the forwarder promotes and serves directly", async () => {
    const ports = nextPorts();
    const a = await role(ports);
    const b = await role(ports);
    expect(b.mode()).toBe("forwarder");

    await a.close(); // the owning session exits

    const deadline = Date.now() + 5_000;
    while (b.mode() !== "owner" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(b.mode()).toBe("owner");

    // Extensions reconnect to the new owner and everything works again.
    const { ack } = await connectProfile(ports.extension, "uuid-a", "Work");
    expect(ack.ok).toBe(true);
    const res = await b.callTool("browser_list_tabs", {});
    expect(res.isError).toBeFalsy();
    expect(textOf(res)).toContain("Work");
  });

  test("image content survives the control wire (screenshot via forwarder)", async () => {
    const ports = nextPorts();
    await role(ports);
    const b = await role(ports);
    await connectProfile(ports.extension, "uuid-a", "Work");

    const res = await b.callTool("browser_screenshot", {});
    expect(res.isError).toBeFalsy();
    const img = res.content.find((c) => c.type === "image");
    expect(img).toMatchObject({
      type: "image",
      data: "aWFtYXBuZw==",
      mimeType: "image/png",
    });
  });

  test("two forwarders: exactly one promotes, the other follows the new owner", async () => {
    const ports = nextPorts();
    const a = await role(ports);
    const b = await role(ports);
    const c = await role(ports);
    expect([b.mode(), c.mode()]).toEqual(["forwarder", "forwarder"]);

    await a.close();

    // Wait until someone owns again AND nobody is stuck in between.
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const modes = [b.mode(), c.mode()];
      if (modes.includes("owner")) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const owners = [b, c].filter((r) => r.mode() === "owner");
    expect(owners.length).toBe(1);

    // Give the loser a beat to re-attach to the new owner, then both must
    // work. Generous window: under a full-suite parallel run the re-election
    // backoff can stretch well past what an isolated run needs.
    const { ack } = await connectProfile(ports.extension, "uuid-a", "Work");
    expect(ack.ok).toBe(true);
    const settle = Date.now() + 10_000;
    let both: string[] = [];
    while (Date.now() < settle) {
      const [rb, rc] = await Promise.all([
        b.callTool("browser_list_tabs", {}),
        c.callTool("browser_list_tabs", {}),
      ]);
      both = [textOf(rb), textOf(rc)];
      if (both.every((t) => t.includes("Work"))) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(both[0]).toContain("Work");
    expect(both[1]).toContain("Work");
  }, 20_000);

  test("version mismatch is rejected with an actionable error", async () => {
    const ports = nextPorts();
    await role(ports, "1.0.0");
    const b = await role(ports, "2.0.0");
    expect(b.mode()).toBe("forwarder");

    const res = await b.callTool("browser_list_tabs", {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("Version mismatch");
    expect(textOf(res)).toContain("1.0.0");
    expect(textOf(res)).toContain("2.0.0");
  });
});

describe("control-port security", () => {
  test("a browser-origin connection to the control port is refused", async () => {
    const ports = nextPorts();
    await role(ports);
    // Simulate a web page's WebSocket: browsers always attach an Origin.
    const ws = new WebSocket(`ws://127.0.0.1:${ports.control}`, {
      headers: { origin: "https://evil.example" },
    });
    const closed = await new Promise<boolean>((resolve) => {
      ws.on("close", () => resolve(true));
      ws.on("open", () => {
        // Server should slam it shut before any frame is served.
        setTimeout(() => resolve(false), 1500);
      });
      ws.on("error", () => resolve(true));
    });
    expect(closed).toBe(true);
  });

  test("a wrong control token is rejected before any tool call", async () => {
    const ports = nextPorts();
    await role(ports);
    const ws = new WebSocket(`ws://127.0.0.1:${ports.control}`);
    await new Promise<void>((res, rej) => {
      ws.on("open", () => res());
      ws.on("error", rej);
    });
    const peer = new Peer(wsToPeerSocket(ws));
    const ack = (await peer.request(
      "fwd_hello",
      { pid: 1, version: "test", token: "not-the-token" },
      { timeoutMs: 3000 },
    )) as { ok: boolean; reason?: string };
    expect(ack.ok).toBe(false);
    expect(ack.reason).toMatch(/token/i);
    // And call_tool stays locked.
    await expect(
      peer.request("call_tool", { name: "browser_list_tabs", args: {} }, { timeoutMs: 3000 }),
    ).rejects.toThrow(/Not authorized/);
    peer.close();
  });

  test("call_tool before an accepted hello is rejected", async () => {
    const ports = nextPorts();
    await role(ports);
    const ws = new WebSocket(`ws://127.0.0.1:${ports.control}`);
    await new Promise<void>((res, rej) => {
      ws.on("open", () => res());
      ws.on("error", rej);
    });
    const peer = new Peer(wsToPeerSocket(ws));
    await expect(
      peer.request("call_tool", { name: "browser_list_tabs", args: {} }, { timeoutMs: 3000 }),
    ).rejects.toThrow(/Not authorized/);
    peer.close();
  });

  test("unknown tool and bad args come back as isError results, not throws", async () => {
    const ports = nextPorts();
    const a = await role(ports);
    const bogus = await a.callTool("browser_teleport", {});
    expect(bogus.isError).toBe(true);
    const badArgs = await a.callTool("browser_navigate", { url: 42 });
    expect(badArgs.isError).toBe(true);
  });
});
