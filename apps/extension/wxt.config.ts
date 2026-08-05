import { defineConfig } from "wxt";

// https://wxt.dev/api/config.html
export default defineConfig({
  // Build into dist/ (dist/chrome-mv3, dist/*.zip) to match the server's dist/.
  outDir: "dist",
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
