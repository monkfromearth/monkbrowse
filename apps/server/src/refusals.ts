/**
 * Remembers which Origins were turned away at the extension port.
 *
 * The origin gate is the single most common reason a correctly built extension
 * "just doesn't connect": an unpacked build has a path-derived id that is not
 * the Web Store id, so it is dropped before the handshake. The refusal is
 * silent to everyone except whoever is tailing stderr — which is nobody, since
 * the server's stderr is swallowed by the AI app that spawned it. Recording it
 * lets the doctor name the exact id and print the exact flag that admits it.
 */
import type { RefusedOrigin } from "@monkbrowse/protocol";

/** Distinct Origins retained. Small: a real setup has one or two. */
const MAX_ORIGINS = 8;

export class RefusalLog {
  // Keyed by origin ("" stands in for a missing header, which the wire
  // reports as null — a Map cannot key on undefined without ambiguity).
  private readonly byOrigin = new Map<string, RefusedOrigin>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  record(origin: string | undefined): void {
    const key = origin ?? "";
    const existing = this.byOrigin.get(key);
    if (existing) {
      existing.count += 1;
      existing.lastAt = this.now();
      return;
    }
    if (this.byOrigin.size >= MAX_ORIGINS) {
      // Evict the least recently refused; the newest arrival is the one the
      // user is most likely staring at right now.
      let oldestKey: string | null = null;
      let oldestAt = Infinity;
      for (const [k, v] of this.byOrigin) {
        if (v.lastAt < oldestAt) {
          oldestAt = v.lastAt;
          oldestKey = k;
        }
      }
      if (oldestKey !== null) this.byOrigin.delete(oldestKey);
    }
    this.byOrigin.set(key, {
      origin: origin ?? null,
      count: 1,
      lastAt: this.now(),
    });
  }

  /** Most recently refused first. */
  list(): RefusedOrigin[] {
    return [...this.byOrigin.values()].sort((a, b) => b.lastAt - a.lastAt);
  }

  get size(): number {
    return this.byOrigin.size;
  }
}

/** A Chrome extension id is 32 letters, a-p. */
const EXTENSION_ORIGIN = /^chrome-extension:\/\/([a-p]{32})$/;

/** The extension id inside a `chrome-extension://<id>` Origin, if it is one. */
export function extensionIdOf(origin: string | null): string | null {
  if (origin === null) return null;
  return EXTENSION_ORIGIN.exec(origin)?.[1] ?? null;
}

export interface RefusalAdvice {
  /** The command to add the flag to. */
  command: string;
  /**
   * Where that command lives. When the doctor holds the port it is telling the
   * user to re-run itself; when it is attached to someone else's server, the
   * flag has to go in the AI app's MCP config instead — fixing the doctor's own
   * invocation would change nothing.
   */
  target: "doctor" | "mcp-config";
}

/**
 * Turn refusals into advice. Returns the lines to print, or an empty array when
 * there is nothing to say.
 */
export function explainRefusals(
  refused: readonly RefusedOrigin[],
  advice: RefusalAdvice,
): string[] {
  if (refused.length === 0) return [];
  const ids = [
    ...new Set(
      refused
        .map((r) => extensionIdOf(r.origin))
        .filter((id): id is string => id !== null),
    ),
  ];
  const total = refused.reduce((n, r) => n + r.count, 0);

  const lines: string[] = [];
  lines.push("");
  lines.push(
    `  ✗ ${total} connection attempt${total === 1 ? "" : "s"} REFUSED — the extension is not on the allow-list:`,
  );
  for (const r of refused) {
    lines.push(`      ${r.origin ?? "(no Origin header)"}  ×${r.count}`);
  }
  if (ids.length === 0) {
    lines.push("");
    lines.push(
      "    No chrome-extension:// Origin was presented, so this was not the monkbrowse",
    );
    lines.push(
      "    extension — most likely a web page probing localhost. Safe to ignore.",
    );
    return lines;
  }

  const flag = `--allow-extension ${ids.join(" ")}`;
  lines.push("");
  lines.push("    THIS IS WHY NOTHING CONNECTS.");
  lines.push("");
  // A current build of this repo — store or unpacked — is allow-listed by
  // default, so reaching here means the extension came from somewhere else.
  lines.push(
    "    A monkbrowse build (Web Store or `bun run build` + Load unpacked) is trusted",
  );
  lines.push(
    "    automatically, so this one is from elsewhere: a build predating the pinned",
  );
  lines.push(
    "    manifest key, a fork, or a copy with its own key. Admit it explicitly.",
  );
  lines.push("");
  if (advice.target === "doctor") {
    lines.push("    Re-run the doctor with:");
    lines.push(`      ${advice.command} ${flag}`);
    lines.push("");
    lines.push(
      "    Then add the same flag to your AI app's MCP config, or the real server",
    );
    lines.push("    will keep refusing it once the doctor exits:");
    lines.push(`      "args": ["monkbrowse", "${flag.split(" ").join('", "')}"]`);
  } else {
    lines.push(
      "    The server doing the refusing is your AI app's, not the doctor's — adding",
    );
    lines.push(
      "    the flag here would change nothing. Put it in that app's MCP config:",
    );
    lines.push(`      "args": ["${advice.command}", "${flag.split(" ").join('", "')}"]`);
    lines.push("");
    lines.push("    Then restart the AI app so the server picks it up.");
  }
  return lines;
}
