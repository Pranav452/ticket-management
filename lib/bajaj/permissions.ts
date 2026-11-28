/**
 * Role-based permission helpers for Bajaj API routes.
 * Called from server-side API routes only.
 *
 * Model (simple roles — the Google Sheet is the source of truth for data):
 *   - role = 'admin' or 'superadmin' (approved) → full edit/move/delete
 *   - every other approved user → read-only
 *   - Unapproved / unauthenticated → denied
 *
 * NOTE: The old ADMIN_EMAIL hardcode is kept as a fallback only so the original
 * owner never gets locked out if their bajaj_users row is missing.
 */

import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { createAdminClient } from "@/lib/supabase/admin";

export const FALLBACK_ADMIN_EMAIL = "pranavnairop090@gmail.com";
const ADMIN_ROLES = ["admin", "superadmin"] as const;

export function isAdminRole(role: string | null | undefined): boolean {
  return ADMIN_ROLES.includes(String(role) as typeof ADMIN_ROLES[number]);
}

/** Case/whitespace-insensitive match against the hardcoded fallback owner. */
export function isFallbackAdminEmail(email: string | null | undefined): boolean {
  return !!email && email.trim().toLowerCase() === FALLBACK_ADMIN_EMAIL;
}

/* ── bajaj_users lookup cache ──────────────────────────────────────────────
 * Every API call checks the caller's approval + role. The email comes from a
 * locally verified JWT (getCurrentUserEmail), so caching the row per email for
 * a short TTL is safe and removes a DB round trip from nearly every request.
 * Only APPROVED rows are cached, so a newly approved user is let in at once;
 * a revoked/downgraded user keeps access for at most TTL. Per instance, bounded.
 *
 * Concurrency:
 *  - Concurrent cold lookups for one email share a single in-flight query.
 *  - clearBajajUserCache() bumps a generation counter and drops in-flight
 *    entries, so a lookup that STARTED before the clear (and may have read the
 *    pre-revoke row) never writes that stale row back into the cache. */
const USER_TTL_MS = 30_000;
const USER_CACHE_MAX = 1000;

export interface BajajUserRow { status: string | null; role: string | null }
type UserCacheEntry = { row: BajajUserRow; staleAt: number };
interface UserCacheState {
  rows: Map<string, UserCacheEntry>;
  inflight: Map<string, Promise<BajajUserRow | null>>;
  gen: number;
}
const ug = globalThis as typeof globalThis & { __bajajUserCache?: UserCacheState };
const userState = (ug.__bajajUserCache ??= { rows: new Map(), inflight: new Map(), gen: 0 });

async function fetchBajajUserRow(email: string, key: string, gen: number): Promise<BajajUserRow | null> {
  const { data } = await createAdminClient()
    .from("bajaj_users")
    .select("status, role")
    .eq("email", email)
    .maybeSingle();

  const row: BajajUserRow | null = data
    ? { status: data.status ?? null, role: data.role ?? null }
    : null;

  // A clear happened while this query was in flight — the row may predate it.
  // Return it to the callers that were already waiting, but never cache it.
  if (gen !== userState.gen) return row;

  const { rows } = userState;
  if (row && row.status === "approved") {
    if (rows.size >= USER_CACHE_MAX && !rows.has(key)) rows.delete(rows.keys().next().value!);
    rows.set(key, { row, staleAt: Date.now() + USER_TTL_MS });
  } else {
    rows.delete(key);
  }
  return row;
}

/** The caller's bajaj_users row (status, role), or null when absent. */
export async function getBajajUserRow(email: string): Promise<BajajUserRow | null> {
  const key = email.trim().toLowerCase();
  const hit = userState.rows.get(key);
  if (hit && hit.staleAt > Date.now()) return hit.row;

  const pending = userState.inflight.get(key);
  if (pending) return pending;

  const p = fetchBajajUserRow(email, key, userState.gen).finally(() => {
    // Only remove our own entry — a clear may have replaced it with a newer lookup.
    if (userState.inflight.get(key) === p) userState.inflight.delete(key);
  });
  userState.inflight.set(key, p);
  return p;
}

/** Drop a cached row (call after approving / rejecting / changing a role). */
export function clearBajajUserCache(email?: string): void {
  userState.gen++; // invalidates every lookup currently in flight
  if (email) {
    const key = email.trim().toLowerCase();
    userState.rows.delete(key);
    userState.inflight.delete(key);
  } else {
    userState.rows.clear();
    userState.inflight.clear();
  }
}

/**
 * Checks if the given email belongs to an admin/superadmin in bajaj_users.
 * Also returns true for the fallback hardcoded owner email.
 * Async — reads the (cached) bajaj_users row. Use this for API route guards.
 */
export async function isAdminEmail(email: string | null): Promise<boolean> {
  if (!email) return false;
  if (isFallbackAdminEmail(email)) return true;
  const row = await getBajajUserRow(email);
  return !!row && row.status === "approved" && isAdminRole(row.role);
}

/**
 * Email of the currently authenticated user (null if not authed).
 * getClaims() verifies the session JWT LOCALLY against the project's cached
 * ES256 public keys (JWKS) — no network round trip to Supabase Auth per request,
 * unlike getUser(). It still refreshes an expired session first.
 */
export async function getCurrentUserEmail(): Promise<string | null> {
  try {
    const cookieStore = await cookies();
    const supabase = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      { cookies: { getAll: () => cookieStore.getAll(), setAll: () => {} } }
    );
    const { data, error } = await supabase.auth.getClaims();
    if (error || !data?.claims) return null;
    const email = data.claims.email;
    return typeof email === "string" && email ? email : null;
  } catch { return null; }
}

/**
 * Network check (Supabase Auth getUser) that the caller's session has not been
 * revoked — signed out elsewhere, user deleted/banned. A locally verified JWT
 * stays valid until it expires, so admin MUTATIONS pay this one round trip;
 * reads keep the zero-network getCurrentUserEmail() path. Fails closed.
 */
export async function verifySessionLive(): Promise<boolean> {
  try {
    const cookieStore = await cookies();
    const supabase = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      { cookies: { getAll: () => cookieStore.getAll(), setAll: () => {} } }
    );
    const { data: { user }, error } = await supabase.auth.getUser();
    return !error && !!user;
  } catch { return false; }
}
