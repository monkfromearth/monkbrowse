# Shared daemon: browser tools in every AI session

**Status:** implemented 2026-08-01 (`apps/server/src/control/role.ts`) · **Date:** 2026-07-31
*(The profile port range 9222–9241 described below is historical — superseded by the single-port model; see [2026-08-01-single-port-design.md](2026-08-01-single-port-design.md).)*
**Visual:** [docs/multi-session-flow.html](../multi-session-flow.html) — interactive diagram of election, forwarding, and promotion (open in a browser).

## The problem

MCP over stdio means every AI session (each Claude Code window, Cursor, etc.)
spawns its **own** `monkbrowse` process. Chrome profiles connect to ports
9222–9241, and only the **first** process binds them. Result: browser tools
work in exactly one session — whichever happened to spawn first. Every other
session's monkbrowse runs half-alive (since 2026-07-31 it at least says so
loudly and takes the ports over when the owner exits, but it still can't serve
tools while the owner lives).

Goal: every session gets working browser tools, with **zero config change** —
still `npx monkbrowse` over stdio, no manual daemon to install or start.

## Design: owner election + stdio forwarders

Every `monkbrowse` process is both binaries in one. At startup it races to
bind a single well-known **control port** (`9219`, `127.0.0.1` only, below the
profile range; `--control-port` to override):

- **Wins the bind → OWNER.** Runs everything the server runs today (profile
  ports, registry, per-tab queues) *plus* a control WebSocket listener on 9219
  that accepts forwarders.
- **Loses the bind → FORWARDER.** Connects to `ws://127.0.0.1:9219` as a
  client and becomes a thin proxy: MCP stdio on the front, the owner on the
  back. No registry, no queue, no profile ports.

```
 session A ──stdio──▶ monkbrowse (OWNER)  ◀──WSS 9222+── Chrome profiles
 session B ──stdio──▶ monkbrowse (fwd) ──WS 9219──▶ owner
 session C ──stdio──▶ monkbrowse (fwd) ──WS 9219──▶ owner
```

### Control protocol

Reuses `@monkbrowse/messaging` (`Peer`) — same envelope as the extension wire.
Access control (implemented 2026-08-01): the owner refuses any WebSocket
upgrade that carries an `Origin` header (web pages can open sockets to
127.0.0.1 and this port executes tool calls; browsers always send Origin,
native processes never do), and `call_tool` is rejected until the
connection's `fwd_hello` has been accepted — an unidentified or
version-rejected client cannot drive the browser. A shared-secret control
token is layered on top in the 0.3 single-port design.
Two message types in `packages/protocol`:

- `fwd_hello` → `{ pid, version }` / ack `{ ok, version, reason? }`. The owner
  rejects a version mismatch with an actionable reason (npx caches can hold
  different versions per session; the error tells the user to clear them).
- `call_tool` → `{ name, args }` / `{ content, isError }`. The forwarder
  validates args with the shared zod schema (fail fast, no round trip), then
  ships the call; the owner runs the existing handler and returns the MCP
  result. Timeout: the tool's `messageTimeouts` entry + a 5s proxy margin.
  **Retry semantics**: the forwarder never auto-retries. If the link drops
  mid-call the outcome is genuinely unknown (the click may have landed), so
  the error says exactly that and requires a state check (`browser_snapshot`
  or equivalent) before any mutation is retried; reads can simply be re-run. No cross-promotion call
  dedup is attempted — an operation-id scheme isn't worth its weight while
  every tool is either a read or observable via `browser_snapshot`.

Serialization stays owner-side: `TargetQueueManager` already keys on
`{profile, tab}`, so calls from three sessions to one tab queue exactly like
calls from one session — no new locking.

### Owner death and promotion

The owner exits (its session closed). Its profile ports *and* the control port
free up.

1. Every forwarder's control socket closes → each schedules a jittered retry
   (`backoffDelay`, 0–2s) and races to bind 9219.
2. The winner **promotes**: starts the profile listeners (the rebind-retry
   machinery from 2026-07-31 already handles ports that linger in TIME_WAIT)
   and the control listener. Losers reconnect as forwarders.
3. Chrome extensions reconnect on their own (existing backoff) and re-hello
   with their full tab list, so the new owner's registry rebuilds itself.
   In-flight calls fail with a normal MCP tool error; the AI retries.

No state handoff is needed — the registry is a cache of what the extensions
re-announce anyway.

### Failure modes

| Failure | Behavior |
| --- | --- |
| Two processes start at once | OS guarantees one bind wins; loser forwards. |
| Owner dies mid-call | Forwarder's pending `call_tool` rejects → MCP error; re-election follows. |
| Version skew across npx caches | `fwd_hello` rejected with "update / clear npx cache" message. |
| Control port taken by a non-monkbrowse process | Bind fails AND the client handshake fails → clear error naming the port, `--control-port` escape hatch. |
| VM / port-forward setups | Forwarders only ever dial 127.0.0.1; a forwarded 9219 reaches the VM's owner — same as the extension path today. |

## Alternatives considered

- **Shared HTTP/streamable MCP server.** All sessions point at one URL. Solves
  sharing, but breaks the `npx monkbrowse` stdio UX, needs every client
  reconfigured, and leaves "who starts/stops it" unanswered.
- **Per-session port partitions.** Splitting 9222–9241 across sessions breaks
  the core model (port = profile identity) and extensions couldn't know which
  session to dial.
- **Installed system daemon (launchd/systemd).** Real install friction and a
  second lifecycle to manage; election gets the same result with none of it.

## Implementation order

1. `packages/protocol`: `fwd_hello` + `call_tool` schemas.
2. Owner side: control listener + `call_tool` dispatch into the existing
   `toolHandlers`.
3. Forwarder side: stdio MCP front, Peer client back.
4. `index.ts`: the bind race decides the role; promotion path.
5. Tests: spawn two real child processes on a scratch port range — tool call
   through a forwarder round-trips; kill the owner; assert promotion + a
   successful call on the new owner.

*(As built, steps 2–4 landed as one state machine in
`apps/server/src/control/role.ts` rather than separate owner/forwarder
files — promotion swaps runtimes inside one `Role`, which keeps the MCP
layer ignorant of the election.)*

Estimated diff: ~400 lines + tests. No extension changes required by this
protocol (the extension work that shipped alongside — status-reason plumbing,
Share All — is independent of the daemon).
