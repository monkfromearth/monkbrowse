import { STORAGE } from "./constants";

export interface Identity {
  profileId: string;
  /** Display label: user-chosen, auto-derived, or "" (server assigns one). */
  label: string;
  /** Addressable slug assigned by the server; "" until the first ack. */
  slug: string;
}

/**
 * Best-effort auto-label from the Chrome profile itself, so profiles get a
 * meaningful unique name without the user typing one. Chrome only exposes the
 * signed-in account (not the local profile name), so this is the email's
 * local part ("sameer.khan@gmail.com" -> "sameer.khan"). The identity
 * permission is OPTIONAL (the popup requests it on a user gesture); without
 * the grant, or signed out, this is "" and the server assigns `chrome-N`.
 */
async function autoLabel(): Promise<string> {
  try {
    const granted = await chrome.permissions.contains({
      permissions: ["identity"],
    });
    if (!granted) return "";
    const info = await chrome.identity.getProfileUserInfo({
      accountStatus: "ANY" as chrome.identity.AccountStatus,
    });
    return (info.email.split("@")[0] ?? "").trim();
  } catch {
    return "";
  }
}

/** Read this profile's identity, generating a stable profileId on first run. */
export async function getIdentity(): Promise<Identity> {
  const s = await chrome.storage.local.get([
    STORAGE.profileId,
    STORAGE.label,
    STORAGE.slug,
  ]);

  let profileId = s[STORAGE.profileId] as string | undefined;
  if (!profileId) {
    profileId = crypto.randomUUID();
    await chrome.storage.local.set({ [STORAGE.profileId]: profileId });
  }

  let label = (s[STORAGE.label] as string | undefined) ?? "";
  // Migrate the old dev-y default so it doesn't linger in existing installs.
  if (/^Profile @\d+$/.test(label)) label = "";
  if (!label) {
    label = await autoLabel();
    // Persist so the name is stable (and editable) rather than re-derived.
    if (label) await chrome.storage.local.set({ [STORAGE.label]: label });
  }

  const slug = (s[STORAGE.slug] as string | undefined) ?? "";
  return { profileId, label, slug };
}

/** Persist the user's chosen label from the options UI. */
export async function saveSettings(label: string): Promise<void> {
  const trimmed = label.trim();
  const s = await chrome.storage.local.get([STORAGE.label]);
  const patch: Record<string, unknown> = { [STORAGE.label]: trimmed };
  // A label edit re-slugs on the next reconnect: drop the pinned slug so the
  // server derives a fresh name instead of keeping the stale one.
  if (trimmed !== ((s[STORAGE.label] as string | undefined) ?? "")) {
    patch[STORAGE.slug] = "";
  }
  await chrome.storage.local.set(patch);
}

/** Persist the label + slug the server assigned in its hello ack. */
export async function saveAssigned(label: string, slug: string): Promise<void> {
  const s = await chrome.storage.local.get([STORAGE.label]);
  const existing = ((s[STORAGE.label] as string | undefined) ?? "").trim();
  // The slug always sticks; the label only fills a gap. A user-chosen label
  // must never be clobbered by an ack from an in-flight (pre-edit) hello.
  await chrome.storage.local.set({
    ...(existing ? {} : { [STORAGE.label]: label }),
    [STORAGE.slug]: slug,
  });
}
