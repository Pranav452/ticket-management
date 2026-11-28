/**
 * Authorization guards for Bajaj API routes.
 *
 * Most /api/bajaj/* routes use the service-role client (createAdminClient),
 * which BYPASSES Postgres RLS. That makes a server-side authorization check
 * mandatory: without one, any authenticated (even un-approved) user — or any
 * caller that reaches the route — can read/modify all data.
 *
 * Identity ALWAYS comes from the session cookie (getCurrentUserEmail), never
 * from the request body. Use these at the top of every route that mutates or
 * reads sensitive Bajaj data:
 *
 *   const auth = await requireApprovedUser();
 *   if (auth instanceof NextResponse) return auth;   // 401 / 403 already built
 *   // ...auth.email / auth.isAdmin are now trustworthy
 */

import { NextResponse } from "next/server";
import {
  getCurrentUserEmail, getBajajUserRow, isAdminRole, isFallbackAdminEmail, verifySessionLive,
} from "@/lib/bajaj/permissions";

export interface AuthContext {
  email: string;
  role: string | null;
  isAdmin: boolean;
}

/**
 * Require an authenticated, APPROVED bajaj user.
 * Returns the auth context, or a ready-to-return NextResponse (401/403).
 *
 * Hot path for nearly every API call: the JWT is verified locally (no Auth
 * round trip) and the bajaj_users row comes from a short per-email cache, so
 * this is usually zero network calls (was: Auth getUser + up to 2 DB reads).
 */
export async function requireApprovedUser(): Promise<AuthContext | NextResponse> {
  const email = await getCurrentUserEmail();
  if (!email) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  // Hardcoded fallback owner is always treated as approved superadmin.
  if (isFallbackAdminEmail(email)) {
    return { email, role: "superadmin", isAdmin: true };
  }

  const row = await getBajajUserRow(email);
  if (!row || row.status !== "approved") {
    return NextResponse.json({ error: "Bajaj access not approved" }, { status: 403 });
  }

  return { email, role: row.role ?? null, isAdmin: isAdminRole(row.role) };
}

/**
 * Require an authenticated approved user with admin/superadmin role.
 *
 * `verifySession: true` additionally confirms with Supabase Auth that the
 * session has not been revoked (one network call, run in parallel with the
 * local checks). Use it on admin MUTATIONS; reads stay network-free.
 */
export async function requireAdmin(
  opts: { verifySession?: boolean } = {},
): Promise<AuthContext | NextResponse> {
  const [auth, live] = await Promise.all([
    requireApprovedUser(),
    opts.verifySession ? verifySessionLive() : Promise.resolve(true),
  ]);
  if (auth instanceof NextResponse) return auth;
  if (!live) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!auth.isAdmin) {
    return NextResponse.json({ error: "Admin access required" }, { status: 403 });
  }
  return auth;
}
