/** chrome.storage.local keys. (The pre-0.3 "wsPort" key is simply ignored.) */
export const STORAGE = {
  profileId: "profileId",
  label: "label",
  slug: "slug",
} as const;

/** Internal message routing between the service worker, offscreen doc, and UI. */
export const TO = {
  bg: "bg",
  offscreen: "off",
} as const;

/** Internal message kinds (SW <-> offscreen <-> UI). */
export const KIND = {
  exec: "exec", // offscreen -> bg: run a wire request, return its response
  helloInfo: "hello-info", // offscreen -> bg: gather the hello payload
  socketStatus: "socket-status", // offscreen -> bg: report connected/disconnected
  tabsPush: "tabs-push", // bg -> offscreen: forward tabs_changed
  reconnect: "reconnect", // bg -> offscreen: settings changed, reconnect
  statusQuery: "status-query", // bg -> offscreen: are you connected? (SW restarted)
  getState: "get-state", // UI -> bg: current connection state
  listTabs: "list-tabs", // UI -> bg: this profile's tabs (all, with shared flag)
  getActivity: "get-activity", // UI -> bg: which tabs the AI touched just now
  toggleShare: "toggle-share", // UI -> bg: share/unshare a tab with the AI
  shareAll: "share-all", // UI -> bg: share/unshare every open tab at once
  activateTab: "activate-tab", // UI -> bg: focus a tab in Chrome (jump to it)
  settingsChanged: "settings-changed", // UI -> bg: options saved
  assigned: "assigned", // offscreen -> bg: persist the server-assigned label/slug
} as const;

/** The built offscreen document URL (WXT emits entrypoints/offscreen -> offscreen.html). */
export const OFFSCREEN_URL = "offscreen.html";

/** Keepalive alarm name. */
export const KEEPALIVE_ALARM = "monkbrowse-keepalive";
