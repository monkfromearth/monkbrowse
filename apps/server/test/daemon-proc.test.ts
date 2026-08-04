import { afterEach, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Real-process daemon test: two actual monkbrowse processes over stdio.
 * The owner is SIGKILLed (no graceful close, like a crashed session) and the
 * forwarder must promote itself and answer tool calls directly.
 */

const BASE = 21600;
const CONTROL = 21599;
// The token file lives under $HOME — give the processes a scratch one so the
// test never touches (or depends on) the real ~/.monkbrowse.
const SCRATCH_HOME = mkdtempSync(join(tmpdir(), "monkbrowse-home-"));

interface Proc {
  child: ChildProcess;
  stderr: string;
  stdout: string;
}

const procs: Proc[] = [];
afterEach(() => {
  for (const p of procs) p.child.kill("SIGKILL");
  procs.length = 0;
});

function start(): Proc {
  const child = spawn(
    "bun",
    [
      new URL("../src/index.ts", import.meta.url).pathname,
      "--port",
      String(BASE),
      "--control-port",
      String(CONTROL),
    ],
    // cwd pinned to the package so the run doesn't depend on the runner's cwd
    {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, HOME: SCRATCH_HOME },
    },
  );
  const p: Proc = { child, stderr: "", stdout: "" };
  child.stderr!.on("data", (d) => {
    p.stderr += String(d);
  });
  child.stdout!.on("data", (d) => {
    p.stdout += String(d);
  });
  procs.push(p);
  return p;
}

async function until(
  cond: () => boolean,
  ms: number,
  what: string,
): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  if (!cond()) throw new Error(`Timed out waiting for ${what}`);
}

function rpc(p: Proc, msg: Record<string, unknown>): void {
  p.child.stdin!.write(`${JSON.stringify(msg)}\n`);
}

/** Initialize MCP and call a tool; resolve the result for the given id. */
async function callTool(p: Proc, id: number, name: string): Promise<string> {
  rpc(p, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    },
  });
  rpc(p, { jsonrpc: "2.0", method: "notifications/initialized" });
  rpc(p, {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: {} },
  });
  let text = "";
  await until(
    () => {
      for (const line of p.stdout.split("\n")) {
        try {
          const m = JSON.parse(line);
          if (m.id === id) {
            text = (m.result?.content ?? [])
              .map((c: { text?: string }) => c.text ?? "")
              .join("\n");
            return true;
          }
        } catch {
          // partial line; keep waiting
        }
      }
      return false;
    },
    8_000,
    `rpc response ${id}`,
  );
  return text;
}

describe("daemon across real processes", () => {
  test(
    "SIGKILLed owner -> forwarder promotes and serves its session",
    async () => {
      const a = start();
      await until(() => a.stderr.includes("ready as OWNER"), 8_000, "owner up");

      const b = start();
      await until(
        () => b.stderr.includes("ready as FORWARDER"),
        8_000,
        "forwarder up",
      );

      // Forwarded call answers from the owner's registry.
      const before = await callTool(b, 2, "browser_list_tabs");
      expect(before).toContain("No browser profile");

      a.child.kill("SIGKILL"); // crash, not a clean exit

      await until(
        () => b.stderr.includes("[control] OWNER"),
        10_000,
        "promotion",
      );

      // Same stdio session keeps working, now served locally.
      const after = await callTool(b, 3, "browser_list_tabs");
      expect(after).toContain("No browser profile");
    },
    30_000,
  );
});
