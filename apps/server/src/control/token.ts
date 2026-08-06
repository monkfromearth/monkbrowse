/**
 * The control-port token: proof that a client is a same-user native process.
 *
 * Web pages can open WebSockets to 127.0.0.1 but cannot read files, so echoing
 * the contents of a 0600 file in the owner's home directory is what separates a
 * sibling monkbrowse process (a forwarder, or the doctor) from a hostile page.
 * Shared by the owner (which mints it) and every client that must present it.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export function defaultTokenPath(): string {
  return join(homedir(), ".monkbrowse", "control-token");
}

/** Mint a fresh token and persist it for clients to read. */
export function writeControlToken(path: string): string {
  const token = randomBytes(32).toString("hex");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, token, { mode: 0o600 });
  // The mode option only applies on create; re-tighten an existing file.
  try {
    chmodSync(path, 0o600);
  } catch {
    // best-effort (e.g. Windows)
  }
  return token;
}

export function readControlToken(path: string): string | null {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return null;
  }
}

/** Constant-time check (a cross-user prober must learn nothing from timing). */
export function tokenMatches(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
