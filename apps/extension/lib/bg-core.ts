import { type Hello, PROTOCOL_VERSION } from "@monkbrowse/protocol";

import { KIND, TO } from "./constants";
import { execWire } from "./executor";
import { getIdentity, saveAssigned } from "./identity";
import { isShareAll, setManyShared, setShareAll, setShared } from "./shares";
import { enumeratePopupTabs, enumerateSharedTabs } from "./tabs";

/**
 * The service worker's message core: everything the SW does that isn't Chrome
 * lifecycle plumbing (offscreen document management, alarms, event wiring).
 * Split out of the entrypoint so it runs under the test harness's fake chrome.
 */

// Recent AI activity per tab, so the popup can show "AI is working here".
// tabId -> last-acted timestamp (ms). Read within a short window, then forget.
const ACTIVITY_WINDOW_MS = 2500;

export interface BgCoreDeps {
  /** Fire-and-forget a message to the offscreen document. */
  sendToOffscreen(msg: Record<string, unknown>): void;
}

export interface BgCore {
  handleMessage(msg: { kind: string; [k: string]: unknown }): Promise<unknown>;
  /** Recompute the shared set, repaint the badge, push tabs to the server. */
  pushSharedTabs(): Promise<void>;
}

export function createBgCore(deps: BgCoreDeps): BgCore {
  let connected = false;
  // Why we're offline (the server's rejection reason etc.), for the popup.
  let lastError: string | null = null;
  let currentLabel = "";
  const activity = new Map<number, number>();

  // Badge shows the count of tabs the AI can use (the number that matters),
  // green while connected, grey when offline. Empty when nothing is shared.
  // In Share All mode it reads "All" — the count would change on every tab.
  let sharedCount = 0;
  let shareAllOn = false;
  function paintBadge(): void {
    const text = shareAllOn ? "All" : sharedCount > 0 ? String(sharedCount) : "";
    chrome.action.setBadgeText({ text });
    chrome.action.setBadgeBackgroundColor({
      color: connected ? "#16a34a" : "#9ca3af",
    });
    chrome.action.setBadgeTextColor?.({ color: "#ffffff" });
  }

  async function pushSharedTabs(): Promise<void> {
    const tabs = await enumerateSharedTabs();
    sharedCount = tabs.length;
    shareAllOn = await isShareAll();
    paintBadge();
    deps.sendToOffscreen({ to: TO.offscreen, kind: KIND.tabsPush, tabs });
  }

  /** The popup's tab-list payload: current tabs + whether Share All is on. */
  async function tabsResponse() {
    return { tabs: await enumeratePopupTabs(), shareAll: await isShareAll() };
  }

  async function buildHello(): Promise<{ hello: Hello }> {
    const { profileId, label, slug } = await getIdentity();
    const tabs = await enumerateSharedTabs();
    const hello: Hello = {
      protocol: PROTOCOL_VERSION,
      profileId,
      label,
      slug: slug || undefined,
      extVersion: chrome.runtime.getManifest().version,
      tabs,
    };
    return { hello };
  }

  async function handleMessage(msg: {
    kind: string;
    [k: string]: unknown;
  }): Promise<unknown> {
    switch (msg.kind) {
      case KIND.exec: {
        const result = await execWire(
          String(msg.type),
          (msg.payload as Record<string, unknown>) ?? {},
        );
        // Stamp the tab the AI just acted on (the executor echoes the resolved id).
        const actedTab = (result as { tabId?: unknown } | null)?.tabId;
        if (typeof actedTab === "number") activity.set(actedTab, Date.now());
        return result;
      }
      case KIND.helloInfo: {
        const hello = await buildHello();
        currentLabel = hello.hello.label;
        return hello;
      }
      case KIND.assigned: {
        // The server's hello ack named us — persist so the slug survives
        // owner restarts and the popup shows the assigned label.
        await saveAssigned(String(msg.label ?? ""), String(msg.slug ?? ""));
        currentLabel = String(msg.label ?? "");
        return { ok: true };
      }
      case KIND.socketStatus:
        connected = Boolean(msg.connected);
        // The offscreen doc owns the error state; mirror it verbatim.
        lastError = connected ? null : ((msg.error as string | null) ?? null);
        paintBadge();
        return { ok: true };
      case KIND.getState:
        return {
          connected,
          label: currentLabel,
          lastError,
        };
      case KIND.listTabs:
        return tabsResponse();
      case KIND.getActivity: {
        const now = Date.now();
        const active: number[] = [];
        for (const [id, at] of activity) {
          if (now - at < ACTIVITY_WINDOW_MS) active.push(id);
          else activity.delete(id); // prune stale entries as we go
        }
        return { active };
      }
      case KIND.toggleShare: {
        // Unsharing a tab while Share All is on exits the mode: the set already
        // holds every open tab, so the rest stay shared (materialized).
        if (!msg.shared && (await isShareAll())) {
          await setShareAll(false);
        }
        await setShared(Number(msg.tabId), Boolean(msg.shared));
        await pushSharedTabs();
        return tabsResponse();
      }
      case KIND.shareAll: {
        // "Share all" is a persistent mode: new tabs are auto-shared until the
        // user clears. Clearing exits the mode AND unshares everything.
        const on = Boolean(msg.shared);
        await setShareAll(on);
        if (!on) {
          const tabs = await chrome.tabs.query({});
          const ids = tabs
            .map((t) => t.id)
            .filter((id): id is number => id != null);
          await setManyShared(ids, false);
        }
        await pushSharedTabs();
        return tabsResponse();
      }
      case KIND.activateTab: {
        // Jump Chrome to a tab (focus its window + select it).
        const tab = await chrome.tabs.get(Number(msg.tabId));
        await chrome.tabs.update(Number(msg.tabId), { active: true });
        if (tab.windowId != null) {
          await chrome.windows.update(tab.windowId, { focused: true });
        }
        return { ok: true };
      }
      case KIND.settingsChanged:
        // Tell the offscreen doc to reconnect with the new port/label.
        deps.sendToOffscreen({ to: TO.offscreen, kind: KIND.reconnect });
        return { ok: true };
      default:
        throw new Error(`Unknown bg message "${msg.kind}"`);
    }
  }

  return { handleMessage, pushSharedTabs };
}
