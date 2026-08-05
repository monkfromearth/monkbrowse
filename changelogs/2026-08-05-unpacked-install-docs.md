# 2026-08-05 — unpacked extension + published server

Branch: `2026-08-05-unpacked-install-docs`. Docs + one build-config fix, no runtime code touched.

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
- **README Quickstart:** the doctor step now says it is repo-only (it is not in
  the npm package — tsup ships `src/index.ts` alone) and shows the
  `--allow-extension` form. npx-only users are pointed at the popup's green
  **Connected** dot instead.

## Verified

- `bun run typecheck` — 7/7 tasks pass.
- Rebuilt the extension: `dist/chrome-mv3/offscreen.html` has no
  `<link rel="modulepreload">`, only the module script.
- `bun run doctor --probe --allow-extension <id>` — confirmed the root script
  forwards flags through the nested `bun run --cwd`.
