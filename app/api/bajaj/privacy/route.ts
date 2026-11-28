/**
 * GET /api/bajaj/privacy — current privacy-mode flag
 *     ({ enabled, updated_at, updated_by }). Any approved user: every client
 *     needs it for the "Privacy mode on" banner.
 * PUT /api/bajaj/privacy — body { enabled: boolean }. Admin only; audit-logged.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireAdmin, requireApprovedUser } from "@/lib/bajaj/guards";
import { createAdminClient } from "@/lib/supabase/admin";
import { getPrivacyConfig, savePrivacyMode, PRIVACY_KEY } from "@/lib/bajaj/privacy";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const auth = await requireApprovedUser();
    if (auth instanceof NextResponse) return auth;

    return NextResponse.json(await getPrivacyConfig(createAdminClient(), { fresh: true }));
  } catch (err) {
    console.error("[GET /api/bajaj/privacy]", err);
    return NextResponse.json({ error: "Failed to load privacy mode" }, { status: 500 });
  }
}

export async function PUT(req: NextRequest) {
  try {
    const auth = await requireAdmin();
    if (auth instanceof NextResponse) return auth;

    const body = (await req.json().catch(() => null)) as { enabled?: unknown } | null;
    if (!body || typeof body.enabled !== "boolean") {
      return NextResponse.json({ error: "Body must be { enabled: boolean }" }, { status: 400 });
    }

    const sb = createAdminClient();
    const saved = await savePrivacyMode(sb, body.enabled, auth.email);

    await sb.from("bajaj_audit_logs").insert({
      actor_email: auth.email,
      action:      "updated_privacy_mode",
      target_type: "app_config",
      target_id:   PRIVACY_KEY,
      new_value:   { enabled: body.enabled },
    });

    return NextResponse.json(saved);
  } catch (err) {
    console.error("[PUT /api/bajaj/privacy]", err);
    return NextResponse.json({ error: "Failed to save privacy mode" }, { status: 500 });
  }
}
