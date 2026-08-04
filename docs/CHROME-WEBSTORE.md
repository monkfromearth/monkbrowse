# Chrome Web Store submission playbook

Everything needed to publish the monkbrowse extension. Copy the text blocks straight into the [Developer Dashboard](https://chrome.google.com/webstore/devconsole).

## 0. One-time prerequisites

- A **Chrome Web Store developer account** ($5 one-time fee) at <https://chrome.google.com/webstore/devconsole>.
- The packaged zip (rebuild any time with `bun run package:extension`):
  - `apps/extension/dist/monkbrowse-<version>-chrome.zip`
- Privacy policy URL (already live): <https://monkfromearth.github.io/monkbrowse/privacy>

## 1. Upload

Dashboard → **Add new item** → upload the zip. It reads the manifest (name, version, icons) automatically.

## 2. Store listing

| Field | Value |
|---|---|
| **Name** | monkbrowse |
| **Summary** (≤132) | Let your AI drive the Chrome tabs you choose to share. Logged in, local, private. Works with Claude, Cursor, VS Code, and more. |
| **Category** | Developer Tools |
| **Language** | English |

**Description:**

```
monkbrowse lets an AI assistant drive the Chrome you already use — logged in, with your real profile — instead of a fresh, empty browser. You stay in control: by default the AI sees nothing, and you toggle exactly which tabs it may read and act on. Each shared tab gets a number, so you can just say "on tab 1, do X."

Why it's different:
• Uses your real, logged-in sessions (cookies, 2FA) — it works on sites that block bots and headless browsers.
• One assistant can drive many tabs across many Chrome profiles at the same time.
• 100% local and private: the extension talks only to a server on your own machine. No telemetry, no account, nothing sent to us.

Works with any MCP client: Claude, Cursor, VS Code, Windsurf, Gemini CLI, Codex, and more. Install the free monkbrowse server alongside your AI app (npx -y monkbrowse), then share a tab and go.

Full setup guide: https://monkfromearth.github.io/monkbrowse/guide/install
```

## 3. Graphic assets — ready in `store-assets/`

All generated (branded frames with the real popup design). Regenerate any time with `bash store-assets/render.sh`.

| Asset | Spec | File |
|---|---|---|
| Store icon | 128×128 PNG | ✅ ships in the zip (`icon/128.png`) |
| Screenshot 1 — core value | 1280×800 | ✅ `store-assets/screenshot-1.png` |
| Screenshot 2 — privacy/control | 1280×800 | ✅ `store-assets/screenshot-2.png` |
| Screenshot 3 — live activity | 1280×800 | ✅ `store-assets/screenshot-3.png` |
| Small promo tile | 440×280 | ✅ `store-assets/tile-small.png` |
| Marquee tile | 1400×560 | ✅ `store-assets/tile-marquee.png` |

Upload screenshots 1→3 in order (they read as a story: drive shared tabs → you choose per tab → watch it work). The tiles are optional but improve placement.

## 4. Privacy tab (required — this is where reviews get stuck)

**Single purpose:**

```
monkbrowse connects your browser to a local AI assistant (via the Model Context Protocol) and lets it read and act on the specific tabs you choose to share.
```

**Permission justifications** (paste per permission):

| Permission | Justification |
|---|---|
| `tabs` | List the tabs you choose to share and read their title/URL so you can pick which ones the AI may use and so the AI can target a specific tab. |
| `scripting` | Inject a content script into a shared tab to read its accessibility structure and perform the actions you ask for (click, type, scroll). |
| `storage` | Remember your per-tab share choices and this profile's identity (name, stable id) across browser restarts. |
| `identity`, `identity.email` (optional) | Requested only when you save an empty profile name: auto-names this Chrome profile from its signed-in account (email local part) so the AI can address it without you typing a name. Read locally, stored locally, never transmitted beyond your local server. Declining just means the server assigns a generic name. |
| `offscreen` | Hold the local WebSocket connection to the monkbrowse server in an offscreen document so it survives the service worker sleeping. |
| `alarms` | Periodically wake the extension to keep the local connection alive. |
| `activeTab` | Resolve the currently active tab when a request does not name one. |
| Host permission `<all_urls>` | You may share a tab on any website; the extension only accesses a page after you explicitly toggle that tab "shared." It runs on all sites because you decide, per tab, which ones. |

**Data usage disclosures** (check these):

- Does NOT collect or use data for anything beyond the single purpose above.
- Not sold or transferred to third parties. Not used for creditworthiness/lending.
- Not used for purposes unrelated to the single purpose.
- **Remote code:** No — all code is bundled in the package.

**Privacy policy URL:** `https://monkfromearth.github.io/monkbrowse/privacy`

## 5. Distribution

- Visibility: **Public** (or Unlisted first if you want to test the live listing privately).
- Regions: all.

## 6. Submit

Click **Submit for review**. First reviews typically take a few days. On approval, the public URL becomes:

```
https://chromewebstore.google.com/detail/monkbrowse/<ITEM_ID>
```

## 7. Status — submitted

Submitted and **pending review**. Item ID: `ilkfoegakbcdibloiddkcbnpgjkgjgmd`.
Live URL (works once approved):

```
https://chromewebstore.google.com/detail/monkbrowse/ilkfoegakbcdibloiddkcbnpgjkgjgmd
```

This real URL is already wired into `@monkbrowse/config` (popup "Rate" link), the
docs Install page, and getting-started. On approval, drop the "Listing in review"
note on the docs Install page.
