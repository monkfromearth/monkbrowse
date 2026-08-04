# Single port: profiles are names, not ports

**Status:** implemented (this branch) · **Date:** 2026-08-01
**Builds on:** [2026-07-31-shared-daemon-design.md](2026-07-31-shared-daemon-design.md) (implemented)

## Why ports existed, and why they can go

The port-per-profile scheme (9222–9241) did two jobs:

1. **Identity** — a hard partition so profile A could never collide with
   profile B. But every extension already announces a stable `profileId`
   (uuid, persisted in `chrome.storage.local`) in its hello. With a single
   owner holding one registry, keying by `profileId` partitions natively —
   the port was a stand-in.
2. **Rendezvous** — the extension had to know where the server is. The owner
   election gave us exactly one server; one well-known port answers that.

Dropping the range removes the entire port-conflict bug class (two profiles
or two installs configured to the same port — the 2026-07-31 debugging
session), removes the only piece of extension configuration, and shrinks the
listener surface from 21 sockets to 2.

## The new model

```
 AI sessions ──stdio──▶ owner ──:9219── forwarders (unchanged)
                          │
                          └── ws :9222 ◀── every extension, every profile
                                           (identity = profileId in hello)
```

- **:9222** — the one extension port. All profiles, all installs connect
  here. Plain `ws://` on loopback everywhere (both ports) — no TLS; the
  transport never leaves 127.0.0.1. Authenticity comes from the control
  token below; the Origin check is only a browser-exclusion filter (it keeps
  web pages out, it does not authenticate anything).
- **:9219** — the control port (owner election + forwarders), unchanged.
- The registry keys on `profileId`. A reconnect with the same profileId
  replaces its own slot; different profileIds coexist on the same socket
  port. Nothing is ever rejected for being "in use".

## Addressing: slugs, not raw labels

Raw labels are display strings — case, spaces, emoji, unicode. Matching on
them invites "Work" vs "work" vs "Work " bugs. So every profile gets a
**slug**, derived server-side from its label: lowercase, alphanumerics
kept, everything else collapsed to single dashes, trimmed
(`"Work Laptop 💻"` → `work-laptop`). A label that normalizes to nothing
(symbols-only, whitespace, pure emoji) falls back to the server-assigned
default (`chrome-N`) instead of an empty slug. Slug collisions get a
numeric suffix in connection order (`work-laptop-2`).

The AI's `profile` argument resolves, in order:

1. **Exact profileId** — checked first so the escape hatch can never be
   shadowed by a slug that happens to look like a uuid.
2. **Exact slug** (`work-laptop`) — input is slugified first, so any casing
   or spacing of the label the user types still lands.
3. **Unique slug prefix** (`per` → `personal`).
4. **Unique profileId prefix** — last, since short hex prefixes could
   otherwise collide with slug prefixes.

Ambiguity throws an actionable error listing candidates as
`slug (profileId-prefix)`; `browser_list_tabs` prints the same pair.
Profiles with empty labels get server-assigned defaults (`chrome-1`,
`chrome-2`); the extension persists its assigned label after the first ack
so it survives server restarts. **Slugs are pinned to profileIds and survive owner
restarts**: the ack echoes the assigned slug and the extension persists it
next to its label, re-announcing it on every hello — so a promoted or
restarted owner rebuilds the same `slug -> profileId` map from the
extensions themselves (collisions broken deterministically: announced slug
wins over derived, ties by profileId sort). A slug can never silently start
pointing at a *different* profile; a label edit re-slugs on the next
reconnect and the old slug stays reserved-but-stale for that owner's
lifetime. An in-flight AI conversation therefore either reaches the same
profile or gets a clear "unknown profile" error — never a misroute.

Composite tab ids change from `port:tabId` to `profileId:tabId` internally
(uuids contain no `:`, so parsing stays unambiguous); user-facing addressing
stays "profile + tab number" exactly as today.

## What changes where

**`packages/protocol`**
- `HelloAck` loses `assignedPort`; gains `assignedLabel` (server-chosen
  default when the extension sends an empty label).
- Tool schemas: `profile` arg documented as label/profileId (type unchanged —
  string; numeric strings no longer mean ports).

**`packages/config`** — `basePort`/`portCount`/`listPorts`/`isPortInRange`
collapse to `extensionPort: 9222` + `controlPort: 9219`.

**`apps/server`**
- `ws-server.ts` binds one extension port (rebind-retry machinery stays — it
  now guards 2 ports instead of 21).
- `registry.ts`: `Map<profileId, ProfileConnection>`; port-based resolution
  and the bound-port messages simplify to "is :9222 ours" checks.
- `role.ts`/doctor: unchanged apart from the port list.

**`apps/extension`**
- Popup Settings: the port field is deleted; label remains. `getIdentity()`
  drops the stored port (ignore the old `wsPort` key).
- Offscreen doc always dials `ws://127.0.0.1:9222`.

**Docs** — ARCHITECTURE/PROTOCOL diagrams, GETTING-STARTED (delete the
"pick a port" step), the multi-session flow mockup.

## What this deletes

- Port-conflict rejections and their popup error path (kept: the generic
  offline-reason plumbing — still useful for version mismatch etc.).
- The 20-port bind loop, per-port slots, `isPortInRange`.
- Tests that exist only to pin port-conflict behavior (registry rejection
  tests, the offscreen rival-port scenario) — replaced by same-socket
  multi-profile coexistence tests.

## Migration: clean break (0.3.0)

Pre-1.0, both halves ship together. Extension 0.3 only dials 9222; server
0.3 only listens there. No dual-listen, no legacy branches.

Version negotiation is made explicit rather than accidental: `Hello` gains a
required `protocol: 1` field (integer, bumped on breaking wire changes) and
the ack echoes the server's. The exact rules:

- **0.2 extension → 0.3 server**: the hello handler parses with a lenient
  pre-schema (`{ protocol?: number }`) *before* the strict one, so even a
  0.2-shaped hello gets an explicit `ok:false` "update the extension" ack
  it can parse — rejection is reachable for legacy clients, not just a
  silent drop. The popup shows the reason via the offline-reason path.
- **0.3 extension → 0.2 server**: the old server ignores unknown hello
  fields and acks with `assignedPort` — which 0.3's `HelloAck` schema no
  longer accepts → the extension surfaces "update the server (`npx
  monkbrowse@latest`)" and retries slowly.
- **Missing/newer `protocol` value** on either side → reject with a message
  naming both numbers; never best-effort a mismatched wire.

Both directions get tests (a 0.2-shaped hello fixture against the 0.3
server; a 0.2-shaped ack fixture against the 0.3 extension parser).

## Security: localhost is not a trust boundary

Web pages can open WebSockets to `127.0.0.1` — and this port executes tool
calls, so a drive-by website must never be able to speak to it. An interim
mitigation shipped 2026-08-01: the control listener refuses any upgrade
carrying an `Origin` header and gates `call_tool` behind an accepted
`fwd_hello`. The 0.3 redesign completes the story:

- **Control port (:9219)** — reject any WebSocket upgrade that carries an
  `Origin` header **at all**, whatever its value (`https:`, `null`,
  `chrome-extension:`, custom schemes — browsers always send one; native
  processes don't). And require the token: the owner writes a random token
  to `~/.monkbrowse/control-token` (0600) and every forwarder must echo it
  in `fwd_hello` or be dropped; same-user processes can read it, web pages
  cannot.
- **Extension port (:9222)** — accept only an allow-listed set of exact
  `chrome-extension://<id>` Origins (the Web Store id + the dev/unpacked id,
  extendable via a CLI flag) — not any extension origin, or an arbitrary
  malicious extension gets a free pass. This also stops a web page from
  registering as a fake "profile".
- **profileId hijack** — the replace-same-profile rule means any client that
  knows a profileId could evict the real extension. With the Origin check
  only extensions can connect, which reduces this to "another extension you
  installed", the same trust level as today. Documented as the boundary:
  local same-user malware is out of scope.
- **Connection cap** — hard-cap concurrent extension sockets (e.g. 32) so a
  runaway client can't exhaust the owner. Policy: **reject new** sockets at
  the cap (never evict a live profile), with one exception — a hello whose
  profileId already holds a slot replaces its own old socket even at the
  cap, so a flapping extension can always reconnect. Sockets that have not
  completed hello count against a separate small pending pool (16, with the
  existing 10s hello timeout), so unidentified connections can neither fill
  the main cap nor accumulate unboundedly.

## Failure modes

| Case | Behavior |
| --- | --- |
| Two installs in one Chrome profile | Both connect as distinct profiles. Harmless; visible in `browser_list_tabs`. Remove one at leisure. |
| Duplicate labels | Tool calls that hit the ambiguity get the candidates list; first-hello default labels are server-uniqued. |
| VM / port forward | Forward :9222 only (plus :9219 if sessions live on both sides). Simpler than forwarding a range. |
| :9222 taken by a non-monkbrowse process | Existing rebind-retry + loud errors apply, now to a single port. |

## Test plan

- Registry: profileId keying, same-id reconnect replacement, slug/prefix/
  uuid resolution order, ambiguity errors, slug reservation across
  reconnect + label edit, server-assigned default labels.
- Integration: N profiles on ONE port via real sockets (the new coexistence
  guarantee), tools addressed by slug end-to-end.
- Security negatives: upgrade with an `https:` Origin rejected; `Origin:
  null` rejected on the control port; non-allow-listed
  `chrome-extension://` id rejected on the extension port; wrong/missing
  control token dropped; cap reached → new socket rejected while a
  same-profileId reconnect still replaces its own slot.
- Version negotiation: 0.2-shaped hello and ack fixtures against the 0.3
  parsers (both directions, per Migration).
- Extension: offscreen test loses the rival-port scenario, gains
  two-clients-one-port; bg-core tests unchanged (they never saw ports).
- Daemon tests: unchanged.

## Implementation order

1. Config + protocol shapes (incl. slug rules + control token in `fwd_hello`).
2. Registry re-key + slug resolution rules (+ tests, incl. collision suffixes).
3. ws-server single listener + Origin checks + connection cap; tools/composite ids.
4. Extension: identity/popup/offscreen simplification (+ tests).
5. Docs + mockup sweep; full suite; bump to 0.3.0 (publish on Doc's word).
