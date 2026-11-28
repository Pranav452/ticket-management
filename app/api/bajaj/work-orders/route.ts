/**
 * GET /api/bajaj/work-orders
 *   ?module=<slug>         filter by module_slug
 *   ?statusId=<uuid>       filter by status
 *   ?search=<text>         searches WO, BL no, vessel name, port inside data jsonb
 *                          (WO is skipped while privacy mode is on)
 *   ?dateFrom=<YYYY-MM-DD> stuffing-date (data->>stuffing_dt) range filter
 *   ?dateTo=<YYYY-MM-DD>
 *   ?sort=updated          order by updated_at desc (default: column_order asc)
 *   ?month=<YYYY-MM>       filter by workbook month (data->>sheet_month);
 *                          rows with NULL sheet_month count as the OLDEST
 *                          configured month (legacy pre-backfill data)
 *   ?includeArchived=1     include archived cards (default: excluded)
 *   ?page=<n>              1-based (default 1)
 *   ?pageSize=<n>          default 50, max 200
 *   ?count=none            skip the exact COUNT (the slow part on big boards)
 *                          and return total: null — callers that already know
 *                          the total from page 1 pass this for later pages
 *
 * Archived cards (data->>archived_at set) are ALWAYS excluded unless
 * includeArchived is passed — boards/analytics/export never show them.
 */

import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { requireApprovedUser } from "@/lib/bajaj/guards";
import { MONTH_RE, oldestConfiguredMonth } from "@/lib/bajaj/sheet-sources";
import { isPrivacyModeOn, maskWorkOrderData } from "@/lib/bajaj/privacy";

export async function GET(req: NextRequest) {
  try {
    const sp         = req.nextUrl.searchParams;
    const moduleSlug = sp.get("module");
    const statusId   = sp.get("statusId");
    const search     = sp.get("search");
    const dateFrom   = sp.get("dateFrom");
    const dateTo     = sp.get("dateTo");
    const month      = sp.get("month");
    const sort       = sp.get("sort");
    const includeArchived = sp.get("includeArchived") === "1";
    const page       = Math.max(1, parseInt(sp.get("page") ?? "1", 10) || 1);
    const pageSize   = Math.min(200, Math.max(1, parseInt(sp.get("pageSize") ?? "50", 10) || 50));
    const withCount  = sp.get("count") !== "none";
    const monthOk    = !!month && MONTH_RE.test(month);

    const sb = createAdminClient();
    // Cheap cached reads, started alongside the auth check: the privacy flag
    // (cached ~1s, never rejects) and the oldest configured month (30s cache)
    // — neither returns anything to the caller until auth has passed.
    const privacyP = isPrivacyModeOn(sb);
    const oldestP  = monthOk ? oldestConfiguredMonth(sb) : Promise.resolve(null);
    // A failed sources read must not surface as an unhandled rejection while
    // auth is still pending; it is re-awaited (and rethrown) below.
    oldestP.catch(() => {});

    const auth = await requireApprovedUser();
    if (auth instanceof NextResponse) return auth;

    // Only what the query BUILD depends on is awaited before the SELECT: the
    // privacy flag only when searching (it changes the searched fields), the
    // oldest month only when month-filtering. Otherwise the flag overlaps the
    // main read below.
    const [privacyForSearch, oldest] = await Promise.all([
      search ? privacyP : Promise.resolve(false),
      oldestP,
    ]);

    let query = sb
      .from("bajaj_work_orders")
      .select(`
        id, module_id, module_slug, status_id, data, column_order,
        import_batch_id, created_at, updated_at,
        bajaj_statuses ( id, name, color_hex, display_order )
      `, withCount ? { count: "exact" } : {});

    query = sort === "updated"
      ? query.order("updated_at", { ascending: false })
      : query.order("column_order", { ascending: true });

    if (moduleSlug)          query = query.eq("module_slug", moduleSlug);
    if (statusId)            query = query.eq("status_id", statusId);
    if (search) {
      // PostgREST JSONB paths in .or() must NOT be quoted (data->>wo, not
      // data->>'wo') — quoted paths silently match nothing. Strip characters
      // that break the .or() clause grammar first.
      const safeSearch = search.replace(/[,()]/g, " ").replace(/\s+/g, " ").trim();
      if (safeSearch) {
        // Privacy mode: never search masked identity fields (wo), so typing a
        // WO number can't confirm it exists via the hit count.
        const fields = privacyForSearch
          ? ["blno", "vslname", "port"]
          : ["wo", "blno", "vslname", "port"];
        query = query.or(fields.map((f) => `data->>${f}.ilike.%${safeSearch}%`).join(","));
      }
    }
    // Date range keys off the stuffing date — the sheet populates stuffing_dt
    // on real rows (wodt is effectively never present).
    if (dateFrom)            query = query.gte("data->>stuffing_dt", dateFrom);
    if (dateTo)              query = query.lte("data->>stuffing_dt", dateTo);

    // Month filter — NULL sheet_month rows belong to the oldest configured month.
    if (month && monthOk) {
      if (oldest && month === oldest) {
        query = query.or(`data->>sheet_month.eq.${month},data->>sheet_month.is.null`);
      } else {
        query = query.eq("data->>sheet_month", month);
      }
    }

    // Archived cards are parked — never shown on boards unless explicitly asked.
    if (!includeArchived)    query = query.is("data->>archived_at", null);

    // Pagination
    const from = (page - 1) * pageSize;
    const to   = from + pageSize - 1;
    query = query.range(from, to);

    const [{ data, error, count }, privacyOn] = await Promise.all([query, privacyP]);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });

    const rows = (data ?? []).map((r) => {
      const status = Array.isArray(r.bajaj_statuses)
        ? r.bajaj_statuses[0]
        : r.bajaj_statuses;
      return {
        id:              r.id,
        module_id:       r.module_id,
        module_slug:     r.module_slug,
        status_id:       r.status_id ?? null,
        data:            privacyOn ? maskWorkOrderData(r.data ?? {}) : (r.data ?? {}),
        column_order:    r.column_order ?? 0,
        import_batch_id: r.import_batch_id ?? null,
        created_at:      r.created_at,
        updated_at:      r.updated_at,
        status:          status ? { id: status.id, name: status.name, color_hex: status.color_hex } : null,
      };
    });

    return NextResponse.json({ data: rows, total: withCount ? (count ?? 0) : null, page, pageSize });
  } catch (err) {
    console.error("[GET /api/bajaj/work-orders]", err);
    return NextResponse.json({ error: "Failed to fetch work orders" }, { status: 500 });
  }
}

// NOTE: POST (manual work-order creation) was removed — work orders now come
// exclusively from the Google Sheet sync (/api/bajaj/sheet-sync).
