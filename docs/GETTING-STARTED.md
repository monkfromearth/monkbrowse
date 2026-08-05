# Getting started

Get monkbrowse driving your real Chrome — one profile first, then many.

## Prerequisites

- **Node** (for `npx`) — or Bun / pnpm if you prefer `bunx` / `pnpm dlx`
- **Chrome** (or any Chromium browser with MV3 + offscreen support)
- An MCP client: Claude, Cursor, VS Code (agent mode), Windsurf, or the MCP Inspector

## 1. Add the server to your MCP client

The server is on npm, so your client just runs it — nothing to download or build:

```jsonc
{
  "mcpServers": {
    "monkbrowse": { "command": "npx", "args": ["-y", "monkbrowse"] }
  }
}
```

One-click buttons and the exact spot each client keeps this are on the **[Install page](https://monkfromearth.github.io/monkbrowse/guide/install)**. Options (rarely needed): `--control-port <n>` (default `9219`) moves the session control port, and `--allow-extension <id...>` allow-lists extra extension ids (needed for unpacked/dev builds — see below). `--port <n>` exists for tests only: the extension always dials `127.0.0.1:9222`, so moving the server's port without rebuilding the extension just breaks the connection.

## 2. Install the extension in your first profile

Install monkbrowse from the **[Chrome Web Store](https://chromewebstore.google.com/detail/monkbrowse/ilkfoegakbcdibloiddkcbnpgjkgjgmd)** (one click, auto-updates). Then:

1. Click the **monkbrowse** toolbar icon — the popup opens.
2. That's it — the extension connects to the local server (`127.0.0.1:9222`) on its own; there is nothing to configure. Optionally set a **Name** (e.g. `Work`) in Settings; the AI addresses the profile by the slug derived from it (`work`). No name set → one is derived from the profile's signed-in account, or the server assigns `chrome-1`, `chrome-2`, ….
3. The status reads **Connected** once it reaches a running server.

> Each Chrome profile is its own world, so install the extension in each profile you want the AI to reach.

> **Running an unpacked/dev build?** The server only accepts allow-listed extension ids (the Web Store id by default). Unpacked builds get a path-derived id, so start the server with `--allow-extension <your-id>` (the id shown on `chrome://extensions`).

> **A server must be running for it to connect.** The extension alone connects
> to nothing. Your MCP client starts the server when it launches — but to check
> the connection on its own, run the doctor (next).

## Quick check — is the extension connecting?

Run the **doctor** — a bare server that speaks no MCP and just prints who
connects. Close your AI app first: only one process at a time can hold the
extension port, and the doctor exits with a plain message if it is taken.

```bash
npx -y monkbrowse doctor                                # installed from npm
npx -y monkbrowse doctor --allow-extension <your-id>    # unpacked build
npx -y monkbrowse doctor --probe                        # also read the shared tab
bun run doctor                                          # from a clone
```

Load the extension, and you should see:

```
  [time] connected profiles:
      ✓ Work  ·  profile "work"  ·  12 tabs
```

With `--probe` it goes one step further and reads the active shared tab once,
printing its title, URL, and element count — that proves the whole chain, not
just the handshake:

```
      ↳ read active tab: "Hacker News" (https://news.ycombinator.com) — 84 elements found
```

If you see that, the browser half works — any remaining issue is on the MCP
side (server not launched by your client, or a tool call). If you *don't*, open
the extension's **offscreen** console (Step "Troubleshooting" below) to see why.
Stop the doctor with Ctrl-C before starting your MCP client.

Then, with your MCP client running, ask your AI to run `browser_list_tabs`.

## Share the tabs the AI may use

By default the AI sees **nothing**. In the popup, each tab has a **Share** toggle — flip on the tabs you want the AI to control. Only shared tabs get a number (1, 2, 3…) and appear in `browser_list_tabs`; the rest stay private. Unshared tabs (banking, email, whatever) are invisible to the AI, and a tool call against one is refused.

So the flow is: **share a tab → it gets a number → tell your AI "on tab 2, …".**

## 4. Add more profiles

Chrome runs each profile as its own world, so the extension is installed per profile:

1. Switch to another Chrome profile (or create one).
2. Install the **same** extension there (Web Store — or Load unpacked for a dev build).
3. Optionally give it a **Name** in Settings (e.g. `Personal`). It connects to the same server on its own.

The single server now sees both — every profile shares port `9222`, and each is identified by its own `profileId` (a stable uuid the extension announces). `browser_list_tabs` aggregates every profile, with each tab shown as a **simple number** (1, 2, 3…) — the same number in that profile's popup. Address a tab as `{ profile, tab }`; address a profile by its slug (`personal`), a unique prefix, or its profileId — or omit `profile` to use the focused one.

> Profiles never conflict: a reconnecting profile only ever replaces its own old socket, and a new profile never kicks another off (up to 32 at once).

## 5. Verify it works

Ask the AI (or use the MCP Inspector: `bun run --cwd apps/server inspector`):

- `browser_list_tabs` → tabs from every connected profile, each shown as `Label — profile "slug" (id-prefix)`
- `browser_navigate { profile: "work", url: "https://example.com" }` → drives that profile
- `browser_snapshot { profile: "personal" }` → reads the other profile's active tab

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| "No browser profile is connected" | The extension isn't connected. Open its popup — the status dot should be green **Connected**; if not, check your MCP client is running (it launches the server). To see which half is at fault, close the client and run `npx -y monkbrowse doctor`. |
| Doctor says the port is already in use | Something else holds `:9222` — almost always a monkbrowse server your AI app started. Quit that app and re-run. |
| Unpacked build never connects | The server only accepts allow-listed extension ids, and unpacked ids are path-derived. Start it with `--allow-extension <your-id>`. |
| Popup says "update the extension" / "update the server" | Version mismatch across the wire (`protocol` check). Update the named side — `npx monkbrowse@latest` for the server, Web Store auto-update (or rebuild) for the extension. |
| Tool hangs then times out | The target tab is a `chrome://` / Web Store page (Chrome blocks scripting there), or the service worker was asleep — retry; it reconnects. |
| Badge flips on/off | Normal MV3 service-worker cycling; the offscreen socket + alarm reconnect keep it alive. Persistent flapping → check a server is running. |
| Snapshot looks sparse | The accessibility walker surfaces interactive/structural elements; very custom widgets may under-report. Capture a fresh snapshot before acting on a `ref`. |

## What's where

- Architecture & request lifecycle → [ARCHITECTURE.md](ARCHITECTURE.md)
- Wire protocol & message catalog → [PROTOCOL.md](PROTOCOL.md)
- Every tool and its arguments → [TOOLS.md](TOOLS.md)
