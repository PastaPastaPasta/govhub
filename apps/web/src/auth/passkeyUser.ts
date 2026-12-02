// Passkey account labels: prefer the identity's DPNS username and DashPay/forum profile display name over the raw identity id.
import { cleanName, type Profile } from '@govhub/forum';

export interface PasskeyUser {
  /** Primary passkey account name shown in passkey managers (DPNS username, else profile display name). */
  name: string;
  /** Human-friendly display name (profile display name, else DPNS username). */
  displayName: string;
}

/**
 * Resolves the passkey user name and displayName from a user's DPNS username and profile.
 * Returns null when neither is set so existing passkeys are never overwritten with an identity id.
 */
export function resolvePasskeyUser(dpns?: string | null, profile?: Pick<Profile, 'displayName'> | null): PasskeyUser | null {
  const username = dpns?.trim() || null;
  const profileName = profile?.displayName ? cleanName(profile.displayName) || null : null;
  if (!username && !profileName) return null;
  return {
    name: username ?? profileName!,
    displayName: profileName ?? username!,
  };
}

/**
 * Passkey user details for `navigator.credentials.create`, which requires non-empty `name` and `displayName`.
 * Uses the resolved username / profile name when known, falling back to a short govhub label only if neither exists yet.
 */
export function passkeyUserForCreate(identityId: string, dpns?: string | null, profile?: Pick<Profile, 'displayName'> | null): PasskeyUser {
  const resolved = resolvePasskeyUser(dpns, profile);
  if (resolved) return resolved;
  const fallback = `govhub ${identityId.slice(0, 10)}…`;
  return { name: fallback, displayName: fallback };
}
