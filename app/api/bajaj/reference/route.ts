/**
 * GET /api/bajaj/reference?type=bookings|rates&month=YYYY-MM
 *   Reads the booking list / rate card stored in app_config (JSON blobs).
 *   Bookings are stored per month ("bajaj_bookings:<YYYY-MM>"); pass month to
 *   read a specific workbook's list. Without month the legacy "bajaj_bookings"
 *   key is used (mirror of the current/latest active month).
 * PUT /api/bajaj/reference
 *   Body: { type, rows?, grid?, baseUpdatedAt? } — saves the rate card. Uses an
 *   optimistic lock (baseUpdatedAt) so two desks editing at once don't silently
 *   clobber each other. Bookings are synced from the Google Sheet and are
 *   read-only here (PUT type=bookings → 403).
 * Auth: any approved Bajaj user (middleware blocks anonymous).
 */

import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { requireApprovedUser } from "@/lib/bajaj/guards";
import { MONTH_RE } from "@/lib/bajaj/sheet-sources";
import { isPrivacyModeOn, MASK, scrubWoText } from "@/lib/bajaj/privacy";

const KEY = { bookings: "bajaj_bookings", rates: "bajaj_rate_card" } as const;

export async function GET(req: NextRequest) {
  const auth = await requireApprovedUser();
  if (auth instanceof NextResponse) return auth;

  const type = (req.nextUrl.searchParams.get("type") ?? "bookings") as keyof typeof KEY;
  let key: string | undefined = KEY[type];
  if (!key) return NextResponse.json({ error: "Unknown type" }, { status: 400 });

  // Per-month bookings key ("bajaj_bookings:<YYYY-MM>"); legacy key otherwise.
  const month = req.nextUrl.searchParams.get("month");
  if (type === "bookings" && month) {
    if (!MONTH_RE.test(month)) {
      return NextResponse.json({ error: 'month must be "YYYY-MM"' }, { status: 400 });
    }
    key = `bajaj_bookings:${month}`;
  }

  const sb = createAdminClient();
  // Privacy flag only matters for bookings (the rate card is never masked — it
  // is edited and PUT back wholesale). Read in parallel with the blob.
  const [{ data }, privacy] = await Promise.all([
    sb.from("app_config").select("value").eq("key", key).maybeSingle(),
    type === "bookings" ? isPrivacyModeOn(sb) : Promise.resolve(false),
  ]);
  if (!data?.value) return NextResponse.json({ updated_at: null, rows: [], grid: [] });

  try {
    const parsed = JSON.parse(data.value);
    if (privacy && Array.isArray(parsed?.rows)) {
      // Privacy mode: hide the WO ref (and "WO 123"-style mentions in the
      // remark). Response-only; bookings are never written back from here.
      parsed.rows = (parsed.rows as Record<string, unknown>[]).map((r) => {
        if (!r || typeof r !== "object") return r;
        const out = { ...r };
        if (out.wo_ref != null && String(out.wo_ref).trim() !== "") out.wo_ref = MASK;
        if (typeof out.remark === "string") out.remark = scrubWoText(out.remark);
        return out;
      });
    }
    return NextResponse.json(parsed);
  } catch {
    return NextResponse.json({ error: "Corrupt reference data" }, { status: 500 });
  }
}

export async function PUT(req: NextRequest) {
  const auth = await requireApprovedUser();
  if (auth instanceof NextResponse) return auth;

  const body = await req.json() as {
    type?: keyof typeof KEY;
    rows?: Record<string, string>[];
    grid?: string[][];
    baseUpdatedAt?: string | null;
  };

  const type = body.type ?? "bookings";
  const key = KEY[type];
  if (!key) return NextResponse.json({ error: "Unknown type" }, { status: 400 });

  // Bookings are replaced wholesale by the Google Sheet sync — no in-app edits.
  if (type === "bookings") {
    return NextResponse.json(
      { error: "Bookings are synced from the Google Sheet and are read-only in the app." },
      { status: 403 },
    );
  }

  const sb = createAdminClient();

  // Optimistic lock: reject if the stored copy changed since the client loaded it.
  const { data: current } = await sb.from("app_config").select("value").eq("key", key).maybeSingle();
  if (current?.value && body.baseUpdatedAt !== undefined) {
    try {
      const parsed = JSON.parse(current.value);
      if (parsed.updated_at && parsed.updated_at !== body.baseUpdatedAt) {
        return NextResponse.json(
          { error: "conflict", message: "This list was changed by someone else. Reload before saving.", updated_at: parsed.updated_at },
          { status: 409 },
        );
      }
    } catch { /* corrupt stored value — allow overwrite */ }
  }

  const payload = type === "rates"
    ? { updated_at: new Date().toISOString(), grid: Array.isArray(body.grid) ? body.grid : [] }
    : { updated_at: new Date().toISOString(), rows: Array.isArray(body.rows) ? body.rows : [] };

  const { error } = await sb
    .from("app_config")
    .upsert({ key, value: JSON.stringify(payload) }, { onConflict: "key" });
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  return NextResponse.json(payload);
}
