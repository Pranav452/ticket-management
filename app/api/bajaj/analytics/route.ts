import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { requireApprovedUser } from "@/lib/bajaj/guards";
import { MONTH_RE, oldestConfiguredMonth } from "@/lib/bajaj/sheet-sources";
import { isPrivacyModeOn } from "@/lib/bajaj/privacy";

export async function GET(req: NextRequest) {
  try {
    const auth = await requireApprovedUser();
    if (auth instanceof NextResponse) return auth;

    const moduleSlug = req.nextUrl.searchParams.get("module") || null;
    const month      = req.nextUrl.searchParams.get("month") || null;
    const sb = createAdminClient();
    // Privacy flag (5s cached, never throws) — started now, awaited after the
    // row fetch so it adds no sequential round trip.
    const privacyP = isPrivacyModeOn(sb);

    let woQuery = sb
      .from("bajaj_work_orders")
      .select("id, module_slug, status_id, data, created_at, bajaj_statuses(name, color_hex)")
      // Archived cards are parked — excluded from all analytics.
      .is("data->>archived_at", null);

    if (moduleSlug) woQuery = woQuery.eq("module_slug", moduleSlug);

    // Month filter — NULL sheet_month rows belong to the oldest configured month.
    if (month && MONTH_RE.test(month)) {
      const oldest = await oldestConfiguredMonth(sb);
      if (oldest && month === oldest) {
        woQuery = woQuery.or(`data->>sheet_month.eq.${month},data->>sheet_month.is.null`);
      } else {
        woQuery = woQuery.eq("data->>sheet_month", month);
      }
    }

    // Paginate — supabase caps unpaginated selects at 1000 rows and the board
    // crossed that once multiple months went live; a plain select silently
    // truncates and every sum comes out short.
    type WoRow = {
      id: string;
      module_slug: string | null;
      status_id: string | null;
      data: Record<string, unknown>;
      created_at: string | null;
      bajaj_statuses: { name: string; color_hex: string } | null;
    };
    const rows: WoRow[] = [];
    for (let from = 0; ; from += 1000) {
      const { data: page, error } = await woQuery.range(from, from + 999);
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
      rows.push(...((page ?? []) as unknown as WoRow[]));
      if (!page || page.length < 1000) break;
    }

    // Total
    const totalWorkOrders = rows.length;

    // By status
    const statusMap = new Map<string, { statusName: string; colorHex: string; count: number }>();
    for (const wo of rows) {
      const st = wo.bajaj_statuses as unknown as { name: string; color_hex: string } | null;
      const name = st?.name ?? "Unassigned";
      const hex  = st?.color_hex ?? "6b7280";
      const key  = name;
      const entry = statusMap.get(key) ?? { statusName: name, colorHex: hex, count: 0 };
      entry.count++;
      statusMap.set(key, entry);
    }
    const byStatus = [...statusMap.values()].sort((a, b) => b.count - a.count);

    // By module
    const moduleMap = new Map<string, number>();
    for (const wo of rows) {
      const slug = wo.module_slug ?? "unknown";
      moduleMap.set(slug, (moduleMap.get(slug) ?? 0) + 1);
    }
    const MODULE_NAMES: Record<string, string> = {
      srilanka: "Sri Lanka", nigeria: "Nigeria", bangladesh: "Bangladesh",
      triumph: "Triumph", vipar: "VIPAR",
    };
    const byModule = [...moduleMap.entries()].map(([slug, count]) => ({
      slug, moduleName: MODULE_NAMES[slug] ?? slug, count,
    })).sort((a, b) => b.count - a.count);

    // Import timeline by month
    const timelineMap = new Map<string, number>();
    for (const wo of rows) {
      if (!wo.created_at) continue;
      const month = wo.created_at.slice(0, 7);
      timelineMap.set(month, (timelineMap.get(month) ?? 0) + 1);
    }
    const importTimeline = [...timelineMap.entries()]
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([date, addedCount]) => ({ date, addedCount, batchId: "" }));

    // Containers (sum data->>'cont')
    let totalContainers = 0;
    for (const wo of rows) {
      const d = wo.data as Record<string, unknown>;
      totalContainers += parseInt(String(d?.cont ?? 0), 10) || 0;
    }

    // BLs (data->>'blno' non-empty)
    const totalBLs = rows.filter((wo) => {
      const d = wo.data as Record<string, unknown>;
      return d?.blno != null && String(d.blno).trim() !== "";
    }).length;

    // BL pending after ETD: sailed (an ETD/sailing date in the past) but no BL
    // number yet. Sheet keys: sailingdt / current_etd / do_etd.
    const today = new Date().toISOString().slice(0, 10);
    const blPendingAfterETD = rows.filter((wo) => {
      const d = wo.data as Record<string, unknown>;
      const hasBlno = d?.blno != null && String(d.blno).trim() !== "";
      if (hasBlno) return false;
      const etd = [d?.sailingdt, d?.current_etd, d?.do_etd]
        .map((v) => String(v ?? "").trim())
        .find((v) => /^\d{4}-\d{2}-\d{2}$/.test(v));
      return !!etd && etd <= today;
    }).length;

    // Containers by shipping line (sum of cont per s_line)
    const lineMap = new Map<string, number>();
    for (const wo of rows) {
      const d = wo.data as Record<string, unknown>;
      const line = String(d?.s_line ?? "").trim().toUpperCase() || "Unknown";
      const cont = parseInt(String(d?.cont ?? 0), 10) || 0;
      lineMap.set(line, (lineMap.get(line) ?? 0) + cont);
    }
    const containersByLine = [...lineMap.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([lineName, containerCount]) => ({ lineName, containerCount }));

    // Top vessels by container count. Privacy mode: no veh fallback, so a
    // vehicle (brand) name never shows up as a vessel.
    const privacy = await privacyP;
    const vesselMap = new Map<string, number>();
    for (const wo of rows) {
      const d = wo.data as Record<string, unknown>;
      const vsl = privacy
        ? String(d?.vslname ?? "Unknown")
        : String(d?.vslname ?? d?.veh ?? "Unknown");
      const cont = parseInt(String(d?.cont ?? 0), 10) || 0;
      vesselMap.set(vsl, (vesselMap.get(vsl) ?? 0) + cont);
    }
    const containersByVessel = [...vesselMap.entries()]
      .filter(([, c]) => c > 5)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([vesselName, containerCount]) => ({ vesselName, containerCount }));

    return NextResponse.json({
      totalWorkOrders,
      byStatus,
      byModule,
      importTimeline,
      totalContainers,
      totalBLs,
      blPendingAfterETD,
      containersByLine,
      containersByVessel,
      vesselsOverLimit: containersByVessel,
    });
  } catch (err) {
    console.error("[GET /api/bajaj/analytics]", err);
    return NextResponse.json({ error: "Failed to compute analytics" }, { status: 500 });
  }
}
