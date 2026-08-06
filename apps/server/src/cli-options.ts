/**
 * Argument parsing shared by the MCP server and the `doctor` subcommand, so a
 * flag means exactly the same thing in both. Pure functions: they never print
 * or exit — the caller turns a failure into `program.error` (stderr + exit),
 * which keeps stdout clean for the MCP transport.
 */
import { appConfig } from "@monkbrowse/config/app.config";

/** A Chrome extension id is 32 letters, a-p. */
const EXTENSION_ID = /^[a-p]{32}$/;

/**
 * Parse a port-like option. Returns the number, or an error message naming the
 * flag and the offending value.
 */
export function parsePortOption(
  flag: string,
  raw: string,
): { port: number } | { error: string } {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      error: `Invalid ${flag} "${raw}": expected an integer from 1 to 65535.`,
    };
  }
  return { port };
}

/** Subcommands that a variadic `--allow-extension` would otherwise swallow. */
const SUBCOMMANDS = new Set(["doctor"]);

/** The first malformed extension id, as a ready-to-print message. */
export function validateExtensionIds(ids: readonly string[]): string | null {
  for (const id of ids) {
    if (EXTENSION_ID.test(id)) continue;
    // `--allow-extension <id...>` is variadic, so `monkbrowse --allow-extension
    // <id> doctor` reads "doctor" as a second id and the subcommand never runs.
    // Say so instead of only complaining about the shape.
    if (SUBCOMMANDS.has(id)) {
      return `"${id}" was read as an --allow-extension value, not a command, because --allow-extension takes a list. Put the command first: monkbrowse ${id} --allow-extension <id>`;
    }
    return `Invalid --allow-extension "${id}": a Chrome extension id is 32 letters a-p.`;
  }
  return null;
}

/**
 * The exact set of `chrome-extension://<id>` Origins admitted on the extension
 * port.
 *
 * Two ids are always allowed: the Web Store build, and the pinned id every
 * unpacked build of this repo gets (`appConfig.unpackedExtensionKey` fixes it,
 * so it is knowable ahead of time). `--allow-extension` remains for anything
 * else — a fork, a build with its own `key`, or a manifest edited by hand.
 *
 * What is deliberately NOT allowed is any non-extension Origin. A web page can
 * open a WebSocket to 127.0.0.1 and there is no CORS preflight to stop it, so
 * this check is the only thing standing between a page you visit and full
 * control of your logged-in browser.
 */
export function buildAllowedOrigins(
  extraIds: readonly string[],
): ReadonlySet<string> {
  return new Set(
    [
      appConfig.webStoreExtensionId,
      appConfig.unpackedExtensionId,
      ...extraIds,
    ].map((id) => `chrome-extension://${id}`),
  );
}
