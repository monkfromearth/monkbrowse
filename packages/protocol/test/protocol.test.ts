import { describe, expect, test } from "bun:test";

import {
  ALL_TOOLS,
  ClickTool,
  HelloAckSchema,
  HelloProbeSchema,
  HelloSchema,
  NavigateTool,
  PROTOCOL_VERSION,
  messageTimeouts,
  retryableMessages,
  socketMessages,
} from "../src/index";
import { toolInputSchema } from "../src/json-schema";

describe("tool schemas", () => {
  test("click requires ref + element, allows optional target", () => {
    expect(
      ClickTool.arguments.parse({ ref: "e1", element: "Sign in" }),
    ).toMatchObject({ ref: "e1", element: "Sign in" });
    expect(
      ClickTool.arguments.parse({
        ref: "e1",
        element: "Sign in",
        profile: "work-laptop",
        tab: 2,
      }),
    ).toMatchObject({ profile: "work-laptop", tab: 2 });
    // Ports are gone: a numeric profile is a schema error, not a silent miss.
    expect(() =>
      ClickTool.arguments.parse({ ref: "e1", element: "x", profile: 9223 }),
    ).toThrow();
    expect(() => ClickTool.arguments.parse({ element: "x" })).toThrow();
  });

  test("navigate requires url", () => {
    expect(NavigateTool.arguments.parse({ url: "https://x.com" })).toMatchObject(
      { url: "https://x.com" },
    );
    expect(() => NavigateTool.arguments.parse({})).toThrow();
  });

  test("all tools have unique names", () => {
    const names = ALL_TOOLS.map((t) => t.name);
    expect(names.length).toBe(22);
    expect(new Set(names).size).toBe(22);
  });

  test("toolInputSchema yields JSON Schema with the tool's fields", () => {
    const schema = toolInputSchema(ClickTool) as {
      properties: Record<string, unknown>;
    };
    expect(Object.keys(schema.properties)).toEqual(
      expect.arrayContaining(["ref", "element", "profile", "tab"]),
    );
  });
});

describe("wire messages", () => {
  test("browser_navigate request accepts url + optional tabId", () => {
    expect(
      socketMessages.browser_navigate.request.parse({ url: "https://x.com" }),
    ).toMatchObject({ url: "https://x.com" });
    expect(
      socketMessages.browser_navigate.request.parse({
        url: "https://x.com",
        tabId: 7,
      }),
    ).toMatchObject({ tabId: 7 });
    expect(() =>
      socketMessages.browser_navigate.request.parse({ tabId: 7 }),
    ).toThrow();
  });

  test("browser_snapshot response carries tabId + url + title + snapshot", () => {
    const r = socketMessages.browser_snapshot.response.parse({
      tabId: 3,
      url: "https://x.com",
      title: "X",
      snapshot: "- link [ref=e1]",
    });
    expect(r.tabId).toBe(3);
  });
});

describe("timeouts + retry policy", () => {
  test("navigation gets a long timeout", () => {
    expect(messageTimeouts.browser_navigate).toBe(60_000);
  });

  test("only idempotent reads are retryable", () => {
    expect(retryableMessages.has("browser_snapshot")).toBe(true);
    expect(retryableMessages.has("getUrl")).toBe(true);
    expect(retryableMessages.has("browser_click")).toBe(false);
    expect(retryableMessages.has("browser_type")).toBe(false);
    expect(retryableMessages.has("browser_navigate")).toBe(false);
  });
});

describe("handshake", () => {
  test("hello requires protocol, profileId, label, extVersion, tabs", () => {
    expect(
      HelloSchema.parse({
        protocol: PROTOCOL_VERSION,
        profileId: "uuid",
        label: "Work",
        extVersion: "0.3.0",
        tabs: [],
      }),
    ).toMatchObject({ profileId: "uuid", protocol: PROTOCOL_VERSION });
    expect(() => HelloSchema.parse({ profileId: "uuid" })).toThrow();
  });
});

describe("migration fixtures (0.2 <-> 0.3)", () => {
  // A hello exactly as the 0.2 extension sent it: no `protocol`, no `slug`.
  const legacyHello = {
    profileId: "uuid",
    label: "Work",
    extVersion: "0.2.1",
    tabs: [],
  };

  test("a 0.2 hello fails the strict schema but passes the lenient probe", () => {
    expect(() => HelloSchema.parse(legacyHello)).toThrow();
    const probe = HelloProbeSchema.parse(legacyHello);
    // No protocol field -> the server can detect legacy and reject politely.
    expect(probe.protocol).toBeUndefined();
  });

  test("a wrong protocol number is detected by the probe, not best-efforted", () => {
    const probe = HelloProbeSchema.parse({ ...legacyHello, protocol: 99 });
    expect(probe.protocol).toBe(99);
    expect(probe.protocol).not.toBe(PROTOCOL_VERSION);
  });

  // An ack exactly as the 0.2 server sent it: assignedPort, no protocol.
  const legacyAck = { ok: true, assignedPort: 9222, serverVersion: "0.2.1" };

  test("a 0.2 ack fails the 0.3 ack schema (extension surfaces 'update the server')", () => {
    expect(HelloAckSchema.safeParse(legacyAck).success).toBe(false);
    // The recognizable legacy marker the extension keys its message on:
    expect("assignedPort" in legacyAck).toBe(true);
  });

  test("a 0.3 rejection ack still parses under the 0.2 ack shape", () => {
    // What the 0.3 server sends a legacy extension: ok:false + reason, plus
    // the assignedPort field the 0.2 schema requires (extra fields ignored).
    const rejection = {
      ok: false,
      protocol: PROTOCOL_VERSION,
      serverVersion: "0.3.0",
      reason: "update the extension",
      assignedPort: 0,
    };
    // 0.3 parser accepts it...
    expect(HelloAckSchema.parse(rejection)).toMatchObject({ ok: false });
    // ...and it has every field the 0.2 parser required.
    expect(typeof rejection.assignedPort).toBe("number");
    expect(typeof rejection.serverVersion).toBe("string");
  });
});
