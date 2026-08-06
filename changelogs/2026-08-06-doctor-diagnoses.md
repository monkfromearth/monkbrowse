# The doctor actually diagnoses now

Branch: `2026-08-06-doctor-diagnoses`.

> ## ⚠️ TO PUBLISH: npm only, at `0.4.0`. The Web Store does NOT need a release.
>
> Both halves are bumped `0.3.1` → **`0.4.0`** and the tree is publish-ready.
>
> ```bash
> bun run build                       # dist/index.js, ready to ship
> cd apps/server && npm publish       # prepublishOnly re-runs tsup
> ```
>
> **npm (`monkbrowse`) — REQUIRED.** Only this build allow-lists the pinned
> unpacked id and answers the doctor's `status` request. Minor, not patch: new
> capability (`FWD.status`, the attach mode) plus a change to the unpacked
> extension's identity.
>
> **Chrome Web Store — NOT required.** No extension *source* changed here. The
> only edits are build config (`wxt.config.ts`, `package.json`), and `key` is
> stripped from the store zip — verified: the store manifest is byte-identical to
> the previous build apart from the version field. The published extension's id is
> unchanged, so store users are unaffected either way.
>
> Compatibility, since `PROTOCOL_VERSION` is **unchanged** (still `1`) and the
> handshake's "update the extension / update the server" rejection therefore will
> NOT fire:
>
> | Extension | Old server | New server |
> |---|---|---|
> | Web Store build | connects | connects |
> | unpacked, built from this branch | **refused** (silently) | connects |
> | unpacked, older build | refused without `--allow-extension` | refused without `--allow-extension` |
>
> So the only breaking combination is a **new unpacked extension against an old
> server** — which is silent refusal, exactly the failure this branch exists to
> explain. Only the new server can print that explanation, which is why the npm
> publish is what matters.
>
> Until it lands, `bunx monkbrowse` fetches the **old** server and a locally built
> extension will be refused no matter how often it is reloaded. Point the MCP
> client at the local build to test:
>
> ```bash
> claude mcp add monkbrowse -- node /ABSOLUTE/PATH/TO/monkbrowse/apps/server/dist/index.js
> ```
>
> If a store zip is ever needed, it now lands in `dist-store/`:
> `bun run package:extension`.

Two things made `monkbrowse doctor` useless in the exact situation it exists for.

## 1. It hid the only fact that mattered

The extension-port origin gate drops any socket whose `Origin` is not an
allow-listed `chrome-extension://<id>`. An unpacked build's id is derived from
the folder path, so it is never the Web Store id — every connection was dropped
before the handshake, and the only trace was a `debugLog` line on stderr:

```
[ws] refused connection with origin chrome-extension://lkpfoc…
```

Meanwhile the doctor's own report, one line above, said
`waiting for a Chrome profile to connect…`. It had the refused id in hand and
reported nothing. In the real server that line is worse than useless: stderr
belongs to the AI app that spawned the server, so nobody ever reads it.

Now refusals are recorded (`apps/server/src/refusals.ts`, a bounded per-origin
tally) and reported as the headline:

```
  ✗ 4 connection attempts REFUSED — the extension is not on the allow-list:
      chrome-extension://lkpfocmepjhemnadbjedplnemafeabif  ×4

    THIS IS WHY NOTHING CONNECTS. That is an unpacked/dev build: its id is
    derived from the folder path, so it is not the Chrome Web Store id that is
    trusted by default. Admit it explicitly.

    Re-run the doctor with:
      monkbrowse doctor --allow-extension lkpfocmepjhemnadbjedplnemafeabif

    Then add the same flag to your AI app's MCP config, or the real server
    will keep refusing it once the doctor exits:
      "args": ["monkbrowse", "--allow-extension", "lkpfocmepjhemnadbjedplnemafeabif"]
```

A refusal with no `chrome-extension://` Origin is reported as a web page probing
localhost — noted, and explicitly marked safe to ignore, so it is not mistaken
for the bug.

## 2. It demanded you quit the app whose state you wanted to inspect

The doctor bound `:9222` itself, so with an AI session open it printed
"Quit that app and run the doctor again" and exited 1. That destroys the state
worth inspecting: the refusals happened inside *that* server's process.

The pieces to do better already existed — the owner-election control port
(`:9219`) and its 0600 token. The doctor now uses them. On `EADDRINUSE` it
connects to the owner, authenticates, and asks:

```
  Attached to the running monkbrowse server (pid 10209, v0.3.1).
  It owns the extension port 127.0.0.1:9222 — no need to quit your AI app.
```

and then polls it live, reporting the owner's profiles *and its refusals*. The
advice adapts: attached, adding `--allow-extension` to the doctor's own
invocation would change nothing, so it points at the AI app's MCP config
instead.

If the port is held by something that is *not* a monkbrowse server, that is now
its own diagnosis rather than a wrong guess about your AI app:

```
  Nothing answered the control port 127.0.0.1:9219, so the process holding the
  extension port is not a monkbrowse server. Find out what it is with:
  lsof -nP -iTCP:9222 -sTCP:LISTEN
```

## Changes

- `packages/protocol/src/control.ts` — `FWD.status`, `StatusReportSchema`,
  `RefusedOriginSchema`. The owner reports version, pid, port-bound state,
  allow-list, connected profiles, and refused origins. Gated behind
  `fwd_hello` like `call_tool`: it names the user's profiles.
- `apps/server/src/refusals.ts` — new. `RefusalLog` (bounded, 8 distinct
  origins, LRU-evicted) and `explainRefusals`, which owns the advice text for
  both the doctor-holds-the-port and attached-to-a-server cases.
- `apps/server/src/ws-server.ts` — `startListeners` takes an `onRefusedOrigin`
  callback; the stderr line now says what to do about it.
- `apps/server/src/control/token.ts` — new; the token helpers extracted out of
  `role.ts` so the doctor can present the token without importing the whole
  election machinery.
- `apps/server/src/control/status-client.ts` — new. `openOwnerSession` returns a
  live, re-pollable read-only session. Never throws: every failure is itself a
  diagnosis, returned as a `reason` printed verbatim.
- `apps/server/src/doctor.ts` — two modes, chosen automatically
  (`DoctorHandle.mode` is `"listening" | "attached" | "failed"`). Both print the
  allow-list up front, so a wrong id is visible before anything connects. A lost
  bind race now retries as an attach instead of failing.
- `apps/server/src/registry.ts` — `isExtensionPortBound()`, so a status report
  can admit the owner lost the port too.
- `apps/server/src/index.ts` — `doctor` accepts `--control-port` and passes the
  package version (the owner rejects a version mismatch at hello, which is a
  useful diagnosis in its own right).

## Tests

`apps/server/test/doctor.test.ts` — 81 pass, 0 fail across 6 files. New coverage:
the refused-id report and its exact flag; a web-page probe reported as harmless;
attaching to a live owner (`createRole`) and reading its profiles; a refusal that
happened *inside* the running server surfacing through the doctor; version
mismatch and wrong-token paths; and a non-monkbrowse holder of the port.

Three tests asserted the removed behavior (`"waiting for a Chrome profile"`,
`"already in use"` / `"Quit that app"`, and the CLI exit path) and were rewritten
against the new output.

---

# Part 2: `--allow-extension` is no longer routine

Fixing the diagnosis left the underlying friction: a fresh clone still produced
an extension the server refused, and every contributor had to discover an id and
thread it into their MCP config.

## Why the gate exists at all (and what it actually needs to do)

Worth writing down, because "just allow anything" is the obvious next thought.

A WebSocket handshake has **no CORS preflight**. Any page you visit can open
`ws://127.0.0.1:9222`, and the server is the only thing that can refuse it. The
protocol is public, so without an Origin check a drive-by site completes a hello
and drives your logged-in Chrome — reads the Gmail tab, screenshots, navigates.
Monkbrowse's whole value (it reuses your real sessions) is what makes that
maximally bad. **Rejecting non-extension Origins is load-bearing and stays.**

Matching *exact ids* on top of that is the weaker half: it only limits
escalation by another extension you already installed. That half was causing all
the pain, so it is the half that got fixed — by making the dev id knowable rather
than by dropping the check.

## The pinned key

`manifest.key` fixes the id Chrome assigns an unpacked build (without it the id
comes from the folder path). `appConfig.unpackedExtensionKey` now pins one, so
every unpacked build of this repo is `ihmmmpgoddmkefjpenoiilcfgipnmggp`, and
that id ships in the default allow-list next to the Web Store id.

`bun run build` → Load unpacked → **it connects. No flags, no config.**

- **Only the public half is committed.** Chrome needs nothing else to fix an
  unpacked id, so there is no private key in this repo to leak.
- **It is deliberately not the Web Store id**, so a dev build and the published
  extension coexist in one Chrome profile.
- **Accepted trade:** the key is public, so another unpacked extension could
  copy it and claim the id. That costs an attacker an extension you installed
  yourself — the same class of exposure as "allow any extension", narrowed to
  one known id, in exchange for every contributor getting a build that works.
- `--allow-extension` still exists, now as the exception: a fork with its own
  `key`, or a build predating this change.

## Changes

- `packages/config/src/app.config.ts` — `unpackedExtensionId` +
  `unpackedExtensionKey`.
- `apps/server/src/cli-options.ts` — `buildAllowedOrigins` seeds both default
  ids, and documents why non-extension Origins are never admitted.
- `apps/extension/wxt.config.ts` — pins `key`; `MONKBROWSE_STORE_BUILD=1`
  strips it for the store zip (the CWS build must carry the store's signing
  identity). Store builds also go to `dist-store/`: `wxt zip` rebuilds before
  zipping, so a shared directory would leave the local unpacked build unkeyed —
  and therefore refused — after every packaging run.
- `turbo.json` — `MONKBROWSE_STORE_BUILD` declared on `build`/`package` so the
  cache cannot serve a keyed bundle for a store build; `package` outputs moved
  to `dist-store/*.zip`.
- `apps/server/src/refusals.ts` — the advice no longer claims unpacked ids are
  path-derived. A refusal now means a fork, or a build older than the pinned key.

## Tests

82 pass, 0 fail. New: `buildAllowedOrigins` carries both default ids, and a
drift guard that recomputes the extension id from `unpackedExtensionKey` the way
Chrome does (first 16 bytes of SHA-256 over the DER SubjectPublicKeyInfo, hex,
`0-9a-f` → `a-p`) and asserts it equals `unpackedExtensionId`. Nothing at build
time couples the manifest key to the server's allow-list, so without that test
they could drift apart silently — reproducing the exact bug this removes.

`scripts/e2e-chrome.mjs` now starts both servers with **no `--allow-extension`**
and asserts Chrome's assigned id matches `appConfig.unpackedExtensionId`. It
previously discovered the id and passed the flag, which would have hidden a
regression in precisely this promise.

## Verified

- Real Chrome (Chrome for Testing 151, headless) loads `dist/chrome-mv3` and
  assigns `ihmmmpgoddmkefjpenoiilcfgipnmggp` — the pinned id.
- Full e2e green with no allow-list flags: election, popup Save & reconnect,
  hello accepted, tool calls from both sessions, owner SIGKILL → forwarder
  promotion → extension reconnect.
- Store zip has no `key`; `dist/chrome-mv3` still does after packaging.

## Observed, not fixed

One e2e run left a promoted-forwarder `node` process holding :9222/:9219 after
printing ALL PASSED; the next run then failed confusingly at "server A = OWNER"
(it came up as a forwarder instead). Not reproducible on re-run and unrelated to
these changes, but `cleanup()` appears to be able to miss the promoted process.
