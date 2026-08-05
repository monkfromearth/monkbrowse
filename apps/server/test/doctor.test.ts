import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";

import { Peer } from "@monkbrowse/messaging";
import { type Hello, PROTOCOL_VERSION } from "@monkbrowse/protocol";

import {
  buildAllowedOrigins,
  parsePortOption,
  validateExtensionIds,
} from "../src/cli-options";
import { type DoctorHandle, runDoctor } from "../src/doctor";
import { wsToPeerSocket } from "../src/ws-adapter";

let uniquePort = 19430;
function nextPort(): number {
  return uniquePort++;
}

const TEST_EXT_ID = "a".repeat(32);
const ALLOWED = buildAllowedOrigins([TEST_EXT_ID]);

const running: DoctorHandle[] = [];
const sockets: WebSocket[] = [];
const servers: WebSocketServer[] = [];
afterEach(() => {
  for (const h of running) h.stop();
  running.length = 0;
  for (const ws of sockets) ws.close();
  sockets.length = 0;
  for (const s of servers) s.close();
  servers.length = 0;
});

/** Start a doctor whose report is captured instead of printed. */
async function startDoctor(
  port: number,
  probe = false,
): Promise<{ handle: DoctorHandle; lines: string[] }> {
  const lines: string[] = [];
  const handle = await runDoctor({
    port,
    host: "127.0.0.1",
    allowedOrigins: ALLOWED,
    probe,
    pollIntervalMs: 20,
    write: (line) => lines.push(line),
  });
  running.push(handle);
  return { handle, lines };
}

/** Connect a simulated extension that answers a snapshot request. */
function connectProfile(port: number, label: string): Promise<void> {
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
      headers: { origin: `chrome-extension://${TEST_EXT_ID}` },
    });
    sockets.push(ws);
    ws.on("error", reject);
    ws.on("open", async () => {
      const peer = new Peer(wsToPeerSocket(ws), {
        onRequest: (type) =>
          type === "browser_snapshot"
            ? {
                tabId: 101,
                url: `https://${label}.example`,
                title: `${label} page`,
                snapshot: '- link "Sign in" [ref=e1]\n- button "Go" [ref=e2]',
              }
            : { tabId: 101 },
      });
      const hello: Hello = {
        protocol: PROTOCOL_VERSION,
        profileId: `uuid-${label}`,
        label,
        extVersion: "0.3.0",
        tabs,
      };
      try {
        await peer.request("hello", hello, { timeoutMs: 3000 });
        resolve();
      } catch (err) {
        ws.close();
        reject(err as Error);
      }
    });
  });
}

async function until(
  cond: () => boolean,
  ms = 3000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe("cli options", () => {
  test("parsePortOption accepts a port and names the flag on failure", () => {
    expect(parsePortOption("--port", "9222")).toEqual({ port: 9222 });
    for (const bad of ["0", "65536", "abc", "12.5", ""]) {
      const result = parsePortOption("--port", bad);
      expect("error" in result).toBe(true);
      if ("error" in result) expect(result.error).toContain("--port");
    }
  });

  test("validateExtensionIds rejects anything but 32 letters a-p", () => {
    expect(validateExtensionIds([TEST_EXT_ID])).toBeNull();
    expect(validateExtensionIds([])).toBeNull();
    expect(validateExtensionIds(["z".repeat(32)])).toContain("a-p");
    expect(validateExtensionIds(["a".repeat(31)])).toContain("--allow-extension");
  });

  test("a subcommand swallowed by the variadic flag says how to fix it", () => {
    // `monkbrowse --allow-extension <id> doctor` reads "doctor" as a value.
    const message = validateExtensionIds([TEST_EXT_ID, "doctor"]);
    expect(message).toContain("Put the command first");
    expect(message).toContain("monkbrowse doctor");
  });

  test("buildAllowedOrigins always keeps the Web Store id", () => {
    const origins = buildAllowedOrigins([TEST_EXT_ID]);
    expect(origins.size).toBe(2);
    expect(origins.has(`chrome-extension://${TEST_EXT_ID}`)).toBe(true);
    expect([...origins].every((o) => o.startsWith("chrome-extension://"))).toBe(
      true,
    );
  });
});

describe("doctor", () => {
  test("reports the port it listens on, then that it is waiting", async () => {
    const port = nextPort();
    const { handle, lines } = await startDoctor(port);
    expect(handle.ok).toBe(true);
    expect(lines.join("\n")).toContain(`Listening on 127.0.0.1:${port}`);
    await until(
      () => lines.some((l) => l.includes("waiting for a Chrome profile")),
      3000,
      "the waiting line",
    );
  });

  test("prints a profile's label, slug and tab count when it connects", async () => {
    const port = nextPort();
    const { lines } = await startDoctor(port);
    await connectProfile(port, "Work");
    await until(
      () => lines.some((l) => l.includes("✓ Work")),
      3000,
      "the connected profile",
    );
    const report = lines.join("\n");
    expect(report).toContain('profile "work"');
    expect(report).toContain("1 tabs");
  });

  test("--probe reads the active tab and counts its elements", async () => {
    const port = nextPort();
    const { lines } = await startDoctor(port, true);
    await connectProfile(port, "Home");
    await until(
      () => lines.some((l) => l.includes("read active tab")),
      3000,
      "the probe result",
    );
    const probeLine = lines.find((l) => l.includes("read active tab"))!;
    expect(probeLine).toContain("Home page");
    expect(probeLine).toContain("2 elements found");
  });

  test("refuses to start when the port is already held", async () => {
    const port = nextPort();
    const held = new WebSocketServer({ port, host: "127.0.0.1" });
    servers.push(held);
    await new Promise((r) => held.once("listening", r));

    const { handle, lines } = await startDoctor(port);
    expect(handle.ok).toBe(false);
    const report = lines.join("\n");
    expect(report).toContain("already in use");
    expect(report).toContain("Quit that app");
  });

  test("stop() releases the port for the next process", async () => {
    const port = nextPort();
    const { handle } = await startDoctor(port);
    expect(handle.ok).toBe(true);
    handle.stop();
    handle.stop(); // idempotent

    const second = await startDoctor(port);
    expect(second.handle.ok).toBe(true);
  });
});

describe("cli routing", () => {
  const SCRATCH_HOME = mkdtempSync(join(tmpdir(), "monkbrowse-home-"));

  /** Run the real bin and collect both streams until it exits. */
  function run(
    args: string[],
    killAfterMs?: number,
  ): Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
  }> {
    return new Promise((resolve) => {
      const child = spawn(
        "bun",
        [new URL("../src/index.ts", import.meta.url).pathname, ...args],
        {
          stdio: ["pipe", "pipe", "pipe"],
          cwd: new URL("..", import.meta.url).pathname,
          env: { ...process.env, HOME: SCRATCH_HOME },
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout!.on("data", (d) => {
        stdout += String(d);
      });
      child.stderr!.on("data", (d) => {
        stderr += String(d);
      });
      if (killAfterMs !== undefined) {
        setTimeout(() => child.kill("SIGKILL"), killAfterMs);
      }
      child.on("close", (code, signal) =>
        resolve({ code, signal, stdout, stderr }),
      );
    });
  }

  test("the MCP server writes nothing to stdout before a request", async () => {
    const { signal, stdout, stderr } = await run(
      ["--port", String(nextPort()), "--control-port", String(nextPort())],
      1200,
    );
    // It must still have been running when the timer fired — a process that
    // died on startup would trivially have an empty stdout.
    expect(signal).toBe("SIGKILL");
    expect(stderr).toContain("[monkbrowse] ready");
    // stdout is the MCP transport: one stray line corrupts the protocol.
    expect(stdout).toBe("");
  });

  test("`doctor` prints its report to stdout", async () => {
    const { signal, stdout } = await run(
      ["doctor", "--port", String(nextPort())],
      1200,
    );
    expect(signal).toBe("SIGKILL"); // still listening when we killed it
    expect(stdout).toContain("monkbrowse doctor");
    expect(stdout).toContain("Listening on");
  });

  test("`doctor` exits 1 when the port is held", async () => {
    const port = nextPort();
    const held = new WebSocketServer({ port, host: "127.0.0.1" });
    servers.push(held);
    await new Promise((r) => held.once("listening", r));

    const { code, stdout } = await run(["doctor", "--port", String(port)]);
    expect(code).toBe(1);
    expect(stdout).toContain("already in use");
  });

  test("`doctor` rejects a malformed --allow-extension id on stderr", async () => {
    const { code, stdout, stderr } = await run([
      "doctor",
      "--allow-extension",
      "nope",
    ]);
    expect(code).toBe(1);
    expect(stderr).toContain("a Chrome extension id is 32 letters a-p");
    expect(stdout).toBe("");
  });
});
