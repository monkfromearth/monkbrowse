import { defineConfig } from "wxt";

import { appConfig } from "@monkbrowse/config/app.config";

/**
 * `manifest.key` pins the id Chrome assigns an unpacked build (without it the
 * id comes from the folder path, so every clone gets a different one and the
 * server's allow-list cannot know it in advance).
 *
 * It must NOT ship in the Web Store zip: that build's id comes from the store's
 * own signing key, and a conflicting `key` would be rejected on upload. The
 * `package` script sets MONKBROWSE_STORE_BUILD=1 to strip it.
 */
const storeBuild = process.env.MONKBROWSE_STORE_BUILD === "1";

// https://wxt.dev/api/config.html
export default defineConfig({
  // Build into dist/ (dist/chrome-mv3, dist/*.zip) to match the server's dist/.
  // The store build gets its own directory: `wxt zip` rebuilds before zipping,
  // so sharing one would leave the local unpacked dir stripped of its `key`
  // (and therefore off the allow-list) after every packaging run.
  outDir: storeBuild ? "dist-store" : "dist",
  // Vite emits `<link rel="modulepreload" crossorigin>` for shared chunks. On an
  // extension page Chrome treats that crossorigin request as a different world
  // than the module import, so the preload is discarded and logged as an error
  // ("cross-world extension resource mismatch") on every offscreen/popup load.
  // Everything is local and already bundled, so the preload buys nothing.
  vite: () => ({ build: { modulePreload: false } }),
  zip: {
    name: "monkbrowse",
  },
  manifest: {
    name: "Monkbrowse",
    description:
      "Automate your logged-in Chrome from any MCP client — every profile, many tabs, zero setup.",
    ...(storeBuild ? {} : { key: appConfig.unpackedExtensionKey }),
    permissions: [
      "tabs",
      "scripting",
      "storage",
      "offscreen",
      "alarms",
      "activeTab",
    ],
    // Profile auto-naming reads the signed-in account's email. OPTIONAL on
    // purpose: a new required permission disables existing installs on
    // auto-update until re-approved. The popup requests it on a Save with an
    // empty name; denied/absent just means the server assigns `chrome-N`.
    optional_permissions: ["identity", "identity.email"],
    host_permissions: ["<all_urls>"],
    action: {
      default_title: "Monkbrowse",
      default_icon: {
        16: "icon/16.png",
        32: "icon/32.png",
      },
    },
    // MV3 blocks ws:// by default — allow localhost WebSocket + HTTP to the server.
    content_security_policy: {
      extension_pages:
        "script-src 'self'; object-src 'self'; connect-src 'self' ws://127.0.0.1:* ws://localhost:* http://127.0.0.1:* http://localhost:*;",
    },
  },
});
