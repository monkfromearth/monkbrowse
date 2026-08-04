import { defineBackground } from "#imports";

import { createBgCore } from "../lib/bg-core";
import { KEEPALIVE_ALARM, KIND, OFFSCREEN_URL, TO } from "../lib/constants";

/**
 * Chrome lifecycle plumbing only. All message handling lives in
 * `lib/bg-core.ts` (testable under the fake-chrome harness).
 */
export default defineBackground(() => {
  // --- offscreen document (owns the WebSocket, survives SW suspension) ---
  // Several startup paths call this at once (onStartup/onInstalled/alarm/init);
  // dedupe so we never race two createDocument() calls (Chrome allows only one).
  let creatingOffscreen: Promise<void> | null = null;
  async function ensureOffscreen(): Promise<void> {
    const existing = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    });
    if (existing.length > 0) {
      return;
    }
    if (creatingOffscreen) {
      return creatingOffscreen;
    }
    creatingOffscreen = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_URL,
        reasons: [chrome.offscreen.Reason.WORKERS],
        justification:
          "Persistent WebSocket connection to the Monkbrowse server",
      })
      .catch((err: unknown) => {
        // A concurrent caller won the race — that's fine.
        if (!/single offscreen/i.test(String(err))) throw err;
      })
      .finally(() => {
        creatingOffscreen = null;
      });
    return creatingOffscreen;
  }

  const core = createBgCore({
    // Fire-and-forget: if the offscreen doc is momentarily absent the send
    // rejects with "Receiving end does not exist" — harmless; swallow it.
    sendToOffscreen: (msg) => {
      chrome.runtime.sendMessage(msg).catch(() => {});
    },
  });

  // --- messages from the offscreen doc and the popup/options UI ---
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.to !== TO.bg) {
      return undefined;
    }
    void (async () => {
      try {
        const result = await core.handleMessage(msg);
        sendResponse({ ok: true, result });
      } catch (err) {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();
    return true;
  });

  // Ask the offscreen doc to re-report status (the socket survives SW suspension,
  // so after a SW restart the core's `connected` is stale until we re-sync).
  function syncStatus(): void {
    chrome.runtime
      .sendMessage({ to: TO.offscreen, kind: KIND.statusQuery })
      .catch(() => {});
  }

  // Debounced push of the shared tab list on any tab change. No `connected`
  // gate: after a SW restart that flag is stale, and the send is harmless if
  // the offscreen/socket isn't there.
  let pushTimer: ReturnType<typeof setTimeout> | null = null;
  function scheduleTabsPush(): void {
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(() => {
      pushTimer = null;
      void core.pushSharedTabs();
    }, 250);
  }

  chrome.tabs.onCreated.addListener(scheduleTabsPush);
  chrome.tabs.onRemoved.addListener(scheduleTabsPush);
  chrome.tabs.onActivated.addListener(scheduleTabsPush);
  chrome.tabs.onUpdated.addListener((_id, info) => {
    if (info.status === "complete" || info.title || info.url) {
      scheduleTabsPush();
    }
  });

  // --- keepalive: make sure the offscreen doc (and its socket) is alive ---
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === KEEPALIVE_ALARM) {
      void ensureOffscreen().then(syncStatus);
    }
  });

  const boot = () => {
    // Offscreen doc first, then status + tab seed — a push before the doc
    // exists is silently lost (harmless, hello re-sends tabs, but pointless).
    void ensureOffscreen().then(() => {
      syncStatus();
      void core.pushSharedTabs(); // seed the badge count + hand the socket its tabs
    });
  };
  chrome.runtime.onStartup.addListener(boot);
  chrome.runtime.onInstalled.addListener(boot);
  boot();
});
