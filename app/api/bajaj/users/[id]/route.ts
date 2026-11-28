import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { clearBajajUserCache } from "@/lib/bajaj/permissions";
import { requireAdmin } from "@/lib/bajaj/guards";

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Every branch (role change AND approve/reject) is admin-only. Identity and
    // role come from the verified session + bajaj_users — never from the body —
    // and the session is checked live (not revoked) since this grants access.
    const auth = await requireAdmin({ verifySession: true });
    if (auth instanceof NextResponse) return auth;

    const { id } = await params;
    const body = await req.json();
    const sb = createAdminClient();

    if ("role" in body) {
      // Only superadmins can grant superadmin (actor's real role, from the guard)
      if (body.role === "superadmin" && auth.role !== "superadmin") {
        return NextResponse.json({ error: "Only superadmins can grant superadmin role" }, { status: 403 });
      }

      const validRoles = ["superadmin", "admin", "operator", "viewer"];
      if (!validRoles.includes(body.role))
        return NextResponse.json({ error: "Invalid role" }, { status: 400 });

      const { error } = await sb.from("bajaj_users").update({ role: body.role }).eq("id", id);
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
      clearBajajUserCache(); // role changes apply on this instance immediately
      return NextResponse.json({ success: true });
    }

    const { action } = body;
    if (!["approve", "reject"].includes(action))
      return NextResponse.json({ error: "action must be approve or reject" }, { status: 400 });

    const status = action === "approve" ? "approved" : "rejected";

    // On approval: always default to "viewer" unless they already have a role set.
    // Never auto-assign superadmin or admin on approval.
    let roleUpdate: Record<string, unknown> = {};
    if (action === "approve") {
      const { data: existing } = await sb
        .from("bajaj_users")
        .select("role")
        .eq("id", id)
        .single();
      const safeRoles = ["viewer", "operator"]; // roles that can be auto-assigned
      const currentRole = existing?.role ?? null;
      if (!currentRole || !safeRoles.includes(currentRole)) {
        roleUpdate = { role: "viewer" };
      }
    }

    const { error } = await sb.from("bajaj_users").update({
      status,
      approved_by: auth.email,
      approved_at: new Date().toISOString(),
      ...roleUpdate,
    }).eq("id", id);

    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    clearBajajUserCache(); // approve/reject applies on this instance immediately

    await sb.from("bajaj_audit_logs").insert({
      actor_email: auth.email,
      action:      action === "approve" ? "approved_user" : "rejected_user",
      target_type: "bajaj_user",
      target_id:   id,
      new_value:   { status, by: auth.email },
    });

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("[PATCH /api/bajaj/users/[id]]", err);
    return NextResponse.json({ error: "Failed to update user" }, { status: 500 });
  }
}
