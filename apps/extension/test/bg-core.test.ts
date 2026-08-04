import { beforeEach, describe, expect, test } from "bun:test";

import { type BgCore, createBgCore } from "../lib/bg-core";
import { KIND } from "../lib/constants";
import { __resetCache } from "../lib/shares";
import type { PopupTab } from "../lib/tabs";
import { type FakeChromeHandle, installFakeChrome } from "./helpers/fake-chrome";

/**
 * The service worker's message core under the fake-chrome harness: Share All
 * mode transitions, badge painting, and connection-status mirroring — the
 * wiring that sits between the popup, the offscreen doc, and shares.ts.
 */

let chrome: FakeChromeHandle;
let core: BgCore;
let toOffscreen: Record<string, unknown>[];

interface TabsRes {
  tabs: PopupTab[];
  shareAll: boolean;
}

beforeEach(() => {
  chrome = installFakeChrome(async () => ({}));
  __resetCache();
  toOffscreen = [];
  core = createBgCore({ sendToOffscreen: (m) => toOffscreen.push(m) });
  chrome.addTab({ id: 101, title: "Docs", active: true });
  chrome.addTab({ id: 102, title: "Mail" });
});

const msg = (kind: string, extra: Record<string, unknown> = {}) =>
  core.handleMessage({ kind, ...extra });

describe("Share All wiring", () => {
  test("entering the mode shares everything and paints the All badge", async () => {
    const res = (await msg(KIND.shareAll, { shared: true })) as TabsRes;
    expect(res.shareAll).toBe(true);
    expect(res.tabs.every((t) => t.shared)).toBe(true);
    expect(chrome.badge.text).toBe("All");
  });

  test("a tab opened later is auto-shared with the next number", async () => {
    await msg(KIND.shareAll, { shared: true });
    chrome.addTab({ id: 103, title: "New" });
    await core.pushSharedTabs(); // what the tabs.onCreated listener triggers
    const res = (await msg(KIND.listTabs)) as TabsRes;
    const fresh = res.tabs.find((t) => t.tabId === 103);
    expect(fresh?.shared).toBe(true);
    expect(fresh?.slot).toBe(3);
    expect(chrome.badge.text).toBe("All");
  });

  test("toggling one tab off exits the mode; the rest stay shared", async () => {
    await msg(KIND.shareAll, { shared: true });
    const res = (await msg(KIND.toggleShare, {
      tabId: 101,
      shared: false,
    })) as TabsRes;
    expect(res.shareAll).toBe(false);
    expect(res.tabs.find((t) => t.tabId === 101)?.shared).toBe(false);
    expect(res.tabs.find((t) => t.tabId === 102)?.shared).toBe(true);
    expect(chrome.badge.text).toBe("1"); // back to counting
    // And new tabs are no longer auto-shared.
    chrome.addTab({ id: 104 });
    await core.pushSharedTabs();
    const after = (await msg(KIND.listTabs)) as TabsRes;
    expect(after.tabs.find((t) => t.tabId === 104)?.shared).toBe(false);
  });

  test("Clear exits the mode and unshares everything", async () => {
    await msg(KIND.shareAll, { shared: true });
    const res = (await msg(KIND.shareAll, { shared: false })) as TabsRes;
    expect(res.shareAll).toBe(false);
    expect(res.tabs.every((t) => !t.shared)).toBe(true);
    expect(chrome.badge.text).toBe("");
  });

  test("manual sharing still counts on the badge (no mode)", async () => {
    await msg(KIND.toggleShare, { tabId: 101, shared: true });
    expect(chrome.badge.text).toBe("1");
    const res = (await msg(KIND.listTabs)) as TabsRes;
    expect(res.shareAll).toBe(false);
  });

  test("every share change pushes the shared list to the offscreen doc", async () => {
    await msg(KIND.shareAll, { shared: true });
    const push = toOffscreen.at(-1) as { kind: string; tabs: unknown[] };
    expect(push.kind).toBe(KIND.tabsPush);
    expect(push.tabs.length).toBe(2);
  });
});

describe("connection status wiring", () => {
  test("an offline report with a reason lands in getState.lastError", async () => {
    await msg(KIND.socketStatus, {
      connected: false,
      error: "Port 9222 is already in use by profile \"Other\".",
    });
    const state = (await msg(KIND.getState)) as {
      connected: boolean;
      lastError: string | null;
    };
    expect(state.connected).toBe(false);
    expect(state.lastError).toContain("already in use");
  });

  test("reconnecting clears the error", async () => {
    await msg(KIND.socketStatus, { connected: false, error: "boom" });
    await msg(KIND.socketStatus, { connected: true, error: null });
    const state = (await msg(KIND.getState)) as {
      connected: boolean;
      lastError: string | null;
    };
    expect(state.connected).toBe(true);
    expect(state.lastError).toBeNull();
  });

  test("badge goes green on connect, grey offline", async () => {
    await msg(KIND.toggleShare, { tabId: 101, shared: true });
    await msg(KIND.socketStatus, { connected: true, error: null });
    expect(chrome.badge.color).toBe("#16a34a");
    await msg(KIND.socketStatus, { connected: false, error: null });
    expect(chrome.badge.color).toBe("#9ca3af");
  });

  test("settings change tells the offscreen doc to reconnect", async () => {
    await msg(KIND.settingsChanged);
    expect(toOffscreen.at(-1)?.kind).toBe(KIND.reconnect);
  });
});
