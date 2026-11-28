import { redirect } from "next/navigation";
import { Manrope } from "next/font/google";

import { createAdminClient } from "@/lib/supabase/admin";
import { MONTH_RE, resolveSheetSources } from "@/lib/bajaj/sheet-sources";
import { isPrivacyModeOn, maskWorkOrderData, scrubWoText } from "@/lib/bajaj/privacy";
import {
  FALLBACK_ADMIN_EMAIL, getBajajUserRow, getCurrentUserEmail,
} from "@/lib/bajaj/permissions";
import {
  compareByVoyage,
  routesForShipments,
  toFleetDot,
  toLiveShipment,
  type BoardOption,
  type FleetDot,
  type LiveShipment,
  type StatusMeta,
  type WorkOrderRow,
} from "@/lib/bajaj/live-shipments";
import LiveShipmentsShell from "@/components/bajaj/LiveShipmentsShell";

export const dynamic = "force-dynamic";
export const metadata = { title: "Live Shipments — Bajaj Logistics" };

const manrope = Manrope({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700", "800"],
  display: "swap",
});

/** Short labels so the floating pill bar still fits the 330px list column. */
const BOARDS: BoardOption[] = [
  { slug: "all", label: "All" },
  { slug: "vipar", label: "VPR" },
  { slug: "srilanka", label: "SL" },
  { slug: "bangladesh", label: "BD" },
  { slug: "nigeria", label: "NG" },
  { slug: "triumph", label: "TRI" },
];

const BOARD_NAMES: Record<string, string> = {
  vipar: "VIPAR",
  srilanka: "Sri Lanka",
  bangladesh: "Bangladesh",
  nigeria: "Nigeria",
  triumph: "Triumph",
};

const CHUNK = 1000;
/** Hard safety stop — the old sequential loop broke after page index 41. */
const MAX_PAGES = 42;
const MAX_CLIENT_ROWS = 250;

type EmbeddedStatus = { name: string | null; display_order: number | null };
type Row = WorkOrderRow & {
  bajaj_statuses: EmbeddedStatus | EmbeddedStatus[] | null;
};

function statusOf(row: Row): StatusMeta | null {
  const s = Array.isArray(row.bajaj_statuses) ? row.bajaj_statuses[0] : row.bajaj_statuses;
  if (!s || !s.name) return null;
  return { name: s.name, display_order: s.display_order ?? 0 };
}

async function isApproved(email: string): Promise<boolean> {
  if (email.toLowerCase() === FALLBACK_ADMIN_EMAIL) return true;
  const row = await getBajajUserRow(email);
  return !!row && row.status === "approved";
}

/**
 * Every non-archived work order of `month` (all months when null), newest
 * update first. The table exceeds PostgREST's 1000-row ceiling, so it is read
 * in CHUNK pages: page 0 carries an exact count, then every remaining page is
 * fetched IN PARALLEL (was: one sequential round trip per 1000 rows). Like the
 * old loop, a failed page ends the list at the rows read before it.
 */
async function fetchMonthRows(
  sb: ReturnType<typeof createAdminClient>,
  month: string | null,
  oldest: string | null,
): Promise<Row[]> {
  const pageQuery = (page: number, withCount: boolean) => {
    let q = sb
      .from("bajaj_work_orders")
      .select(
        "id, module_slug, status_id, updated_at, data, bajaj_statuses(name, display_order)",
        withCount ? { count: "exact" } : {},
      )
      .is("data->>archived_at", null)
      .order("updated_at", { ascending: false })
      // Tiebreaker so parallel range pages never overlap or skip equal timestamps.
      .order("id", { ascending: true })
      .range(page * CHUNK, page * CHUNK + CHUNK - 1);

    if (month) {
      // Legacy rows have a NULL sheet_month and belong to the oldest month.
      q =
        month === oldest
          ? q.or(`data->>sheet_month.eq.${month},data->>sheet_month.is.null`)
          : q.eq("data->>sheet_month", month);
    }
    return q;
  };

  const first = await pageQuery(0, true);
  if (first.error) return [];
  const rows: Row[] = (first.data ?? []) as unknown as Row[];
  if (rows.length < CHUNK) return rows;

  // Remaining pages, all at once. The count can lag rows inserted meanwhile,
  // so a full last page falls through to the sequential tail below.
  let next = 1;
  if (first.count != null) {
    const pages = Math.min(MAX_PAGES, Math.ceil(first.count / CHUNK));
    const rest = await Promise.all(
      Array.from({ length: Math.max(0, pages - 1) }, (_, i) => pageQuery(i + 1, false)),
    );
    for (const { data, error } of rest) {
      if (error) return rows;
      const batch = (data ?? []) as unknown as Row[];
      rows.push(...batch);
      next++;
      if (batch.length < CHUNK) return rows;
    }
  }

  // Count unavailable (or outgrown): continue one page at a time.
  for (let page = next; page < MAX_PAGES; page++) {
    const { data, error } = await pageQuery(page, false);
    if (error) break;
    const batch = (data ?? []) as unknown as Row[];
    rows.push(...batch);
    if (batch.length < CHUNK) break;
  }
  return rows;
}

export default async function BajajLivePage({
  searchParams,
}: {
  searchParams: Promise<{ month?: string }>;
}) {
  // ── auth gate (same pattern as bookings/archive) ──────────────────
  // JWT verified locally (getClaims, no Auth round trip). Only a signed-in
  // user gets past this line, so the data load starts now and overlaps the
  // (cached) approval check — nothing is rendered until that check passes.
  const email = await getCurrentUserEmail();
  if (!email) redirect("/login");

  const sb = createAdminClient();
  const loadP = (async () => {
    // ── month resolution ──────────────────────────────────────────────
    // Privacy flag is independent of the month lookup — read all at once.
    const [{ sources }, privacy, sp] = await Promise.all([
      resolveSheetSources(sb),
      isPrivacyModeOn(sb),
      searchParams,
    ]);

    const allMonths = sources.map((s) => s.month).sort();
    const activeMonths = sources
      .filter((s) => s.status === "active")
      .map((s) => s.month)
      .sort();
    const latest = activeMonths[activeMonths.length - 1] ?? allMonths[allMonths.length - 1] ?? null;
    const oldest = allMonths[0] ?? null;

    const requested = sp?.month;
    const month = requested && MONTH_RE.test(requested) ? requested : latest;
    const monthLabel = sources.find((s) => s.month === month)?.label ?? month ?? "All months";

    const rows = await fetchMonthRows(sb, month, oldest);
    return { privacy, monthLabel, rows };
  })();
  loadP.catch(() => {}); // re-awaited below; never an unhandled rejection on redirect

  if (!(await isApproved(email))) redirect("/bajaj/home");

  const { privacy, monthLabel, rows } = await loadP;

  // ── privacy mode ──────────────────────────────────────────────────
  // Mask the jsonb BEFORE the builders run, so every derived prop (id, search
  // haystack, details.wo/veh/veh_category, FleetDot.id) comes out as "****".
  // These rows are only rendered, never written back.
  const viewRows: Row[] = privacy
    ? rows.map((row) => ({ ...row, data: maskWorkOrderData(row.data) }))
    : rows;

  // ── map + rank + cap ──────────────────────────────────────────────
  const now = new Date();
  const shipments: LiveShipment[] = viewRows
    .map((row, i) => {
      const s = toLiveShipment(
        row,
        statusOf(row),
        BOARD_NAMES[row.module_slug ?? ""] ?? row.module_slug ?? "—",
        now,
      );
      // Free-text remarks can quote "WO 12345" — scrub them (plus this row's
      // real WO number) so the drawer doesn't leak what the fields hide.
      if (privacy && s.details.remark) {
        s.details.remark = scrubWoText(s.details.remark, [String(rows[i].data?.wo ?? "")]);
      }
      return s;
    })
    // Under way first, then arrived, then still at the quay. The old rank-only
    // order put COMPLETED rows last, so the 250-row cap sliced off nearly every
    // arrived vessel — the map would draw a green dot the list could not open.
    .sort(compareByVoyage);

  const capped = shipments.slice(0, MAX_CLIENT_ROWS);

  // The MAP gets the whole month, not just the 250 rows the list can hold —
  // seven scalar fields per work order, no journey / details / search blob.
  // Rows whose POD has no sea corridor are dropped (they have no position).
  const fleet: FleetDot[] = viewRows
    .map((row) =>
      toFleetDot(
        row,
        statusOf(row),
        BOARD_NAMES[row.module_slug ?? ""] ?? row.module_slug ?? "—",
        now,
      ),
    )
    .filter((d): d is FleetDot => d !== null);

  return (
    <div className="h-full overflow-hidden p-4" style={{ background: "var(--main-bg)" }}>
      <LiveShipmentsShell
        shipments={capped}
        fleet={fleet}
        routes={routesForShipments(capped)}
        boards={BOARDS}
        totalCount={shipments.length}
        monthLabel={monthLabel}
        fontClassName={manrope.className}
      />
    </div>
  );
}
