import { beforeEach, describe, expect, test } from "bun:test";

import {
  __resetCache,
  isShareAll,
  isShared,
  setShareAll,
  setShared,
  sharedSet,
  sharedSlots,
} from "../lib/shares";
import { installFakeChrome } from "./helpers/fake-chrome";

beforeEach(() => {
  installFakeChrome(async () => ({})); // fresh empty storage
  __resetCache();
});

describe("shares", () => {
  test("share / unshare tracks the set", async () => {
    expect(await isShared(101)).toBe(false);
    await setShared(101, true);
    expect(await isShared(101)).toBe(true);
    expect([...(await sharedSet())]).toEqual([101]);
    await setShared(101, false);
    expect(await isShared(101)).toBe(false);
  });

  test("assigns numbers to shared tabs, in order", async () => {
    await setShared(101, true);
    await setShared(102, true);
    const slots = await sharedSlots([101, 102]);
    expect(slots.get(101)).toBe(1);
    expect(slots.get(102)).toBe(2);
  });

  test("drops shares + numbers for closed tabs", async () => {
    await setShared(101, true);
    await setShared(102, true);
    await sharedSlots([101, 102]);
    const after = await sharedSlots([102]); // 101 closed
    expect(after.has(101)).toBe(false);
    expect(await isShared(101)).toBe(false);
    expect(after.get(102)).toBe(2); // keeps its number
  });

  test("new shares take the lowest free number", async () => {
    await setShared(101, true);
    await setShared(103, true);
    await sharedSlots([101, 103]); // 101->1, 103->2
    await setShared(101, false); // frees number 1
    await setShared(105, true);
    const slots = await sharedSlots([103, 105]);
    expect(slots.get(103)).toBe(2); // unchanged
    expect(slots.get(105)).toBe(1); // reused the freed number
  });

  test("persists to storage across a cache reset", async () => {
    await setShared(101, true);
    __resetCache(); // simulate service-worker restart (storage survives)
    expect(await isShared(101)).toBe(true);
  });
});

describe("Share All mode", () => {
  test("every open tab counts as shared, including ones opened later", async () => {
    await setShareAll(true);
    const first = await sharedSlots([101, 102]);
    expect(first.get(101)).toBe(1);
    expect(first.get(102)).toBe(2);
    // A new tab appears — no explicit setShared call, it's just open now.
    const later = await sharedSlots([101, 102, 103]);
    expect(later.get(103)).toBe(3);
    expect(await isShared(103)).toBe(true);
  });

  test("exiting the mode keeps the tabs shared (materialized)", async () => {
    await setShareAll(true);
    await sharedSlots([101, 102]); // folds both into the stored set
    await setShareAll(false);
    expect(await isShareAll()).toBe(false);
    expect(await isShared(101)).toBe(true);
    expect(await isShared(102)).toBe(true);
    // And new tabs are NOT auto-shared any more.
    const slots = await sharedSlots([101, 102, 103]);
    expect(slots.has(103)).toBe(false);
  });

  test("the flag survives a service-worker restart", async () => {
    await setShareAll(true);
    __resetCache();
    expect(await isShareAll()).toBe(true);
  });
});
