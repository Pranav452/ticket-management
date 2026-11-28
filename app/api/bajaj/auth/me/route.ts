import { NextResponse, after } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";

export async function GET() {
  try {
    // getClaims() verifies the session JWT locally (ES256 / cached JWKS) — no
    // Auth round trip, unlike getUser(). It still refreshes an expired session.
    // This route sits under the middleware's public auth prefix, so the
    // middleware's guard doesn't cover it: a malformed session cookie can make
    // getClaims() throw — answer 401 (signed out), not 500.
    const supabase = await createClient();
    let claimsData: Awaited<ReturnType<typeof supabase.auth.getClaims>>["data"] = null;
    let error: unknown = null;
    try {
      ({ data: claimsData, error } = await supabase.auth.getClaims());
    } catch (e) {
      error = e;
    }
    const claims = claimsData?.claims;
    const email = typeof claims?.email === "string" ? claims.email : "";
    const uid = typeof claims?.sub === "string" ? claims.sub : "";
    if (error || !claims || !email || !uid) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const sb = createAdminClient();
    const { data: bajajUser } = await sb
      .from("bajaj_users")
      .select("id, email, full_name, status, role, department, supabase_uid")
      .eq("email", email.trim().toLowerCase())
      .maybeSingle();

    if (!bajajUser) {
      // Auto-register as pending
      const meta = claims.user_metadata as { full_name?: unknown } | undefined;
      await sb.from("bajaj_users").insert({
        user_id:      uid,
        email,
        full_name:    typeof meta?.full_name === "string" ? meta.full_name : null,
        supabase_uid: uid,
        status:       "pending",
        role:         "viewer",
      });
      return NextResponse.json({ status: "pending" });
    }

    // Backfill supabase_uid / user_id if missing — not needed for this response,
    // so it runs after the response is sent.
    if (!bajajUser.supabase_uid) {
      after(async () => {
        const { error: backfillErr } = await sb.from("bajaj_users")
          .update({ supabase_uid: uid, user_id: uid })
          .eq("id", bajajUser.id);
        if (backfillErr) console.error("[GET /api/bajaj/auth/me] uid backfill", backfillErr.message);
      });
    }

    if (bajajUser.status === "pending")  return NextResponse.json({ status: "pending" });
    if (bajajUser.status === "rejected") return NextResponse.json({ error: "Access rejected." }, { status: 403 });

    return NextResponse.json({
      id:           bajajUser.id,
      supabase_uid: bajajUser.supabase_uid ?? uid,
      email:        bajajUser.email,
      full_name:    bajajUser.full_name ?? null,
      role:         bajajUser.role ?? "viewer",
      department:   bajajUser.department ?? null,
      status:       bajajUser.status,
    });
  } catch (err) {
    console.error("[GET /api/bajaj/auth/me]", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
