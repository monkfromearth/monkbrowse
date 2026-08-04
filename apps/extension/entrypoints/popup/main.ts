import { appConfig, docsPage } from "@monkbrowse/config";

import { KIND, TO } from "../../lib/constants";
import { getIdentity, saveSettings } from "../../lib/identity";
import type { PopupTab } from "../../lib/tabs";

const labelInput = document.getElementById("label") as HTMLInputElement;
const stat = document.getElementById("stat")!;
const statText = document.getElementById("statText")!;
const bar = document.getElementById("bar")!;
const search = document.getElementById("search") as HTMLInputElement;
const clearBtn = document.getElementById("clear") as HTMLButtonElement;
const shareAllBtn = document.getElementById("shareAll") as HTMLButtonElement;
const list = document.getElementById("list")!;
const count = document.getElementById("count")!;
const hint = document.getElementById("hint")!;
const tip = document.getElementById("tip")!;
const tipClose = document.getElementById("tipClose") as HTMLButtonElement;
const saved = document.getElementById("saved")!;
const connSummary = document.getElementById("connSummary")!;
const ctx = document.getElementById("ctx")!;

const TIP_KEY = "tipSeenShareNumber";
const THEME_KEY = "theme";
let allTabs: PopupTab[] = [];
let connected = false;
let lastError: string | null = null;
let shareAllMode = false;
let activeIds: number[] = [];

/** Tab-list responses from the SW carry both the tabs and the mode flag. */
interface TabsResponse {
  tabs: PopupTab[];
  shareAll?: boolean;
}
let tipSeen = true; // assume seen until storage says otherwise (no flash)

async function bg(kind: string, extra: Record<string, unknown> = {}): Promise<unknown> {
  try {
    const res = (await chrome.runtime.sendMessage({ to: TO.bg, kind, ...extra })) as
      | { ok: true; result: unknown }
      | { ok: false; error: string }
      | undefined;
    return res?.ok ? res.result : undefined;
  } catch {
    return undefined;
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return url;
  }
}

async function refreshStatus(): Promise<void> {
  const [{ label }, state] = await Promise.all([
    getIdentity(),
    bg(KIND.getState) as Promise<
      | { connected: boolean; label?: string; lastError?: string | null }
      | undefined
    >,
  ]);
  connected = Boolean(state?.connected);
  lastError = state?.lastError ?? null;
  stat.classList.toggle("live", connected);
  statText.textContent = connected ? "Connected" : "Offline";
  // Prefer the label the server acked (it may have assigned one).
  const shown = (state?.label || label).trim() || "This Chrome";
  connSummary.textContent = `${connected ? "Connected" : "Offline"} · ${shown}`;
  updateContext();
}

/** The one-line status strip: live activity beats "offline" beats hidden. */
function updateContext(): void {
  ctx.replaceChildren();
  const acting = activeIds.length
    ? allTabs.find((t) => activeIds.includes(t.tabId))
    : undefined;
  if (acting) {
    ctx.className = "ctx acting";
    ctx.hidden = false;
    const pulse = document.createElement("span");
    pulse.className = "pulse";
    const label = acting.slot != null ? `#${acting.slot}` : hostOf(acting.url);
    const b = document.createElement("b");
    b.textContent = label;
    ctx.append(pulse, document.createTextNode("AI is working on "), b);
    if (acting.slot != null) {
      ctx.append(document.createTextNode(` · ${hostOf(acting.url)}`));
    }
  } else if (!connected && (allTabs.length || lastError)) {
    ctx.className = "ctx warn";
    ctx.hidden = false;
    const msg = document.createElement("span");
    msg.className = "msg";
    // Show the real failure (e.g. the server's rejection reason) over the
    // generic nudge — a silent "Offline" with a known cause is a support trap.
    msg.textContent =
      lastError ?? "Not connected. Start your AI client to link this Chrome.";
    msg.title = msg.textContent; // full text on hover if it truncates
    const help = document.createElement("button");
    help.className = "ctxlink";
    help.type = "button";
    help.textContent = "How to connect →";
    help.addEventListener("click", () => openDocs("/guide/install"));
    ctx.append(msg, help);
  } else {
    ctx.hidden = true;
  }
}

function openUrl(url: string): void {
  void chrome.tabs.create({ url });
}
function openDocs(path: string): void {
  openUrl(docsPage(path));
}

// Named external targets used by [data-url] link rows in the Help tab.
const SHARE_TEXT =
  "monkbrowse lets your AI drive the Chrome tabs you choose to share. Logged in, local, private.";
const NAMED_URLS: Record<string, string> = {
  store: appConfig.webStoreUrl,
  repo: appConfig.repoUrl,
  x: `https://twitter.com/intent/tweet?text=${encodeURIComponent(SHARE_TEXT)}&url=${encodeURIComponent(appConfig.docsUrl)}`,
};

const GLOBE =
  '<svg class="fav blank" width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.6"/><path d="M3 12h18M12 3c2.5 2.4 2.5 15.6 0 18M12 3c-2.5 2.4-2.5 15.6 0 18" stroke="currentColor" stroke-width="1.6"/></svg>';

/** A tab's own favicon is reliable when loaded; fall back to a neutral globe. */
function faviconEl(t: PopupTab): Element {
  const u = t.favIconUrl;
  if (u && /^(https?:|data:)/.test(u)) {
    const img = document.createElement("img");
    img.className = "fav";
    img.alt = "";
    img.src = u;
    img.addEventListener("error", () => {
      const g = document.createElement("template");
      g.innerHTML = GLOBE;
      img.replaceWith(g.content.firstChild!);
    });
    return img;
  }
  const g = document.createElement("template");
  g.innerHTML = GLOBE;
  return g.content.firstChild as Element;
}

function tabRow(t: PopupTab): HTMLDivElement {
  const row = document.createElement("div");
  row.className = `row${t.active ? " active" : ""}${activeIds.includes(t.tabId) ? " acting" : ""}`;
  row.dataset.tab = String(t.tabId);
  row.setAttribute("role", "button");
  row.tabIndex = 0;
  row.setAttribute("aria-pressed", String(t.shared));
  row.setAttribute(
    "aria-label",
    `${t.shared ? "Shared" : "Not shared"}: ${t.title || hostOf(t.url)}`,
  );

  const meta = document.createElement("span");
  meta.className = "meta";
  const title = document.createElement("div");
  title.className = "title";
  title.textContent = t.title || "(untitled)"; // textContent: page titles are untrusted
  title.title = t.title || ""; // full title on hover
  const sub = document.createElement("div");
  sub.className = "sub";
  const host = document.createElement("span");
  host.className = "host";
  host.textContent = hostOf(t.url);
  sub.append(host);
  if (t.active) {
    const dot = document.createElement("span");
    dot.className = "live-dot";
    dot.title = "Active tab";
    sub.append(dot);
  }
  meta.append(title, sub);

  const end = document.createElement("span");
  end.className = "end";
  if (t.shared && t.slot != null) {
    const num = document.createElement("span");
    num.className = "num";
    num.textContent = `#${t.slot}`;
    // Teach the mental model: the number is how you address the tab to the AI.
    num.title = `Say "tab ${t.slot}" to point your AI at this tab`;
    end.append(num);
  }
  const go = document.createElement("button");
  go.className = "go";
  go.type = "button";
  go.title = "Go to this tab";
  go.setAttribute("aria-label", "Go to this tab");
  go.innerHTML =
    '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M6 3h7v7M13 3L4 12" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  go.addEventListener("click", async (e) => {
    e.stopPropagation();
    const res = await bg(KIND.activateTab, { tabId: t.tabId });
    // Tab gone between render and click: keep the popup open and drop the
    // stale row instead of closing on a jump that never happened.
    if (res) window.close();
    else void loadTabs();
  });
  const sw = document.createElement("span");
  sw.className = "sw";
  sw.setAttribute("aria-hidden", "true");
  sw.title = t.shared
    ? "Sharing with the AI — click to stop"
    : "Share this tab with the AI";
  end.append(go, sw);

  row.append(faviconEl(t), meta, end);

  const toggle = async (): Promise<void> => {
    const next = row.getAttribute("aria-pressed") !== "true";
    const res = (await bg(KIND.toggleShare, { tabId: t.tabId, shared: next })) as
      | TabsResponse
      | undefined;
    if (res) setTabs(res);
  };
  row.addEventListener("click", () => void toggle());
  row.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      void toggle();
    }
  });
  return row;
}

function groupHeader(text: string): HTMLDivElement {
  const h = document.createElement("div");
  h.className = "group";
  h.textContent = text;
  return h;
}

/**
 * True when the header button should read (and act as) "Clear": Share All mode
 * is on, or every tab is already shared manually. The label in render() and
 * the click action MUST agree — both go through here.
 */
function inClearState(): boolean {
  return shareAllMode || (allTabs.length > 0 && allTabs.every((t) => t.shared));
}

function render(): void {
  const term = search.value.trim().toLowerCase();
  const shared = allTabs.filter((t) => t.shared).length;
  count.textContent = !allTabs.length
    ? ""
    : shareAllMode
      ? `All ${allTabs.length} shared · new tabs too`
      : `${shared} of ${allTabs.length} shared`;
  bar.hidden = allTabs.length === 0;
  clearBtn.hidden = search.value.length === 0;
  hint.hidden = !(allTabs.length > 0 && shared === 0 && !term);
  // First-share teaching moment: once they share a tab, show how to address it.
  tip.hidden = !(shared > 0 && !tipSeen && !term);
  const showClear = inClearState();
  shareAllBtn.textContent = showClear ? "Clear" : "Share all";
  shareAllBtn.title = showClear
    ? "Stop sharing every tab"
    : "Share every tab, including ones you open later";

  const shown = term
    ? allTabs.filter(
        (t) =>
          t.title.toLowerCase().includes(term) ||
          hostOf(t.url).toLowerCase().includes(term),
      )
    : allTabs;

  list.replaceChildren();
  if (!allTabs.length) {
    const empty = document.createElement("div");
    empty.className = "noresult";
    empty.textContent = "No open tabs.";
    list.append(empty);
    return;
  }
  if (!shown.length) {
    const none = document.createElement("div");
    none.className = "noresult";
    none.textContent = "No tabs match your search.";
    list.append(none);
    return;
  }

  // Shared tabs float to the top (in slot order) so the AI's set is always
  // visible at a glance; everything else follows in tab order.
  const sharedTabs = shown
    .filter((t) => t.shared)
    .sort((a, b) => (a.slot ?? 0) - (b.slot ?? 0));
  const otherTabs = shown.filter((t) => !t.shared);
  const headers = sharedTabs.length > 0 && otherTabs.length > 0;

  if (headers && sharedTabs.length) list.append(groupHeader("Shared"));
  for (const t of sharedTabs) list.append(tabRow(t));
  if (headers && otherTabs.length) list.append(groupHeader("Other tabs"));
  for (const t of otherTabs) list.append(tabRow(t));
}

function setTabs(res: TabsResponse): void {
  allTabs = res.tabs;
  if (res.shareAll !== undefined) shareAllMode = res.shareAll;
  render();
  updateContext();
}

async function loadTabs(): Promise<void> {
  const res = (await bg(KIND.listTabs)) as TabsResponse | undefined;
  setTabs(res ?? { tabs: [] });
}

// --- live "AI is acting here": poll while the popup is open ---
function applyActivity(): void {
  const set = new Set(activeIds);
  for (const row of list.querySelectorAll<HTMLElement>(".row")) {
    row.classList.toggle("acting", set.has(Number(row.dataset.tab)));
  }
  updateContext();
}

async function pollActivity(): Promise<void> {
  const res = (await bg(KIND.getActivity)) as { active: number[] } | undefined;
  const next = res?.active ?? [];
  // Only touch the DOM when the set actually changes (avoids needless reflow).
  if (next.length !== activeIds.length || next.some((id) => !activeIds.includes(id))) {
    activeIds = next;
    applyActivity();
  }
}

// Wire docs links (data-doc) and external links (data-url) throughout the popup.
for (const el of document.querySelectorAll<HTMLElement>("[data-doc]")) {
  el.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    openDocs(el.dataset.doc!);
  });
}
for (const el of document.querySelectorAll<HTMLElement>("[data-url]")) {
  el.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const key = el.dataset.url!;
    openUrl(NAMED_URLS[key] ?? key);
  });
}

// "Tell a friend" — copy the public link, with inline confirmation.
const copyLink = document.getElementById("copyLink");
const copySub = document.getElementById("copySub");
copyLink?.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(appConfig.docsUrl);
    if (copySub) {
      copySub.textContent = "Copied!";
      copySub.classList.add("done");
      setTimeout(() => {
        copySub.textContent = "Copy the link";
        copySub.classList.remove("done");
      }, 1600);
    }
  } catch {
    openUrl(appConfig.docsUrl); // clipboard blocked — just open it
  }
});

// --- tabs: Tabs / Settings / Help ---
const tabButtons = [...document.querySelectorAll<HTMLElement>(".tab")];
const panels = [...document.querySelectorAll<HTMLElement>(".panel")];
function showTab(name: string): void {
  for (const b of tabButtons) {
    b.setAttribute("aria-selected", String(b.dataset.tab === name));
  }
  for (const p of panels) p.hidden = p.dataset.panel !== name;
  if (name === "tabs") search.focus();
}
tabButtons.forEach((b, i) => {
  b.addEventListener("click", () => showTab(b.dataset.tab!));
  b.addEventListener("keydown", (e) => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      const next = (i + (e.key === "ArrowRight" ? 1 : tabButtons.length - 1)) % tabButtons.length;
      const btn = tabButtons[next];
      btn?.focus();
      btn?.click();
    }
  });
});

// --- theme: System / Light / Dark (Settings) ---
const segBtns = [...document.querySelectorAll<HTMLElement>(".seg-btn")];
function applyTheme(theme: string): void {
  const t = theme === "light" || theme === "dark" ? theme : "system";
  if (t === "system") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme", t);
  for (const b of segBtns) b.setAttribute("aria-pressed", String(b.dataset.theme === t));
}
segBtns.forEach((b) => {
  b.addEventListener("click", () => {
    const t = b.dataset.theme ?? "system";
    void chrome.storage.local.set({ [THEME_KEY]: t });
    applyTheme(t);
  });
});

// Version in the Help/About line.
const ver = document.getElementById("ver");
if (ver) ver.textContent = `v${chrome.runtime.getManifest().version}`;

// --- keyboard: search-first, arrow through rows, Esc clears or closes ---
function rowEls(): HTMLElement[] {
  return [...list.querySelectorAll<HTMLElement>(".row")];
}

search.addEventListener("input", render);
clearBtn.addEventListener("click", () => {
  search.value = "";
  render();
  search.focus();
});
tipClose.addEventListener("click", () => {
  tipSeen = true;
  void chrome.storage.local.set({ [TIP_KEY]: true });
  render();
});
search.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown") {
    e.preventDefault();
    rowEls()[0]?.focus();
  } else if (e.key === "Escape") {
    if (search.value) {
      search.value = "";
      render();
    } else {
      window.close();
    }
  }
});

list.addEventListener("keydown", (e) => {
  const rows = rowEls();
  const i = rows.indexOf(document.activeElement as HTMLElement);
  if (e.key === "ArrowDown") {
    e.preventDefault();
    rows[Math.min(rows.length - 1, i + 1)]?.focus();
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    if (i <= 0) search.focus();
    else rows[i - 1]?.focus();
  } else if (e.key === "Escape") {
    e.preventDefault();
    search.focus();
  } else if (
    e.key.length === 1 &&
    e.key !== " " &&
    !e.ctrlKey &&
    !e.metaKey &&
    !e.altKey
  ) {
    // Start typing anywhere in the list to jump to the search box.
    search.value += e.key;
    search.focus();
    render();
    e.preventDefault();
  }
});

shareAllBtn.addEventListener("click", async () => {
  // "Share all" enters the persistent mode; "Clear" exits it and unshares all.
  const res = (await bg(KIND.shareAll, { shared: !inClearState() })) as
    | TabsResponse
    | undefined;
  if (res) setTabs(res);
});

async function load(): Promise<void> {
  const [{ label }, stored] = await Promise.all([
    getIdentity(),
    chrome.storage.local.get([TIP_KEY, THEME_KEY]),
  ]);
  applyTheme(String(stored[THEME_KEY] ?? "system")); // apply theme ASAP
  tipSeen = Boolean(stored[TIP_KEY]);
  labelInput.value = label;
  await Promise.all([refreshStatus(), loadTabs()]);
  search.focus(); // land in the search box so you can filter immediately
  void pollActivity();
  setInterval(() => void pollActivity(), 700);
}

document.getElementById("save")!.addEventListener("click", async () => {
  if (!labelInput.value.trim()) {
    // Empty name = "auto-name me": ask for the optional identity permission
    // (this click is the required user gesture). Denied is fine — the server
    // assigns a unique chrome-N instead.
    await chrome.permissions
      .request({ permissions: ["identity", "identity.email"] })
      .catch(() => false);
  }
  await saveSettings(labelInput.value);
  await chrome.runtime.sendMessage({ to: TO.bg, kind: KIND.settingsChanged });
  saved.classList.add("show");
  for (const delay of [400, 900, 1600]) setTimeout(refreshStatus, delay);
  setTimeout(() => saved.classList.remove("show"), 2000);
});

void load();
