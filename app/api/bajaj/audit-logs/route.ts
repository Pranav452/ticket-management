import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { requireApprovedUser } from "@/lib/bajaj/guards";
import { isPrivacyModeOn, isMaskedKey, deepMask, scrubWoText } from "@/lib/bajaj/privacy";

// Audit payloads also carry WO numbers under these keys (archive's bulk
// `work_orders` list, validation's container-conflict `woA`/`woB`, `wo_ref`).
const AUDIT_EXTRA_KEYS = ["work_orders", "woA", "woB", "wo_ref"];
const AUDIT_EXTRA_SET: ReadonlySet<string> = new Set(AUDIT_EXTRA_KEYS);

/** WO-ish scalars under identity keys anywhere in a JSON value — fed to scrubWoText. */
function collectWos(v: unknown, out: Set<string>, underKey = false): void {
  if (Array.isArray(v)) { for (const c of v) collectWos(c, out, underKey); return; }
  if (v && typeof v === "object") {
    for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
      collectWos(child, out, isMaskedKey(k) || AUDIT_EXTRA_SET.has(k));
    }
    return;
  }
  if (underKey && (typeof v === "string" || typeof v === "number")) out.add(String(v));
}

/** Scrubs WO refs out of every remaining string leaf (reasons, sync errors…). */
function scrubStrings(v: unknown, wos: Set<string>): unknown {
  if (typeof v === "string") return scrubWoText(v, wos);
  if (Array.isArray(v)) return v.map((c) => scrubStrings(c, wos));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, child] of Object.entries(v as Record<string, unknown>)) out[k] = scrubStrings(child, wos);
    return out;
  }
  return v;
}

/** Privacy mode: identity keys → ****, then WO refs scrubbed from free text. */
function maskAuditValue(v: unknown): unknown {
  if (v == null) return v;
  const wos = new Set<string>();
  collectWos(v, wos);
  return scrubStrings(deepMask(v, AUDIT_EXTRA_KEYS), wos);
}

export async function GET(req: NextRequest) {
  const sb = createAdminClient();
  // Privacy flag (5s cached, never throws) started alongside the auth check.
  const privacyP = isPrivacyModeOn(sb);

  const auth = await requireApprovedUser();
  if (auth instanceof NextResponse) return auth;

  const sp         = req.nextUrl.searchParams;
  const limit      = Math.min(200, Math.max(1, parseInt(sp.get("limit")  ?? "50", 10) || 50));
  const offset     = Math.max(0, parseInt(sp.get("offset") ?? "0", 10) || 0);
  const actorEmail = sp.get("actor_email");
  const action     = sp.get("action");
  const targetId   = sp.get("target_id");

  let query = sb
    .from("bajaj_audit_logs")
    .select("id, actor_email, action, target_type, target_id, old_value, new_value, created_at")
    .order("created_at", { ascending: false })
    .range(offset, offset + limit - 1);

  if (actorEmail) query = query.ilike("actor_email", `%${actorEmail}%`);
  if (action)     query = query.ilike("action",      `%${action}%`);
  if (targetId)   query = query.eq("target_id",       targetId);

  const [{ data, error }, privacy] = await Promise.all([query, privacyP]);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!privacy) return NextResponse.json(data ?? []);

  // Masked on the way out only — stored log rows are never rewritten.
  return NextResponse.json((data ?? []).map((row) => ({
    ...row,
    old_value: maskAuditValue(row.old_value),
    new_value: maskAuditValue(row.new_value),
  })));
}
