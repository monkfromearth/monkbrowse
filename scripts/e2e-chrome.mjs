#!/usr/bin/env bun
/**
 * Full-stack e2e: REAL Chrome + REAL extension build + REAL server binaries.
 *
 *   bun scripts/e2e-chrome.mjs
 *
 * What it proves, end to end, with no mocks anywhere:
 *   1. A disposable Chrome loads dist/chrome-mv3 and is assigned the id that
 *      `manifest.key` pins (asserted against appConfig.unpackedExtensionId).
 *   2. Two `node dist/index.js` processes — with NO --allow-extension flag —
 *      elect owner + forwarder, proving the shipped allow-list admits an
 *      unpacked build out of the box.
 *   3. We drive the REAL popup UI over the DevTools protocol: Save &
 *      reconnect, Share all. The offscreen socket connects to :9222; MCP tool
 *      calls over real stdio work from BOTH sessions.
 *   4. Share All auto-shares a newly opened tab.
 *   5. SIGKILL the owner: the forwarder promotes, the extension reconnects,
 *      and the surviving session keeps driving the browser.
 *
 * The extension dials the FIXED port 9222 (single-port model), so this e2e
 * needs 9222 + 9219 free — it fails fast (rather than fighting) if a live
 * monkbrowse install is running. The control token is written under a
 * scratch $HOME, so your real ~/.monkbrowse is untouched.
 * Requires a Chrome for Testing / Chromium build (branded Chrome >=137
 * ignores --load-extension). Auto-detects a puppeteer-cached mac-arm64 CfT;
 * every other platform sets CHROME=/path/to/chromium explicitly.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { appConfig } from "../packages/config/src/app.config.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const BIN = join(ROOT, "apps/server/dist/index.js");
const EXT = join(ROOT, "apps/extension/dist/chrome-mv3");
// Branded Google Chrome ≥137 ignores --load-extension, so this e2e needs a
// Chrome for Testing / Chromium build. Auto-detect a puppeteer-cached one;
// override with CHROME=/path/to/binary.
import { globSync } from "node:fs";
function findChrome() {
  if (process.env.CHROME) return process.env.CHROME;
  const cached = globSync(
    join(
      process.env.HOME ?? "",
      ".cache/puppeteer/chrome/*/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    ),
  ).sort();
  if (cached.length) return cached.at(-1);
  console.error(
    "No Chrome for Testing found. Install one:\n  bunx @puppeteer/browsers install chrome@stable\nor set CHROME=/path/to/chromium",
  );
  process.exit(2);
}
const CHROME = findChrome();
// The single-port model: these are baked into the extension bundle.
const CONTROL = 9219;
const PORT = 9222;
// Keep the real ~/.monkbrowse (control token) out of the test's blast radius.
const SCRATCH_HOME = mkdtempSync(join(tmpdir(), "monkbrowse-e2e-home-"));

/** Fail fast if a live monkbrowse (or anything else) holds a needed port. */
function assertPortFree(port) {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once("error", () =>
      fail(
        `port ${port} is in use — stop the running monkbrowse (or other process) before the e2e`,
      ),
    );
    srv.listen(port, "127.0.0.1", () => srv.close(resolve));
  });
}
// Randomize the CDP port so a zombie Chrome from an aborted run can't be
// mistaken for ours.
const DEBUG_PORT = 9400 + Math.floor(Math.random() * 500);

const cleanups = [];
function cleanup() {
  // Copy before reversing: cleanup can run more than once (fail() mid-run,
  // then the final call) and must tear down in the same order every time.
  for (const fn of [...cleanups].reverse()) {
    try {
      fn();
    } catch {}
  }
}
let failed = false;
function fail(msg) {
  failed = true;
  console.error(`\n✗ FAIL: ${msg}`);
  cleanup();
  process.exit(1);
}
function ok(msg) {
  console.log(`✓ ${msg}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, what, ms = 15000, step = 100) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await sleep(step);
  }
  fail(`timed out waiting for ${what}`);
}

// ---------- MCP-over-stdio client ----------
// No --allow-extension on purpose: the unpacked build's id is pinned by
// `manifest.key`, so the shipped default allow-list must already admit it.
// Passing the flag here would hide a regression in exactly that promise.
function startServer(name) {
  const child = spawn(
    "node",
    [BIN, "--port", String(PORT), "--control-port", String(CONTROL)],
    { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, HOME: SCRATCH_HOME } },
  );
  const p = { child, name, stderr: "", buf: "", nextId: 10, pending: new Map() };
  child.stderr.on("data", (d) => (p.stderr += String(d)));
  child.stdout.on("data", (d) => {
    p.buf += String(d);
    let nl;
    while ((nl = p.buf.indexOf("\n")) >= 0) {
      const line = p.buf.slice(0, nl);
      p.buf = p.buf.slice(nl + 1);
      try {
        const m = JSON.parse(line);
        if (m.id != null && p.pending.has(m.id)) {
          p.pending.get(m.id)(m);
          p.pending.delete(m.id);
        }
      } catch {}
    }
  });
  cleanups.push(() => child.kill("SIGKILL"));
  const rpc = (method, params) => {
    const id = p.nextId++;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return new Promise((resolve, reject) => {
      p.pending.set(id, resolve);
      setTimeout(() => reject(new Error(`${name}: rpc ${method} timed out`)), 20000);
    });
  };
  p.init = async () => {
    await rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "e2e", version: "0" },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  };
  p.tool = async (tool, args = {}) => {
    const res = await rpc("tools/call", { name: tool, arguments: args });
    const content = res.result?.content ?? [];
    return {
      isError: Boolean(res.result?.isError),
      text: content.filter((c) => c.type === "text").map((c) => c.text).join("\n"),
      images: content.filter((c) => c.type === "image"),
    };
  };
  return p;
}

// ---------- Chrome DevTools Protocol client ----------
async function startChrome() {
  const profileDir = mkdtempSync(join(tmpdir(), "monkbrowse-e2e-"));
  const child = spawn(
    CHROME,
    [
      `--user-data-dir=${profileDir}`,
      `--load-extension=${EXT}`,
      `--remote-debugging-port=${DEBUG_PORT}`,
      "--headless=new",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-features=TranslateUI",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let chromeErr = "";
  child.stderr.on("data", (d) => (chromeErr += String(d)));
  cleanups.push(() => {
    child.kill("SIGKILL");
    rmSync(profileDir, { recursive: true, force: true });
  });

  let version = null;
  await until(async () => {
    try {
      version = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`)).json();
      return true;
    } catch {
      return false;
    }
  }, "Chrome DevTools endpoint");

  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((r, j) => {
    ws.addEventListener("open", r);
    ws.addEventListener("error", () => j(fail(`Chrome CDP connect failed. stderr: ${chromeErr.slice(-400)}`)));
  });
  let nextId = 1;
  const pending = new Map();
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(String(e.data));
    if (m.id != null && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  });
  const cdp = (method, params = {}, sessionId) => {
    const id = nextId++;
    ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => {
      pending.set(id, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result)));
      setTimeout(() => reject(new Error(`cdp ${method} timed out`)), 15000);
    });
  };

  async function attach(targetId) {
    const { sessionId } = await cdp("Target.attachToTarget", { targetId, flatten: true });
    await cdp("Runtime.enable", {}, sessionId);
    return async (expression) => {
      const res = await cdp(
        "Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true },
        sessionId,
      );
      if (res.exceptionDetails) {
        throw new Error(
          `eval failed: ${res.exceptionDetails.text ?? ""} ${JSON.stringify(res.exceptionDetails.exception ?? {}).slice(0, 200)}`,
        );
      }
      return res.result?.value;
    };
  }

  // Find OUR extension's MV3 service worker: Chrome ships builtin component
  // extensions with their own workers, so identify by manifest name, not URL.
  let swEval = null;
  let extId = null;
  await until(async () => {
    const { targetInfos } = await cdp("Target.getTargets");
    const workers = targetInfos.filter(
      (t) => t.type === "service_worker" && t.url.startsWith("chrome-extension://"),
    );
    for (const w of workers) {
      try {
        const evaluate = await attach(w.targetId);
        const name = await evaluate(`chrome.runtime.getManifest().name`);
        if (name === "Monkbrowse") {
          swEval = evaluate;
          extId = new URL(w.url).host;
          return true;
        }
      } catch {
        // worker went idle mid-probe; retry on the next poll
      }
    }
    return false;
  }, "the Monkbrowse service worker");

  /**
   * Extension pages can't be opened from the browser target (they load as
   * chrome-error://). The extension may open its OWN pages though — so we
   * chrome.tabs.create from the service worker and attach to the result.
   */
  async function extensionPage(file) {
    await swEval(`chrome.tabs.create({ url: chrome.runtime.getURL("${file}") })`);
    let target = null;
    await until(async () => {
      const { targetInfos } = await cdp("Target.getTargets");
      target = targetInfos.find((t) => t.type === "page" && t.url.endsWith(file));
      return Boolean(target);
    }, `${file} page target`);
    const evaluate = await attach(target.targetId);
    await until(
      () => evaluate(`document.readyState === "complete"`).catch(() => false),
      `${file} loaded`,
    );
    return { evaluate };
  }

  /** Open a normal web page as a tab (from the extension, same reason). */
  async function webPage(url) {
    await swEval(`chrome.tabs.create({ url: "${url}" })`);
  }

  return { cdp, extensionPage, webPage, swEval, extId };
}

// ---------- the scenario ----------
console.log("— monkbrowse full-stack e2e —\n");

await assertPortFree(PORT);
await assertPortFree(CONTROL);

// 1. Real Chrome first. The id must be the one `manifest.key` pins — that is
//    what lets the server allow-list it without being told.
const chrome = await startChrome();
if (chrome.extId !== appConfig.unpackedExtensionId) {
  fail(
    `Chrome assigned ${chrome.extId}, but appConfig.unpackedExtensionId is ` +
      `${appConfig.unpackedExtensionId}. The manifest key and the allow-list have ` +
      `drifted apart, so a fresh clone will be refused.`,
  );
}
ok(`Chrome launched headless with extension ${chrome.extId} (pinned id)`);

// 2. Election with real binaries — and NO --allow-extension flag.
const owner = startServer("A");
await until(() => owner.stderr.includes("ready as OWNER"), "server A = OWNER");
ok("server A up as OWNER (real node dist bin)");
const fwd = startServer("B");
await until(() => fwd.stderr.includes("ready as FORWARDER"), "server B = FORWARDER");
ok("server B up as FORWARDER");
await owner.init();
await fwd.init();

// 3. Drive the REAL popup: no port to configure — Save & reconnect, share all
const popup = await chrome.extensionPage("popup.html");
await until(
  () => popup.evaluate(`!!document.getElementById("save")`).catch(() => false),
  "popup DOM ready",
);
await popup.evaluate(`document.getElementById("save").click()`);
await until(
  () => owner.stderr.includes("connected as"),
  "extension hello on the owner",
  20000,
);
ok("popup Save & reconnect → offscreen socket → hello accepted by owner (zero port config)");

await popup.evaluate(`document.getElementById("shareAll").click()`);
await sleep(500);
const badge = await popup.evaluate(
  `chrome.action.getBadgeText({}).then(t => t)`,
);
if (badge !== "All") fail(`badge should be "All", got "${badge}"`);
ok(`Share All on — real badge reads "${badge}"`);

// 4. Tool calls through BOTH sessions
const viaOwner = await owner.tool("browser_list_tabs");
if (viaOwner.isError || !viaOwner.text.includes("1.")) fail(`owner list_tabs: ${viaOwner.text}`);
ok("owner session: browser_list_tabs sees the shared tab");

const viaFwd = await fwd.tool("browser_list_tabs");
if (viaFwd.isError || !viaFwd.text.includes("1.")) fail(`forwarder list_tabs: ${viaFwd.text}`);
ok("forwarder session: same tabs via the control socket");

const nav = await fwd.tool("browser_navigate", { url: "https://example.com" });
if (nav.isError) fail(`navigate: ${nav.text}`);
const text = await fwd.tool("browser_get_text", {});
if (!/Example Domain/i.test(text.text)) fail(`get_text missing page content: ${text.text.slice(0, 200)}`);
ok("forwarder session: navigate + get_text on the real page");

const shot = await owner.tool("browser_screenshot", {});
if (!shot.images.length || !shot.images[0].data) fail("screenshot returned no image");
ok(`owner session: screenshot returned ${Math.round(shot.images[0].data.length / 1024)}kB png`);

// 5. Share All auto-shares a brand-new tab
await chrome.webPage("https://example.org");
await until(async () => {
  const r = await owner.tool("browser_list_tabs");
  return r.text.includes("example.org");
}, "new tab auto-shared", 10000);
ok("Share All: newly opened tab appeared in list_tabs without any clicking");

// 6. Kill the owner: promotion + extension reconnect + calls keep working
owner.child.kill("SIGKILL");
await until(() => fwd.stderr.includes("[control] OWNER"), "forwarder promotion", 15000);
ok("owner SIGKILLed → forwarder promoted itself");
await until(async () => {
  const r = await fwd.tool("browser_list_tabs");
  return !r.isError && r.text.includes("example.com");
}, "extension reconnected to the new owner", 30000);
ok("extension reconnected on its own; surviving session still drives Chrome");

const afterText = await fwd.tool("browser_get_text", {});
if (!/Example Domain/i.test(afterText.text)) fail("post-promotion get_text failed");
ok("post-promotion: real tool round-trip works");

console.log("\n— ALL E2E CHECKS PASSED —");
cleanup();
process.exit(failed ? 1 : 0);
