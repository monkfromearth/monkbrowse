# 2026-08-01 — single port: profiles are names, not ports (0.3.0)

Branch: `2026-08-01-single-port` · stacked on `2026-08-01-shared-daemon-share-all` · implements `docs/plans/2026-08-01-single-port-design.md` · clean break: extension 0.3 ↔ server 0.3 only.

## Changed (the model)

- **One extension port.** Every Chrome profile's extension connects to
  `:9222`; the 9222-9241 range, the popup's Port field, `--base-port` and
  `--ports` are gone. The listener surface shrinks from 21 sockets to 2
  (`:9222` extensions, `:9219` control). The rebind-retry loop and the
  loud taken-port errors carry over, now guarding one port.
- **Identity is `profileId`.** The registry keys on the extension's stable
  uuid. Nothing is ever rejected as "port in use": a same-profileId
  reconnect replaces its own socket, different profiles coexist on the one
  port. The whole port-conflict bug class (two profiles or two installs on
  the same port) is deleted, with its popup error path.
- **Addressing by name.** Every profile gets a server-assigned **slug**
  derived from its label ("Work Laptop 💻" → `work-laptop`; collisions get
  `-2`, `-3`). The `profile` tool argument is now a string resolving in
  order: exact profileId, exact slug (input slugified first), unique slug
  prefix, unique profileId prefix — ambiguity lists candidates. Slugs are
  pinned: the ack returns `assignedLabel`/`assignedSlug`, the extension
  persists and re-announces them, so a promoted or restarted owner rebuilds
  the same slug → profileId map (announced beats derived; ties by profileId
  sort). A label edit re-slugs; the old slug keeps routing to the same
  profile for that owner's lifetime — never a misroute.
- Composite tab ids internally are `profileId:tabId` (were `port:tabId`).

## Added

- **Profile auto-naming.** With no user label, the extension derives one
  from the Chrome profile's signed-in account (chrome.identity email
  local-part, e.g. `sameer.khan`); signed-out/denied profiles get server
  defaults `chrome-1`, `chrome-2` — always unique, never a conflict.
  `identity` + `identity.email` are **optional permissions**, requested by
  the popup only when you save an empty name (a required permission would
  disable every existing install on auto-update until re-approved).
- **Explicit protocol negotiation.** `Hello` carries `protocol: 1`; the ack
  echoes the server's. A 0.2 extension gets a parseable "update the
  extension" rejection (via a lenient pre-parse + a compat `assignedPort: 0`
  field); a 0.3 extension against a 0.2 server surfaces "update the server
  (npx monkbrowse@latest)". Both directions have fixture tests.
- **Control-port token.** The owner writes a random token to
  `~/.monkbrowse/control-token` (0600); `fwd_hello` must echo it. Web pages
  can reach 127.0.0.1 but can't read files — plus the existing any-Origin
  refusal on `:9219`.
- **Extension-port origin allow-list.** Only exact
  `chrome-extension://<id>` Origins are admitted (Web Store id by default;
  unpacked/dev ids via `--allow-extension <id...>` on the server and
  doctor). Web pages, native clients, and arbitrary extensions are dropped
  before the handshake.
- **Connection caps.** 32 connected profiles (reject new, never evict; a
  same-profileId reconnect always works), 16 pre-hello sockets.

## Removed

- Port-per-profile everywhere: `listPorts`/`isPortInRange`/`basePort`/
  `portCount`, per-port registry slots, the 20-port bind loop, the popup
  Port field + validation, `assignedPort` in the ack (except as migration
  ballast on rejections), port-conflict registry/offscreen tests.

## Tests

148 tests across the workspace (128 on the daemon branch): slug assignment/
collisions/steal-and-tie-break, resolution order + ambiguity, caps,
multi-profile-on-one-port integration (real sockets), origin-gate negatives
(web page, rogue extension id, missing origin), wrong-token rejection, 0600
token file, migration fixtures both directions, offscreen legacy-server
detection + assigned-slug persistence. The 13-check Chrome e2e reworked for
the fixed port (Chrome first to learn the unpacked id, `--allow-extension`,
scratch $HOME for the token, fail-fast if 9222/9219 are taken) — all
passing end to end.

CodeRabbit on the branch diff: 5 findings, all addressed — optional
identity permission (auto-update safety), a socket is bound to its first
profileId (no mid-connection rebind), constant-time control-token compare,
user labels never clobbered by an in-flight ack, `--port` documented as
test-only.
