import { describe, expect, test } from "bun:test";

import { appConfig } from "../src/app.config";
import { mcpConfig } from "../src/mcp.config";

describe("config", () => {
  test("server name is monkbrowse", () => {
    expect(appConfig.name).toBe("monkbrowse");
  });

  test("the extension and control ports are distinct localhost ports", () => {
    expect(mcpConfig.extensionPort).toBe(9222);
    expect(mcpConfig.controlPort).toBe(9219);
    expect(mcpConfig.extensionPort).not.toBe(mcpConfig.controlPort);
    expect(mcpConfig.host).toBe("127.0.0.1");
  });

  test("the Web Store extension id matches the listing URL", () => {
    expect(appConfig.webStoreUrl).toContain(appConfig.webStoreExtensionId);
    expect(appConfig.webStoreExtensionId).toMatch(/^[a-p]{32}$/);
  });

  test("connection caps are sane", () => {
    expect(mcpConfig.maxProfiles).toBeGreaterThan(0);
    expect(mcpConfig.maxPendingSockets).toBeGreaterThan(0);
  });
});
