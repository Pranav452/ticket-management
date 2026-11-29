/**
 * GET  /api/bajaj/reminders?work_order_id=<id>&module_id=<id>
 *      Open reminders only — status "done" is excluded server-side (the bell,
 *      the only consumer, ignores done ones).
 * POST /api/bajaj/reminders
 *
 * Validation: due_at must be in the future.
 */

import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { requireApprovedUser } from "@/lib/bajaj/guards";
import { isPrivacyModeOn, MASK, scrubWoText } from "@/lib/bajaj/privacy";
import { hasMask, unmaskText, workOrderTitles } from "@/lib/bajaj/privacy-titles";

/** Exactly the columns rowToReminder reads — GET selects these, not "*". */
const REMINDER_SELECT =
  "id, work_order_id, module_id, work_order_summary, created_by, created_at, due_at, days_offset, recipients, message, status, sent_at, done_at";

function rowToReminder(r: Record<string, unknown>) {
  return {
    id:                  r.id,
    work_order_id:       r.work_order_id,
    module_id:           r.module_id,
    work_order_summary:  r.work_order_summary,
    created_by:          r.created_by ?? null,
    created_at:          r.created_at,
    due_at:              r.due_at,
    days_offset:         r.days_offset,
    recipients: (() => {
      if (!r.recipients) return [];
      if (Array.isArray(r.recipients)) return r.recipients;
      try { return JSON.parse(String(r.recipients)); } catch { return []; }
    })(),
    message:  r.message,
    status:   r.status,
    sent_at:  r.sent_at  ?? null,
    done_at:  r.done_at  ?? null,
  };
}

/** jsonb identity keys read per work order to scrub them out of reminder messages. */
const IDENTITY_SELECT =
  "id, wo:data->>wo, veh:data->>veh, veh_category:data->>veh_category, brand:data->>brand, variant:data->>variant, po_no:data->>po_no, lc_no:data->>lc_no";
const ID_CHUNK = 150; // keeps each .in() URL well under proxy limits

/**
 * Privacy mode only: real identity values (WO no, brand, variant) of the given
 * work orders, keyed by id — the default message is "<reason> — <title>", and
 * free text often names the WO, so the stored summary alone isn't enough to
 * scrub. A failed lookup just yields fewer tokens (summary scrub still runs).
 */
async function identityTokens(
  sb: ReturnType<typeof createAdminClient>,
  ids: string[],
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += ID_CHUNK) chunks.push(ids.slice(i, i + ID_CHUNK));
  const results = await Promise.all(
    chunks.map((c) => sb.from("bajaj_work_orders").select(IDENTITY_SELECT).in("id", c)),
  );
  for (const { data, error } of results) {
    if (error) { console.error("[GET /api/bajaj/reminders] identity lookup", error.message); continue; }
    for (const row of (data ?? []) as unknown as Record<string, unknown>[]) {
      const vals = ["wo", "veh", "veh_category", "brand", "variant", "po_no", "lc_no"]
        .map((k) => (row[k] == null ? "" : String(row[k]).trim()))
        .filter(Boolean);
      out.set(String(row.id), vals);
    }
  }
  return out;
}

/**
 * Privacy mode: response-only copy. The summary (a card title) becomes MASK;
 * the message is scrubbed of WO refs, the reminder's own stored summary and its
 * " · " parts (default messages embed the title), and the work order's real
 * WO / brand / variant. Longest tokens first so a full title masks as one "****".
 */
function maskReminder(r: ReturnType<typeof rowToReminder>, woTokens: readonly string[] = []) {
  const summary    = r.work_order_summary;
  const summaryStr = summary == null ? "" : String(summary).trim();
  const known = [...new Set([summaryStr, ...summaryStr.split(" · ").map((s) => s.trim()), ...woTokens])]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  return {
    ...r,
    work_order_summary: summaryStr !== "" ? MASK : summary,
    message: typeof r.message === "string" ? scrubWoText(r.message, known) : r.message,
  };
}

export async function GET(req: NextRequest) {
  try {
    const auth = await requireApprovedUser();
    if (auth instanceof NextResponse) return auth;

    const sp       = req.nextUrl.searchParams;
    const woId     = sp.get("work_order_id");
    const moduleId = sp.get("module_id");

    const sb = createAdminClient();
    // Capped at 500 — the bell only needs the nearest reminders, and an
    // unbounded select grows without limit as months accumulate. Done ones are
    // dropped in SQL (status is NOT NULL, so neq keeps every other row).
    let query = sb
      .from("bajaj_reminders")
      .select(REMINDER_SELECT)
      .neq("status", "done")
      .order("due_at")
      .limit(500);
    if (woId)     query = query.eq("work_order_id", woId);
    if (moduleId) query = query.eq("module_id", moduleId);

    // Promise.resolve: a PostgREST builder re-sends its request on every
    // .then(), so wrap it once before chaining the identity lookup off it.
    const privacyP   = isPrivacyModeOn(sb);
    const remindersP = Promise.resolve(query);
    // Privacy mode: the identity lookup starts the moment its inputs exist —
    // immediately for a single-WO request, else as soon as the reminders land —
    // instead of after both the list and the flag have been awaited.
    const tokensP: Promise<Map<string, string[]> | null> = woId
      ? privacyP.then((on) => (on ? identityTokens(sb, [woId]) : null))
      : remindersP.then(async ({ data, error }) => {
          if (error || !(await privacyP)) return null;
          const ids = [...new Set(
            ((data ?? []) as Record<string, unknown>[])
              .map((r) => String(r.work_order_id ?? "")).filter(Boolean),
          )];
          return ids.length ? identityTokens(sb, ids) : null;
        });

    const [{ data, error }, privacy, tokensOrNull] = await Promise.all([remindersP, privacyP, tokensP]);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    const reminders = ((data ?? []) as Record<string, unknown>[]).map(rowToReminder);
    if (!privacy) return NextResponse.json(reminders);

    const tokens = tokensOrNull ?? new Map<string, string[]>();
    return NextResponse.json(
      reminders.map((r) => maskReminder(r, tokens.get(String(r.work_order_id)) ?? [])),
    );
  } catch (err) {
    console.error("[GET /api/bajaj/reminders]", err);
    return NextResponse.json({ error: "Failed to fetch reminders" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const auth = await requireApprovedUser();
    if (auth instanceof NextResponse) return auth;

    const body = await req.json();
    const {
      work_order_id, module_id, work_order_summary = "",
      due_at, days_offset = 0, recipients = [], message = "",
    } = body;

    if (!work_order_id || !module_id || !due_at)
      return NextResponse.json({ error: "work_order_id, module_id, due_at required" }, { status: 400 });

    // ── Future-date validation ─────────────────────────────────────────────
    const dueDate = new Date(due_at);
    if (isNaN(dueDate.getTime()))
      return NextResponse.json({ error: "due_at is not a valid date" }, { status: 400 });

    if (dueDate.getTime() <= Date.now())
      return NextResponse.json(
        { error: "Reminder due date must be in the future. Past dates are not allowed." },
        { status: 400 }
      );

    const created_by = auth.email;
    const sb         = createAdminClient();

    // Text containing the mask was built from a privacy-masked card (or a stale
    // tab still showing one) — reminders are stored with REAL values, since the
    // cron emails them later, so put the real title back into both fields.
    // Never store a mask. No WO read when nothing is masked (privacy-off path
    // unchanged). Flag read runs in parallel with the WO lookup.
    const needsUnmask = hasMask(work_order_summary) || hasMask(message);
    const [privacy, titles] = await Promise.all([
      isPrivacyModeOn(sb),
      needsUnmask ? workOrderTitles(sb, String(work_order_id)) : Promise.resolve(null),
    ]);
    const summaryToStore = titles && typeof work_order_summary === "string"
      ? unmaskText(work_order_summary, titles, true)
      : work_order_summary;
    const messageToStore = titles && typeof message === "string"
      ? unmaskText(message, titles, false)
      : message;
    if (hasMask(summaryToStore) || hasMask(messageToStore))
      return NextResponse.json(
        { error: "Could not resolve the masked work-order details — reload the page and try again." },
        { status: 422 }
      );

    const [{ data, error }, tokens] = await Promise.all([
      sb
        .from("bajaj_reminders")
        .insert({
          work_order_id, module_id, work_order_summary: summaryToStore,
          created_by, due_at, days_offset,
          // Store as a native JSON array so the cron's Array.isArray(...) check passes
          // and scheduled emails actually send. (GET defensively parses either shape.)
          recipients: Array.isArray(recipients) ? recipients : [],
          message: messageToStore,
          status: "pending",
        })
        .select()
        .single(),
      // Identity values to scrub from the echoed message (privacy on only).
      privacy ? identityTokens(sb, [String(work_order_id)]) : Promise.resolve(null),
    ]);

    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    const created = rowToReminder(data as Record<string, unknown>);
    return NextResponse.json(
      privacy ? maskReminder(created, tokens?.get(String(work_order_id)) ?? []) : created,
      { status: 201 },
    );
  } catch (err) {
    console.error("[POST /api/bajaj/reminders]", err);
    return NextResponse.json({ error: "Failed to create reminder" }, { status: 500 });
  }
}
