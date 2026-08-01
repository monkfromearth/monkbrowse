# 2026-08-01 — shared daemon, Share All, connection-failure fixes

Branch: `2026-08-01-shared-daemon-share-all` · unreleased (targets 0.2.2/0.3.0 on publish)

## Fixed

- **Silent "Offline" with a live server.** A hello rejection (port conflict
  between two extension installs/profiles, version mismatch) died in the
  offscreen console while the popup showed a bare "Offline". The reason now
  travels offscreen → service worker → popup and is shown in the warning
  strip; rejected connections retry slowly (~30s backoff) instead of
  stopping forever, so the extension self-heals when the conflict clears.
- **Half-alive server when ports are taken.** A second monkbrowse instance
  used to bind nothing and fail tools with a misleading "no profile
  connected". Taken ports are now retried every 5s (the instance takes over
  when the rival exits) and tool errors name the real cause, including the
  VM/port-forward case.
- Hello rejection message now spells out the duplicate-extension case
  (Web Store copy + unpacked build on the same port).

## Added

- **Owner election (shared daemon).** Every monkbrowse process races for a
  control port (9219, `--control-port`). The winner runs the real server;
  the rest become forwarders that proxy their session's MCP tool calls to
  it — so browser tools work from every AI session, not just the first.
  SIGKILLing the owner promotes a forwarder within ~1s; extensions
  reconnect on their own. New wire messages: `fwd_hello`, `call_tool`.
- **Control-port hardening.** Upgrades carrying an Origin header are refused
  (web pages can reach 127.0.0.1) and `call_tool` requires an accepted
  `fwd_hello`. A shared-secret token is designed for 0.3.
- **Share All mode.** "Share all" in the popup is now persistent: tabs
  opened later are auto-shared with the next number, the badge reads "All",
  unsharing one tab exits the mode keeping the rest shared, "Clear" exits
  and unshares everything.
- **Full-stack e2e** (`bun run e2e`): headless Chrome for Testing loads the
  built extension, the real popup UI is driven over CDP, real server
  binaries speak real MCP stdio — 13 checks covering connect, Share All,
  tool calls via owner and forwarder, screenshots, and SIGKILL promotion.
- Forwarded calls that lose the owner mid-call report an **unknown outcome**
  and require a state check before retrying mutations (never auto-retried).
- `--base-port` / `--ports` / `--control-port` are validated (range +
  control-port outside the profile range).

## Changed

- Service-worker message handling extracted to `lib/bg-core.ts` (entrypoint
  is lifecycle wiring only) so it runs under the fake-chrome test harness.
- `createMcpServer` delegates tool execution through the election `Role`;
  registry/queue construction moved inside the owner runtime.
- `startListeners` returns a `Listeners` handle (`servers` + idempotent
  `close()`) instead of a raw array.

## Code-quality pass (thermo-nuclear review)

- **Forwarded-call timeout fixed.** The proxy budget was borrowed from the
  wire-message timeout table via a cast (tool names only coincidentally match
  wire names) and under-cut action tools, which run a wire call *plus* an
  aria snapshot — e.g. `browser_navigate` could take ~90s owner-side against
  a 65s proxy budget, yielding a false "outcome unknown" error. Replaced
  with one flat generous budget (120s): the owner enforces the real
  per-message timeouts, so the proxy timeout only needs to catch a hung or
  dead owner.
- `tryStartOwner` flattened: the bind race (`bindControlPort`), the
  per-client control handler (`serveControlClient`), and owner startup are
  now separate flat functions instead of a Promise constructor wrapping an
  async IIFE five levels deep.
- `ConnectionRegistry.boundPorts` starts as all configured ports instead of
  a nullable "assume bound" tri-state; both error-message guards lost their
  null branch.
- Server `ToolResult` is now an alias of the protocol's `CallToolResult`
  (the control-wire schema), so a tool returning content the forwarding
  path can't carry fails typecheck instead of failing a runtime parse.
- Popup "Share all"/"Clear" state is computed by a single `inClearState()`
  used by both the label and the click action (was two slightly different
  expressions).
- `bg-core` tab-list responses share one `tabsResponse()` helper; the
  offscreen rejection path names its magic number
  (`ATTEMPT_AT_BACKOFF_CAP`).
- Popup: clicking a tab row whose tab just closed no longer closes the
  popup on a jump that never happened — it refreshes the list instead
  (CodeRabbit, 1 finding on the re-review).

## Docs

- `docs/plans/2026-07-31-shared-daemon-design.md` — the daemon design, as
  built, with retry/outcome semantics and access control.
- `docs/plans/2026-08-01-single-port-design.md` — proposed 0.3: one
  extension port, profiles addressed by slug (profileId escape hatch),
  Origin allow-list + control token, explicit protocol-version negotiation,
  clean-break migration.
- `docs/multi-session-flow.html` — interactive diagram of the target model
  (tool-call path and owner-death promotion, runnable in a browser).

## Tests

128 tests across the workspace (96 on main; 32 new): registry bound-port
messaging, control-plane election/forwarding/promotion (in-process and
real-process SIGKILL), control-port security negatives, Share All
transitions, offscreen lifecycle against a real WebSocket server — plus the
13-check Chrome e2e harness outside the unit suite. CodeRabbit reviewed the
full branch diff twice: 19 findings addressed (2 skipped with reasons),
then 1 doc-drift finding fixed.
