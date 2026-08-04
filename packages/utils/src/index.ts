/** Resolve after `ms` milliseconds. */
export function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Exponential backoff with full jitter, clamped to `maxMs`.
 * attempt 0 -> ~baseMs, attempt 1 -> ~2*baseMs, ... capped at maxMs.
 */
export function backoffDelay(
  attempt: number,
  baseMs = 1_000,
  maxMs = 30_000,
  rng: () => number = Math.random,
): number {
  const exp = Math.min(baseMs * 2 ** attempt, maxMs);
  return Math.floor(rng() * exp);
}

/**
 * Format a profile+tab pair into a stable composite id string
 * ("3f2a…-uuid:5417"). profileIds are uuids and contain no ":", so the last
 * colon always separates the tab id.
 */
export function compositeTabId(profileId: string, tabId: number): string {
  return `${profileId}:${tabId}`;
}

/** Parse a composite id back into its parts, or null if malformed. */
export function parseCompositeTabId(
  value: string,
): { profileId: string; tabId: number } | null {
  const match = /^(.+):(\d+)$/.exec(value);
  if (!match) {
    return null;
  }
  return { profileId: match[1]!, tabId: Number(match[2]) };
}

/**
 * Normalize a display label to an addressable slug: lowercase, alphanumerics
 * kept, everything else collapsed to single dashes, trimmed.
 * "Work Laptop 💻" -> "work-laptop". Symbols-only input yields "".
 */
export function slugify(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
