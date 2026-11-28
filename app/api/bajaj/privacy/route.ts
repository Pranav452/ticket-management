/**
 * GET /api/bajaj/privacy — current privacy-mode flag. Any approved user (every
 *     client needs the flag to keep inline edits locked). Non-admins get ONLY
 *     { enabled } — updated_by would leak the admin's email; admins get the
 *     full { enabled, updated_at, updated_by } for Settings → Security.
 * PUT /api/bajaj/privacy — body { enabled: boolean }. Admin only (live session
 *     check); audit-logged after the response is sent.
 */

import { NextRequest, NextResponse, after } from "next/server";
import { requireAdmin, requireApprovedUser } from "@/lib/bajaj/guards";
import { createAdminClient } from "@/lib/supabase/admin";
import { getPrivacyConfig, savePrivacyMode, PRIVACY_KEY } from "@/lib/bajaj/privacy";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const auth = await requireApprovedUser();
    if (auth instanceof NextResponse) return auth;

    const cfg = await getPrivacyConfig(createAdminClient(), { fresh: true });
    return NextResponse.json(auth.isAdmin ? cfg : { enabled: cfg.enabled });
  } catch (err) {
    console.error("[GET /api/bajaj/privacy]", err);
    return NextResponse.json({ error: "Failed to load privacy mode" }, { status: 500 });
  }
}

export async function PUT(req: NextRequest) {
  try {
    const auth = await requireAdmin({ verifySession: true });
    if (auth instanceof NextResponse) return auth;

    const body = (await req.json().catch(() => null)) as { enabled?: unknown } | null;
    if (!body || typeof body.enabled !== "boolean") {
      return NextResponse.json({ error: "Body must be { enabled: boolean }" }, { status: 400 });
    }
    const enabled = body.enabled;

    const sb = createAdminClient();
    const saved = await savePrivacyMode(sb, enabled, auth.email);

    // Off the response path: the toggle answers as soon as the flag is saved.
    after(async () => {
      const { error } = await sb.from("bajaj_audit_logs").insert({
        actor_email: auth.email,
        action:      "updated_privacy_mode",
        target_type: "app_config",
        target_id:   PRIVACY_KEY,
        new_value:   { enabled },
      });
      if (error) console.error("[PUT /api/bajaj/privacy] audit log", error.message);
    });

    return NextResponse.json(saved);
  } catch (err) {
    console.error("[PUT /api/bajaj/privacy]", err);
    return NextResponse.json({ error: "Failed to save privacy mode" }, { status: 500 });
  }
}
