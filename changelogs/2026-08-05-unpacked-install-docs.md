# 2026-08-05 — unpacked extension + published server

Branch: `2026-08-05-unpacked-install-docs`. Ships the doctor in the published
binary, documents the unpacked-extension path, and kills a console error on
every extension page load.

## Added

- **`monkbrowse doctor` is part of the npm package.** It used to be a repo-only
  script (`bun run src/doctor.ts`), so the people most likely to need it — the
  ones who installed with `npx` and have no clone — could not run it. It is now
  a subcommand of the shipped bin:

  ```bash
  npx -y monkbrowse doctor [--probe] [--allow-extension <id>...] [--port <n>]
  ```

  `--probe` reads each newly connected profile's active shared tab once and
  prints its title, URL, and element count, which proves the whole chain
  (server → offscreen socket → service worker → content script → DOM) rather
  than just the handshake. Bundle grew ~3 KB.
- `apps/server/src/cli-options.ts` — port parsing, extension-id validation, and
  the allowed-Origin set, shared by the server and the doctor so a flag means
  the same thing in both. Previously inline in `index.ts` and duplicated by
  hand in `doctor.ts`.

## Changed

- **`src/doctor.ts` is now a module, not a script.** It exports
  `runDoctor(opts)` returning a `DoctorHandle` (`ok`, `stop()`), with the port,
  Origins, probe flag, poll interval, and output writer injected — no top-level
  side effects, so tests drive it directly. `bun run doctor` now goes through
  `src/index.ts doctor`, so the clone exercises the exact code path that ships.
- **The doctor refuses a held port instead of retrying forever.** It used to
  inherit the server's rebind loop and sit there printing "TAKEN … retrying
  every 5s", which reads as a hang. It now checks the port first and exits 1
  with a message naming the real cause (a monkbrowse server your AI app
  started) and the fix (quit that app).
- **The doctor reports on its first tick.** The change-detector started at `""`,
  which is exactly what an empty profile list serialises to, so the
  "waiting for a Chrome profile to connect…" line never printed and an idle
  doctor looked frozen.

## Fixed

- **No more `modulepreload` error on every extension page load.** Vite emitted
  `<link rel="modulepreload" crossorigin>` for shared chunks. Chrome treats that
  crossorigin request on an extension page as a different world than the module
  import, so it discarded the preload and logged *"A preload for … is found, but
  is not used because it is a cross-world extension resource mismatch"* against
  `offscreen.html`, followed by the "preloaded but not used within a few seconds"
  warning. Everything is local and already bundled, so the preload bought
  nothing: `wxt.config.ts` now sets `vite: () => ({ build: { modulePreload: false } })`.
  `offscreen.html` is back to a single module script.

## Docs

- **README: "Can't use the Web Store? Run the extension unpacked."** The
  published npm server pairs fine with a locally built extension — the missing
  piece was `--allow-extension`, which lived only in `docs/GETTING-STARTED.md`.
  New section under Install Step 2: clone → `bun run build` → Load unpacked →
  copy the id → point the client at `npx -y monkbrowse --allow-extension <id>`,
  with the `bunx`/`pnpm dlx` note, the per-profile-id warning (each unpacked
  load gets its own path-derived id), and the version-match caveat.
- **README Quickstart + `docs/GETTING-STARTED.md`:** the doctor step is now the
  npx form with sample output, says to close the AI app first, and explains what
  each outcome tells you (profile listed → the browser half is fine, so the bug
  is AI-side). New troubleshooting row for the held-port message.
- `ROADMAP.md`: the doctor line reflects that it ships in the bin.

## Tests

`apps/server/test/doctor.test.ts` — 12 new tests (73 total across 6 files, all
passing):

- `cli-options`: port bounds and non-numeric input, extension-id shape, and that
  the Web Store id is always in the allowed-Origin set.
- `runDoctor`: reports the bound port, then the waiting line; prints a
  connecting profile's label/slug/tab count (real WebSocket + `Peer` + hello);
  `--probe` reads the tab and counts elements; refuses a held port; `stop()` is
  idempotent and frees the port.
- CLI routing, via the real binary as a child process: **the no-subcommand MCP
  path writes nothing to stdout** (a stray line corrupts the transport),
  `doctor` writes its report to stdout, exits 1 on a held port, and rejects a
  malformed `--allow-extension` id on stderr with an empty stdout.

## Review

CodeRabbit (`coderabbit review --agent --base main`): 4 minor, no majors or
criticals. Three fixed:

- The doctor flattened every bind failure to "port in use". It now keeps the
  errno and only says that for `EADDRINUSE`; anything else (a permission or
  address problem) gets its own message.
- README claimed each Chrome profile's unpacked load gets its own id. Wrong —
  the id comes from the **folder path**, so the same `dist/chrome-mv3` in two
  profiles shares one id. Corrected.
- The stdout-cleanliness test now asserts the child was killed by the timer
  (`SIGKILL`) and had logged `[monkbrowse] ready`; a process that died on
  startup would otherwise pass with a trivially empty stdout.

Skipped: range-validating `pollIntervalMs`. It is an internal test seam, not a
user-facing flag, and no caller can reach it from the CLI.

A second review pass added three more:

- `program.parseAsync` replaces `program.parse`. Both actions are async, and
  `parse` drops a rejected action promise, so a server or doctor that failed to
  start would have exited 0.
- `monkbrowse --allow-extension <id> doctor` read `doctor` as a second id (the
  flag is variadic) and only complained about its shape. It now says the
  command was swallowed and shows the working order.
- The npm-facing `apps/server/README.md` gained the unpacked-build flag and a
  "Check the connection" section — it is what people see on npmjs.com, and it
  had neither.

## Release

- **`apps/server` → 0.3.1.** Required: npm latest is 0.3.0, which has no
  `doctor`, so the docs in this branch describe a command the published bin
  does not have.
- **`apps/extension` → 0.3.1.** The built output changed (`modulePreload`), so
  the version should not claim to be the 0.3.0 artifact. The Web Store upload
  is optional — the fix only removes a console error, and the halves do not
  need matching versions (the handshake compares `PROTOCOL_VERSION`, still 1).
- Publish with **`bun publish`** from `apps/server`, never `npm publish`: bun
  rewrites `"zod": "catalog:"` to `"^3.24.2"` in the packed manifest. Verified
  by unpacking the dry-run tarball — npm would have shipped the literal
  `catalog:` and broken every install.

## Verified

- `bun run typecheck` 7/7 · `bun run test` 73 pass, 0 fail · `bun run lint`
  clean (two pre-existing warnings, neither in touched files).
- `bun run build` then `node apps/server/dist/index.js doctor --port 21999` —
  the doctor runs from the tsup bundle, and `--help` lists the subcommand.
- Rebuilt the extension: `dist/chrome-mv3/offscreen.html` has no
  `<link rel="modulepreload">`, only the module script.
