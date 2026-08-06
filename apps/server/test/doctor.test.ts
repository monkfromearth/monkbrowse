import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";

import { appConfig } from "@monkbrowse/config/app.config";
import { Peer } from "@monkbrowse/messaging";
import { type Hello, PROTOCOL_VERSION } from "@monkbrowse/protocol";

import {
  buildAllowedOrigins,
  parsePortOption,
  validateExtensionIds,
} from "../src/cli-options";
import { type Role, createRole } from "../src/control/role";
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

/**
 * Start a doctor whose report is captured instead of printed. The control port
 * defaults to a fresh unused one so "the port is held" tests never accidentally
 * attach to a real monkbrowse server on the developer's machine.
 */
async function startDoctor(
  port: number,
  probe = false,
  extra: { controlPort?: number; version?: string; tokenPath?: string } = {},
): Promise<{ handle: DoctorHandle; lines: string[] }> {
  const lines: string[] = [];
  const handle = await runDoctor({
    port,
    controlPort: extra.controlPort ?? nextPort(),
    version: extra.version ?? "test",
    tokenPath: extra.tokenPath,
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

/**
 * Open a socket the origin gate will drop. Resolves once it is closed, which is
 * how the server refuses — there is no error, just no handshake.
 */
function refusedConnect(port: number, origin: string): Promise<void> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { origin } });
    sockets.push(ws);
    ws.on("error", () => resolve());
    ws.on("close", () => resolve());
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

  test("buildAllowedOrigins always keeps the Web Store and unpacked ids", () => {
    const origins = buildAllowedOrigins([TEST_EXT_ID]);
    expect(origins.size).toBe(3);
    expect(origins.has(`chrome-extension://${TEST_EXT_ID}`)).toBe(true);
    expect(
      origins.has(`chrome-extension://${appConfig.webStoreExtensionId}`),
    ).toBe(true);
    // A fresh clone builds unpacked and must connect with no flags at all.
    expect(
      origins.has(`chrome-extension://${appConfig.unpackedExtensionId}`),
    ).toBe(true);
    expect([...origins].every((o) => o.startsWith("chrome-extension://"))).toBe(
      true,
    );
  });

  test("the allow-listed unpacked id is the one the pinned key produces", () => {
    // The manifest pins `key`; the server allow-lists an id. Nothing at build
    // time couples them, so they can silently drift apart — and the symptom
    // would be exactly the bug this pinning exists to remove. Recompute the id
    // the way Chrome does: first 16 bytes of SHA-256 over the DER
    // SubjectPublicKeyInfo, hex, digits mapped 0-9a-f -> a-p.
    const spki = Buffer.from(appConfig.unpackedExtensionKey, "base64");
    const digest = createHash("sha256").update(spki).digest().subarray(0, 16);
    const derived = [...digest.toString("hex")]
      .map((c) => String.fromCharCode(97 + Number.parseInt(c, 16)))
      .join("");
    expect(derived).toBe(appConfig.unpackedExtensionId);
    expect(validateExtensionIds([derived])).toBeNull();
  });
});

describe("doctor", () => {
  test("reports the port it listens on, then that nothing is connected", async () => {
    const port = nextPort();
    const { handle, lines } = await startDoctor(port);
    expect(handle.ok).toBe(true);
    expect(handle.mode).toBe("listening");
    expect(lines.join("\n")).toContain(`Listening on 127.0.0.1:${port}`);
    await until(
      () => lines.some((l) => l.includes("no Chrome profile is connected")),
      3000,
      "the idle line",
    );
  });

  test("lists the extension ids it will admit", async () => {
    const { lines } = await startDoctor(nextPort());
    const report = lines.join("\n");
    expect(report).toContain("Allowed extension ids:");
    expect(report).toContain(`chrome-extension://${TEST_EXT_ID}`);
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

  test("names the refused extension id and the flag that admits it", async () => {
    const port = nextPort();
    const { lines } = await startDoctor(port);
    const strangerId = "b".repeat(32);
    await refusedConnect(port, `chrome-extension://${strangerId}`);

    await until(
      () => lines.some((l) => l.includes("REFUSED")),
      3000,
      "the refusal report",
    );
    const report = lines.join("\n");
    // The whole point: the id it saw, and the exact flag to admit it.
    expect(report).toContain(`chrome-extension://${strangerId}`);
    expect(report).toContain(`--allow-extension ${strangerId}`);
    expect(report).toContain("THIS IS WHY NOTHING CONNECTS");
    // And that the AI app's own config needs the same flag.
    expect(report).toContain("MCP config");
  });

  test("a web page probing the port is reported as harmless, not as the bug", async () => {
    const port = nextPort();
    const { lines } = await startDoctor(port);
    await refusedConnect(port, "https://evil.example");

    await until(
      () => lines.some((l) => l.includes("REFUSED")),
      3000,
      "the refusal report",
    );
    const report = lines.join("\n");
    expect(report).toContain("Safe to ignore");
    expect(report).not.toContain("--allow-extension");
  });

  test("when a non-monkbrowse process holds the port, it says so and fails", async () => {
    const port = nextPort();
    const held = new WebSocketServer({ port, host: "127.0.0.1" });
    servers.push(held);
    await new Promise((r) => held.once("listening", r));

    const { handle, lines } = await startDoctor(port);
    expect(handle.ok).toBe(false);
    expect(handle.mode).toBe("failed");
    const report = lines.join("\n");
    expect(report).toContain("could not ask it");
    expect(report).toContain("Nothing answered the control port");
    // It must point at the tool that identifies the real holder.
    expect(report).toContain("lsof");
  });

  test("stop() releases the port for the next process (listening mode)", async () => {
    const port = nextPort();
    const { handle } = await startDoctor(port);
    expect(handle.ok).toBe(true);
    handle.stop();
    handle.stop(); // idempotent

    const second = await startDoctor(port);
    expect(second.handle.ok).toBe(true);
  });
});

/**
 * The situation the doctor exists for: an AI app is running, so its monkbrowse
 * server owns the port, and the doctor must diagnose *that* server rather than
 * demand the user quit the app it belongs to.
 */
describe("doctor attached to a running server", () => {
  const roles: Role[] = [];
  afterEach(async () => {
    await Promise.all(roles.map((r) => r.close()));
    roles.length = 0;
  });

  async function startOwner(): Promise<{
    extensionPort: number;
    controlPort: number;
    tokenPath: string;
  }> {
    const extensionPort = nextPort();
    const controlPort = nextPort();
    const tokenPath = join(
      mkdtempSync(join(tmpdir(), "monkbrowse-doctor-")),
      "token",
    );
    const role = await createRole({
      version: "test",
      host: "127.0.0.1",
      controlPort,
      extensionPort,
      allowedOrigins: ALLOWED,
      tokenPath,
    });
    roles.push(role);
    expect(role.mode()).toBe("owner");
    return { extensionPort, controlPort, tokenPath };
  }

  test("attaches instead of demanding the AI app be quit", async () => {
    const owner = await startOwner();
    await connectProfile(owner.extensionPort, "Work");

    const { handle, lines } = await startDoctor(owner.extensionPort, false, {
      controlPort: owner.controlPort,
      tokenPath: owner.tokenPath,
    });
    expect(handle.ok).toBe(true);
    expect(handle.mode).toBe("attached");
    const header = lines.join("\n");
    expect(header).toContain("Attached to the running monkbrowse server");
    expect(header).toContain("no need to quit your AI app");

    await until(
      () => lines.some((l) => l.includes("✓ Work")),
      3000,
      "the owner's profile list",
    );
  });

  test("surfaces a refusal that happened inside the running server", async () => {
    const owner = await startOwner();
    const strangerId = "c".repeat(32);
    // The extension tries to connect to the AI app's server and is dropped —
    // invisibly, since that server's stderr belongs to the AI app.
    await refusedConnect(
      owner.extensionPort,
      `chrome-extension://${strangerId}`,
    );

    const { lines } = await startDoctor(owner.extensionPort, false, {
      controlPort: owner.controlPort,
      tokenPath: owner.tokenPath,
    });
    await until(
      () => lines.some((l) => l.includes("REFUSED")),
      3000,
      "the forwarded refusal",
    );
    const report = lines.join("\n");
    expect(report).toContain(strangerId);
    // Fixing the doctor's own invocation would change nothing here.
    expect(report).toContain("would change nothing");
    expect(report).toContain("restart the AI app");
  });

  test("a version mismatch with the running server is reported, not hidden", async () => {
    const owner = await startOwner();
    const { handle, lines } = await startDoctor(owner.extensionPort, false, {
      controlPort: owner.controlPort,
      tokenPath: owner.tokenPath,
      version: "9.9.9-different",
    });
    expect(handle.ok).toBe(false);
    expect(lines.join("\n")).toContain("Version mismatch");
  });

  test("a wrong control token is reported as a token problem", async () => {
    const owner = await startOwner();
    const bogus = join(mkdtempSync(join(tmpdir(), "monkbrowse-bad-")), "token");
    writeFileSync(bogus, "not-the-real-token");

    const { handle, lines } = await startDoctor(owner.extensionPort, false, {
      controlPort: owner.controlPort,
      tokenPath: bogus,
    });
    expect(handle.ok).toBe(false);
    expect(lines.join("\n")).toContain("Control token mismatch");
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

  test("`doctor` exits 1 when a non-monkbrowse process holds the port", async () => {
    const port = nextPort();
    const held = new WebSocketServer({ port, host: "127.0.0.1" });
    servers.push(held);
    await new Promise((r) => held.once("listening", r));

    const { code, stdout } = await run([
      "doctor",
      "--port",
      String(port),
      "--control-port",
      String(nextPort()),
    ]);
    expect(code).toBe(1);
    expect(stdout).toContain("could not ask it");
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
