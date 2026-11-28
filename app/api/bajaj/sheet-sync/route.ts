/**
 * POST /api/bajaj/sheet-sync
 * Body: { action?: "sync" | "archiveMissing" | "rollback", dryRun?: boolean, versionKey?: string }
 *
 *   - "sync" (default): pulls every ACTIVE monthly workbook and reconciles it
 *     into bajaj_work_orders (see lib/bajaj/sheet-sync.ts). dryRun computes
 *     the full diff with zero writes. Auth: admin session OR cron secret.
 *   - "archiveMissing": stamps data.archived_at/archived_by on non-archived
 *     rows absent from their month's workbook. Auth: ADMIN ONLY (not cron).
 *   - "rollback": restores the version snapshot named by versionKey.
 *     Auth: ADMIN ONLY (not cron).
 *
 * GET /api/bajaj/sheet-sync — scheduled invocation (Vercel Cron sends GET with
 * Authorization: Bearer CRON_SECRET). Cron-secret only; runs a real sync.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/bajaj/guards";
import { verifyCronSecret } from "@/lib/bajaj/cron-auth";
import { runSheetSync, type SheetSyncResult, type TabSyncResult } from "@/lib/bajaj/sheet-sync";
import { sheetSyncEnabled } from "@/lib/bajaj/sheet-sources";
import { missingSheetSyncEnv } from "@/lib/bajaj/google-sheets";
import { archiveMissing, type ArchiveMissingResult } from "@/lib/bajaj/archive";
import { isPrivacyModeOn, MASK, scrubWoText } from "@/lib/bajaj/privacy";
import { rollbackToVersion } from "@/lib/bajaj/versions";

export const dynamic = "force-dynamic";

/* ── Privacy mode (admin diagnostics response only) ─────────────────────────
 * runSheetSync / archiveMissing read and write real rows; only the JSON sent
 * back to the browser is masked. Every real WO number found in the result is
 * collected first so free text (violations, errors, the AI briefing) can be
 * scrubbed of bare numbers too, not just "WO 123"-style refs. */

const maskList = (xs: string[]) => xs.map((x) => (x && x.trim() ? MASK : x));

function collectTabWos(t: TabSyncResult, into: Set<string>) {
  for (const wo of [...t.wouldInsert, ...t.wouldUpdate, ...t.missingFromSheet]) {
    if (wo?.trim()) into.add(wo.trim());
  }
  // "WO: From → To"
  for (const m of t.wouldMove) {
    const i = m.indexOf(": ");
    if (i > 0) into.add(m.slice(0, i).trim());
  }
  // "WO <wo>: <messages>"
  for (const v of t.violations) {
    const hit = /^WO (.+?): /.exec(v);
    if (hit?.[1]?.trim()) into.add(hit[1].trim());
  }
}

function maskTab(t: TabSyncResult, known: Set<string>): TabSyncResult {
  return {
    ...t,
    violations: t.violations.map((v) => scrubWoText(v, known)),
    ...(t.error ? { error: scrubWoText(t.error, known) } : {}),
    missingFromSheet: maskList(t.missingFromSheet),
    wouldInsert: maskList(t.wouldInsert),
    wouldUpdate: maskList(t.wouldUpdate),
    wouldMove: t.wouldMove.map((m) => {
      const i = m.indexOf(": ");
      return i > 0 ? `${MASK}${m.slice(i)}` : scrubWoText(m, known);
    }),
  };
}

function maskSyncResult(result: SheetSyncResult): SheetSyncResult {
  const known = new Set<string>();
  for (const t of result.tabs) collectTabWos(t, known);
  for (const m of result.months) for (const t of m.tabs) collectTabWos(t, known);
  for (const u of result.unclaimedRows ?? []) if (u.wo?.trim()) known.add(u.wo.trim());

  const scrub = (s: string) => scrubWoText(s, known);
  const ex = result.explanation;
  return {
    ...result,
    ...(result.error ? { error: scrub(result.error) } : {}),
    tabs: result.tabs.map((t) => maskTab(t, known)),
    months: result.months.map((m) => ({
      ...m,
      ...(m.error ? { error: scrub(m.error) } : {}),
      tabs: m.tabs.map((t) => maskTab(t, known)),
    })),
    ...(result.unclaimedRows
      ? { unclaimedRows: result.unclaimedRows.map((u) => ({ ...u, wo: u.wo ? MASK : u.wo })) }
      : {}),
    ...(ex
      ? {
          explanation: {
            ...ex,
            headline: scrub(ex.headline),
            all_good: ex.all_good ? scrub(ex.all_good) : ex.all_good,
            issues: ex.issues.map((i) => ({
              ...i,
              title: scrub(i.title),
              what_happened: scrub(i.what_happened),
              likely_cause: scrub(i.likely_cause),
              how_to_fix: scrub(i.how_to_fix),
              affected: scrub(i.affected),
            })),
          },
        }
      : {}),
  };
}

function maskArchiveResult(result: ArchiveMissingResult): ArchiveMissingResult {
  const known = new Set<string>();
  for (const wo of result.workOrders) if (wo?.trim()) known.add(wo.trim());
  for (const r of result.rows) if (r.wo?.trim()) known.add(r.wo.trim());
  return {
    ...result,
    ...(result.error ? { error: scrubWoText(result.error, known) } : {}),
    workOrders: maskList(result.workOrders),
    rows: result.rows.map((r) => ({ ...r, wo: r.wo ? MASK : r.wo })),
  };
}

function notConfigured() {
  return NextResponse.json(
    { ok: false, error: `Google Sheet sync is not configured — missing env: ${missingSheetSyncEnv().join(", ")}` },
    { status: 503 },
  );
}

// Scheduled invocation (Vercel Cron) — authorized by CRON_SECRET only.
export async function GET(req: NextRequest) {
  try {
    if (!verifyCronSecret(req)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (!(await sheetSyncEnabled())) return notConfigured();

    // Scheduled run: skip the AI briefing — nobody reads the cron response.
    const result = await runSheetSync("cron", { dryRun: false, explain: false });
    return NextResponse.json(result, { status: result.ok ? 200 : 500 });
  } catch (err) {
    console.error("[GET /api/bajaj/sheet-sync]", err);
    return NextResponse.json({ ok: false, error: "Sheet sync failed" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as {
      action?: string; dryRun?: boolean; versionKey?: string;
    };
    const action = body.action ?? "sync";

    // Cron may only run a plain sync; archiveMissing/rollback are admin-only.
    let actor: string;
    if (action === "sync" && verifyCronSecret(req)) {
      actor = "cron";
    } else {
      const auth = await requireAdmin();
      if (auth instanceof NextResponse) return auth;
      actor = auth.email;
    }

    if (action === "archiveMissing") {
      const [result, privacy] = await Promise.all([archiveMissing(actor), isPrivacyModeOn()]);
      return NextResponse.json(privacy ? maskArchiveResult(result) : result, { status: result.ok ? 200 : 500 });
    }

    if (action === "rollback") {
      const versionKey = String(body.versionKey ?? "").trim();
      if (!versionKey) {
        return NextResponse.json({ ok: false, error: "versionKey is required" }, { status: 400 });
      }
      const result = await rollbackToVersion(versionKey, actor);
      return NextResponse.json(result, { status: result.ok ? 200 : 500 });
    }

    if (action !== "sync") {
      return NextResponse.json({ ok: false, error: `Unknown action "${action}"` }, { status: 400 });
    }

    if (!(await sheetSyncEnabled())) return notConfigured();

    const [result, privacy] = await Promise.all([
      runSheetSync(actor, { dryRun: !!body.dryRun }),
      isPrivacyModeOn(),
    ]);
    return NextResponse.json(privacy ? maskSyncResult(result) : result, { status: result.ok ? 200 : 500 });
  } catch (err) {
    console.error("[POST /api/bajaj/sheet-sync]", err);
    return NextResponse.json({ ok: false, error: "Sheet sync failed" }, { status: 500 });
  }
}
