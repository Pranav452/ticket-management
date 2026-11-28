"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { Eye, Search, X, SlidersHorizontal, RefreshCw, Star, LayoutGrid, Table2 } from "lucide-react";

import { WorkOrderBoard } from "@/components/bajaj/WorkOrderBoard";
import { WorkOrderSpreadsheet } from "@/components/bajaj/WorkOrderSpreadsheet";
import { useBajajStatuses, useBajajBoardConfig, useWorkOrders } from "@/lib/queries/bajaj";
import { useAuthStore } from "@/lib/stores/auth-store";
import { useMonthReady, useMonthStore, useSelectedMonthParam } from "@/lib/stores/month";
import type { BajajStatus, BajajWorkOrder, WorkOrderFilters } from "@/lib/types/bajaj";
import { ReminderBell } from "@/components/bajaj/ReminderBell";
import { MonthSelector } from "@/components/bajaj/MonthSelector";
import { cn } from "@/lib/utils";

type ViewMode = "board" | "spreadsheet";

const MODULE_META: Record<string, { name: string; flag: string; port: string }> = {
  vipar:      { name: "VIPAR",      flag: "🌐", port: "Multiple Ports" },
  srilanka:   { name: "Sri Lanka",  flag: "🌴", port: "Colombo / CMNBO" },
  nigeria:    { name: "Nigeria",    flag: "🟢", port: "Apapa Lagos" },
  bangladesh: { name: "Bangladesh", flag: "🔴", port: "Chattogram / BDCGP" },
  triumph:    { name: "Triumph",    flag: "⚡", port: "United Kingdom" },
};

// Fixed 10-stage lifecycle — always shown regardless of DB rows
const LIFECYCLE: { name: string; color_hex: string }[] = [
  { name: "Planning",            color_hex: "3b82f6" },
  { name: "Booking Request",     color_hex: "06b6d4" },
  { name: "Booking",             color_hex: "8b5cf6" },
  { name: "Container Allocation",color_hex: "f59e0b" },
  { name: "SI Filing",           color_hex: "f97316" },
  { name: "Custom Clearance",    color_hex: "ef4444" },
  { name: "Gate Open",           color_hex: "ec4899" },
  { name: "BL Release",          color_hex: "10b981" },
  { name: "Billing",             color_hex: "6366f1" },
  { name: "Completed",           color_hex: "22c55e" },
];

// Stable empty defaults so memoized derivations don't recompute every render.
const NO_STATUSES: BajajStatus[] = [];
const NO_WORK_ORDERS: BajajWorkOrder[] = [];

/** Search debounce — typing doesn't stringify every row per keystroke. */
const SEARCH_DEBOUNCE_MS = 150;

type CardPosition = Pick<BajajWorkOrder, "status_id" | "column_order" | "status">;

interface WorkOrderBoardClientProps { slug: string; }

export function WorkOrderBoardClient({ slug }: WorkOrderBoardClientProps) {
  const router = useRouter();
  // Simple role model: admin/superadmin get full edit/move; everyone else is read-only.
  const { bajajUser } = useAuthStore();
  const isAdmin = bajajUser?.role === "admin" || bajajUser?.role === "superadmin";
  const [selectedId,    setSelectedId]    = useState<string | null>(null);
  const [filters,       setFilters]       = useState<WorkOrderFilters>({});
  const [searchInput,   setSearchInput]   = useState("");
  const [showViewPanel, setShowViewPanel] = useState(false);
  const [showFilters,   setShowFilters]   = useState(false);
  const [customFields,  setCustomFields]  = useState<string[]>([]);
  const [viewMode,      setViewMode]      = useState<ViewMode>("board");
  const [fCountry,      setFCountry]      = useState("");
  const [fAgent,        setFAgent]        = useState("");
  const [fVessel,       setFVessel]       = useState("");
  const [fHaz,          setFHaz]          = useState("");

  const qc = useQueryClient();
  const { data: dbStatusesData, isLoading: statusLoading } = useBajajStatuses(slug);
  const dbStatuses = dbStatusesData ?? NO_STATUSES;

  // Merge: exact match first, then substring, tracking used IDs to prevent duplicates
  const statuses = useMemo<BajajStatus[]>(() => {
    const usedDbIds = new Set<string>();
    return LIFECYCLE.map((stage, i) => {
      const stageLower = stage.name.toLowerCase();
      const match =
        dbStatuses.find((s) => !usedDbIds.has(s.id) && s.name.toLowerCase() === stageLower) ??
        dbStatuses.find((s) => !usedDbIds.has(s.id) && s.name.toLowerCase().includes(stageLower)) ??
        dbStatuses.find((s) => !usedDbIds.has(s.id) && stageLower.includes(s.name.toLowerCase()));
      if (match) usedDbIds.add(match.id);
      return match ?? {
        id: `__placeholder_${i}`,
        module_id: null,
        name: stage.name,
        color_hex: stage.color_hex,
        display_order: i,
      };
    });
  }, [dbStatuses]);
  const { data: boardConfig }  = useBajajBoardConfig(slug);

  // Global month filter — "all" shows every workbook month (cards get a badge).
  // The store starts on "all" until the month list resolves the default, so
  // hold the fetch until then — otherwise a cold load downloads every month's
  // work orders, discards them, and downloads again for the real default.
  const monthReady    = useMonthReady();
  const monthParam    = useSelectedMonthParam();
  const showMonthBadge = useMonthStore((s) => s.selectedMonth) === "all";
  const { data: workOrdersData, isLoading: woFetching, refetch } =
    useWorkOrders(slug, { ...filters, month: monthParam }, { enabled: monthReady });
  const workOrders = workOrdersData ?? NO_WORK_ORDERS;
  // A disabled query isn't "loading" in TanStack v5 — show the loader while the
  // month is still resolving instead of a flash of empty columns.
  const woLoading = woFetching || (!monthReady && !workOrdersData);

  const meta           = MODULE_META[slug] ?? { name: slug, flag: "🌐", port: "" };
  const cardFaceFields = customFields.length ? customFields : (boardConfig?.card_face_fields ?? ["wo", "brand", "variant", "port", "qty"]);
  const availableFields = useMemo(
    () => Array.from(new Set(workOrders.flatMap((wo) => Object.keys(wo.data ?? {})))),
    [workOrders],
  );

  // Debounced copy of the search box — the input itself stays instant.
  const [searchTerm, setSearchTerm] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setSearchTerm(searchInput), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [searchInput]);

  React.useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const raw = window.localStorage.getItem(`bajaj-card-fields-${slug}`);
      if (raw) { const p = JSON.parse(raw); if (Array.isArray(p) && p.length) setCustomFields(p); }
    } catch { /* ignore */ }
  }, [slug]);

  function toggleField(field: string) {
    setCustomFields((prev) => {
      const next = prev.includes(field) ? prev.filter((f) => f !== field) : prev.length < 5 ? [...prev, field] : prev;
      if (typeof window !== "undefined") window.localStorage.setItem(`bajaj-card-fields-${slug}`, JSON.stringify(next));
      return next;
    });
  }

  const { countryOpts, agentOpts, vesselOpts } = useMemo(() => {
    const distinctVals = (key: string) =>
      Array.from(new Set(workOrders.map((w) => String((w.data as Record<string, unknown>)?.[key] ?? "").trim()).filter(Boolean))).sort();
    return {
      countryOpts: distinctVals("country"),
      agentOpts:   distinctVals("agent"),
      vesselOpts:  distinctVals("vslname"),
    };
  }, [workOrders]);

  // Lower-cased row text for search — built once per data change, and only
  // while a search is active.
  const searching = searchTerm.trim() !== "";
  const searchIndex = useMemo(
    () => (searching ? new Map(workOrders.map((wo) => [wo.id, JSON.stringify(wo.data).toLowerCase()])) : null),
    [workOrders, searching],
  );

  const filteredOrders = useMemo(() => {
    const needle = searchTerm.toLowerCase();
    return workOrders.filter((wo) => {
      const d = wo.data as Record<string, unknown>;
      if (searchIndex && !(searchIndex.get(wo.id) ?? "").includes(needle)) return false;
      if (fCountry && String(d?.country ?? "") !== fCountry) return false;
      if (fAgent   && String(d?.agent ?? "")   !== fAgent)   return false;
      if (fVessel  && String(d?.vslname ?? "")  !== fVessel)  return false;
      if (fHaz) {
        const yes = ["YES", "TRUE", "1"].includes(String(d?.haz ?? "").toUpperCase());
        if (fHaz === "yes" && !yes) return false;
        if (fHaz === "no"  &&  yes) return false;
      }
      return true;
    });
  }, [workOrders, searchIndex, searchTerm, fCountry, fAgent, fVessel, fHaz]);

  // Latest drag per card — an older drag's rollback/re-apply must never undo a
  // newer drag of the same card.
  const dragSeq = useRef(new Map<string, number>());

  async function handleDrop(workOrderId: string, newStatusId: string, newOrder: number) {
    // Every cached list for this board (any month/filter) holds this card.
    const boardKey = ["bajaj", "work-orders", slug];
    const seq = (dragSeq.current.get(workOrderId) ?? 0) + 1;
    dragSeq.current.set(workOrderId, seq);
    const isLatest = () => dragSeq.current.get(workOrderId) === seq;

    const target = statuses.find((s) => s.id === newStatusId);
    const moved: CardPosition = { status_id: newStatusId, column_order: newOrder, status: target };
    const snapshot: { prev?: CardPosition } = {};

    const applyPosition = (pos: CardPosition, capturePrev: boolean) =>
      qc.setQueriesData<BajajWorkOrder[]>({ queryKey: boardKey }, (old) => {
        if (!Array.isArray(old)) return old;
        let hit = false;
        const next = old.map((wo) => {
          if (wo.id !== workOrderId) return wo;
          hit = true;
          if (capturePrev && !snapshot.prev) {
            snapshot.prev = { status_id: wo.status_id, column_order: wo.column_order, status: wo.status };
          }
          return { ...wo, ...pos };
        });
        return hit ? next : old;
      });

    const rollback = () => {
      if (snapshot.prev && isLatest()) applyPosition(snapshot.prev, false);
      // Re-run a board fetch the drop cancelled (see hadFetchInFlight below).
      if (hadFetchInFlight) qc.invalidateQueries({ queryKey: boardKey });
    };

    // Stop in-flight board fetches so a stale response can't overwrite the
    // optimistic move, then move the card immediately. Remember whether one was
    // running (e.g. right after a month switch, still showing placeholder cards)
    // — cancelling it reverts that query, so it must be re-run after the save.
    const hadFetchInFlight = qc.isFetching({ queryKey: boardKey }) > 0;
    await qc.cancelQueries({ queryKey: boardKey });
    applyPosition(moved, true);

    const patch = (force: boolean) =>
      fetch(`/api/bajaj/work-orders/${workOrderId}`, {
        method:  "PATCH",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify({ status_id: newStatusId, column_order: newOrder, ...(force ? { force: true } : {}) }),
      });

    try {
      // Admin manual moves are corrections — no move gates (the Google Sheet
      // drives regular card movement via the sync).
      let res = await patch(false);

      // Soft block (409 warnings / 422 requiresForce): confirm, then force.
      if (res.status === 409 || res.status === 422) {
        const json = await res.clone().json().catch(() => ({}));
        if (json.requiresForce === true) {
          const msgs: string[] = Array.isArray(json.warnings)
            ? json.warnings.map((w: { message: string }) => w.message)
            : (json.missing ?? []).map((m: string) => `• ${m}`);
          const confirmed = window.confirm(
            `⚠️ Business rule warning:\n\n${msgs.join("\n\n")}\n\nMove anyway?`
          );
          if (!confirmed) { rollback(); return; }
          res = await patch(true);
        }
      }

      if (!res.ok) {
        rollback();
        const json = await res.json().catch(() => ({}));
        window.alert(`Failed to move card: ${json.error ?? res.statusText}`);
        return;
      }

      // Saved. No full-board refetch: a background fetch that raced the PATCH
      // may have landed pre-move data, so re-assert the move (unless the card
      // was dragged again since). Mark board lists stale without refetching
      // and drop the single-WO cache so the detail page shows the new status.
      if (isLatest()) applyPosition(moved, false);
      qc.invalidateQueries({ queryKey: boardKey, refetchType: hadFetchInFlight ? "active" : "none" });
      qc.invalidateQueries({ queryKey: ["bajaj", "work-order", workOrderId] });
    } catch (e) {
      rollback();
      console.error("[handleDrop]", e);
    }
  }

  const hasActiveFilter = !!(searchInput || filters.dateFrom || filters.dateTo || fCountry || fAgent || fVessel || fHaz);
  const selectCls = "rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#1a1a1a] px-2 py-1.5 text-[12px] text-gray-700 dark:text-white/80 focus:border-amber-500 focus:outline-none max-w-[150px]";

  return (
    <div className="bajaj-board-bg flex h-full flex-col overflow-hidden" style={{ background: "var(--card-bg)" }}>

      {/* ── Top bar — breadcrumb + actions (Linear-style) ─────────── */}
      <div className="bajaj-topbar flex items-center justify-between gap-3 px-5 py-2.5 border-b flex-shrink-0" style={{ background: "var(--card-bg)", borderColor: "var(--border-color)" }}>

        {/* Breadcrumb + View toggle */}
        <div className="flex items-center gap-1.5 text-[13px] min-w-0">
          <span className="text-gray-400 dark:text-white/40 font-medium">{meta.flag} {meta.name}</span>
          <span className="text-gray-300 dark:text-white/30 select-none">/</span>
          {/* View toggle */}
          <div className="flex items-center gap-0.5 bg-gray-100 dark:bg-white/10 rounded-lg p-0.5">
            <button
              onClick={() => setViewMode("board")}
              className={cn(
                "flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[12px] font-medium transition-all",
                viewMode === "board"
                  ? "bg-white dark:bg-[#1a1a1a] text-gray-800 dark:text-white/90 shadow-sm"
                  : "text-gray-500 dark:text-white/50 hover:text-gray-700 dark:hover:text-white/80"
              )}
            >
              <LayoutGrid className="size-3.5" />
              Board
            </button>
            <button
              onClick={() => setViewMode("spreadsheet")}
              className={cn(
                "flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[12px] font-medium transition-all",
                viewMode === "spreadsheet"
                  ? "bg-white dark:bg-[#1a1a1a] text-gray-800 dark:text-white/90 shadow-sm"
                  : "text-gray-500 dark:text-white/50 hover:text-gray-700 dark:hover:text-white/80"
              )}
            >
              <Table2 className="size-3.5" />
              Spreadsheet
            </button>
          </div>
          <button className="ml-0.5 text-gray-300 dark:text-white/30 hover:text-amber-400 transition-colors">
            <Star className="size-3.5" />
          </button>
        </div>

        {/* Right actions */}
        <div className="flex items-center gap-1.5 flex-shrink-0">

          <MonthSelector />

          <ReminderBell />

          <button
            onClick={() => setShowFilters((v) => !v)}
            className={cn(
              "flex items-center gap-1.5 px-2 sm:px-2.5 py-1.5 rounded-lg text-[12px] font-medium border transition-colors",
              showFilters || hasActiveFilter
                ? "bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-500/30 text-amber-700 dark:text-amber-400"
                : "bg-white dark:bg-[#1a1a1a] border-gray-200 dark:border-white/10 text-gray-500 dark:text-white/50 hover:bg-gray-50 dark:hover:bg-white/5 hover:border-gray-300 dark:hover:border-white/20"
            )}
          >
            <SlidersHorizontal className="size-3.5" />
            <span className="hidden sm:inline">Filter</span>
            {hasActiveFilter && <span className="size-1.5 rounded-full bg-amber-500" />}
          </button>

          <button
            onClick={() => setShowViewPanel((v) => !v)}
            className={cn(
              "flex items-center gap-1.5 px-2 sm:px-2.5 py-1.5 rounded-lg text-[12px] font-medium border transition-colors",
              showViewPanel ? "bg-gray-100 dark:bg-white/10 border-gray-300 dark:border-white/20 text-gray-800 dark:text-white/90" : "bg-white dark:bg-[#1a1a1a] border-gray-200 dark:border-white/10 text-gray-500 dark:text-white/50 hover:bg-gray-50 dark:hover:bg-white/5 hover:border-gray-300 dark:hover:border-white/20"
            )}
          >
            <Eye className="size-3.5" />
            <span className="hidden sm:inline">View</span>
          </button>

          <button
            onClick={() => refetch()}
            className="size-[30px] flex items-center justify-center rounded-lg bg-white dark:bg-[#1a1a1a] border border-gray-200 dark:border-white/10 text-gray-400 dark:text-white/40 hover:text-gray-700 dark:hover:text-white/80 hover:border-gray-300 dark:hover:border-white/20 transition-colors"
            title="Refresh"
          >
            <RefreshCw className={cn("size-3.5", woLoading && "animate-spin")} />
          </button>
        </div>
      </div>

      {/* ── Filter bar ───────────────────────────────────────────────── */}
      {showFilters && (
        <div className="flex items-center flex-wrap gap-2.5 px-5 py-2 border-b border-gray-100 dark:border-white/[0.06] bg-gray-50 dark:bg-[#111] flex-shrink-0">
          <div className="relative">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 size-3.5 text-gray-400 dark:text-white/40 pointer-events-none" />
            <input
              type="text" placeholder="Search WO, vessel, port…"
              value={searchInput} onChange={(e) => setSearchInput(e.target.value)}
              className="rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#1a1a1a] pl-8 pr-3 py-1.5 text-[12px] text-gray-800 dark:text-white/90 placeholder-gray-400 dark:placeholder-white/30 focus:border-amber-500 focus:outline-none transition-colors w-52"
            />
          </div>

          <select value={fCountry} onChange={(e) => setFCountry(e.target.value)} className={selectCls} title="Country">
            <option value="">All countries</option>
            {countryOpts.map((o) => <option key={o} value={o}>{o}</option>)}
          </select>
          <select value={fAgent} onChange={(e) => setFAgent(e.target.value)} className={selectCls} title="Agent / CHA">
            <option value="">All agents</option>
            {agentOpts.map((o) => <option key={o} value={o}>{o}</option>)}
          </select>
          <select value={fVessel} onChange={(e) => setFVessel(e.target.value)} className={selectCls} title="Vessel">
            <option value="">All vessels</option>
            {vesselOpts.map((o) => <option key={o} value={o}>{o}</option>)}
          </select>
          <select value={fHaz} onChange={(e) => setFHaz(e.target.value)} className={selectCls} title="HAZ">
            <option value="">HAZ: any</option>
            <option value="yes">HAZ only</option>
            <option value="no">Non-HAZ</option>
          </select>

          <div className="flex items-center gap-1.5 text-[12px] text-gray-400 dark:text-white/40">
            <span>Stuffing date from</span>
            <input type="date" title="Stuffing date from" value={filters.dateFrom ?? ""} onChange={(e) => setFilters((f) => ({ ...f, dateFrom: e.target.value || undefined }))}
              className="rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#1a1a1a] px-2 py-1.5 text-[12px] text-gray-700 dark:text-white/80 focus:border-amber-500 focus:outline-none" />
            <span>to</span>
            <input type="date" title="Stuffing date to" value={filters.dateTo ?? ""} onChange={(e) => setFilters((f) => ({ ...f, dateTo: e.target.value || undefined }))}
              className="rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#1a1a1a] px-2 py-1.5 text-[12px] text-gray-700 dark:text-white/80 focus:border-amber-500 focus:outline-none" />
          </div>
          {hasActiveFilter && (
            <button onClick={() => { setSearchInput(""); setSearchTerm(""); setFilters({}); setFCountry(""); setFAgent(""); setFVessel(""); setFHaz(""); }} className="flex items-center gap-1 text-[11px] text-gray-400 dark:text-white/40 hover:text-amber-600 transition-colors">
              <X className="size-3" /> Clear
            </button>
          )}
          <span className="ml-auto text-[11px] text-gray-400 dark:text-white/40 tabular-nums">{filteredOrders.length} WO{filteredOrders.length !== 1 ? "s" : ""}</span>
        </div>
      )}

      {/* ── Field picker ─────────────────────────────────────────────── */}
      {showViewPanel && (
        <div className="px-5 py-3 border-b border-gray-100 dark:border-white/[0.06] bg-gray-50 dark:bg-[#111] flex-shrink-0">
          <div className="flex items-start gap-4 max-w-2xl">
            <div className="flex-1">
              <div className="flex items-center justify-between mb-2">
                <p className="text-[11px] font-semibold text-gray-500 dark:text-white/50 uppercase tracking-wider">Card fields <span className="text-gray-400 dark:text-white/30 normal-case font-normal">(up to 5)</span></p>
                <button onClick={() => { setCustomFields([]); if (typeof window !== "undefined") window.localStorage.removeItem(`bajaj-card-fields-${slug}`); }}
                  className="text-[11px] text-gray-400 dark:text-white/40 hover:text-amber-600 transition-colors">Reset</button>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {availableFields.length === 0
                  ? <span className="text-[12px] text-gray-400 dark:text-white/40">Load data first to see available fields.</span>
                  : availableFields.map((field) => {
                    const selected = cardFaceFields.includes(field);
                    return (
                      <button key={field} onClick={() => toggleField(field)}
                        className={cn("px-2 py-0.5 rounded-md text-[11px] font-medium border transition-colors",
                          selected ? "bg-amber-50 dark:bg-amber-900/20 text-amber-700 dark:text-amber-400 border-amber-200 dark:border-amber-500/30" : "bg-white dark:bg-white/5 text-gray-500 dark:text-white/50 border-gray-200 dark:border-white/10 hover:text-gray-700 dark:hover:text-white/80 hover:border-gray-300 dark:hover:border-white/20")}>
                        {field}
                      </button>
                    );
                  })}
              </div>
            </div>
            <button onClick={() => setShowViewPanel(false)} className="text-gray-400 dark:text-white/40 hover:text-gray-600 dark:hover:text-white/70 transition-colors mt-0.5"><X className="size-4" /></button>
          </div>
        </div>
      )}

      {/* ── Main content ─────────────────────────────────────────────── */}
      {!statusLoading && statuses.length === 0 && workOrders.length === 0 ? (
        <div className="flex flex-1 items-center justify-center flex-col gap-5 text-gray-400 dark:text-white/40">
          <RefreshCw className="size-10 text-gray-300 dark:text-white/30" />
          <div className="text-center">
            <p className="text-sm font-medium text-gray-600 dark:text-white/70">No work orders yet for {meta.name}</p>
            <p className="text-[13px] text-gray-400 dark:text-white/40 mt-1">Data syncs from the Google Sheet</p>
          </div>
          {isAdmin && (
            <Link href="/bajaj/admin?tab=sync"
              className="flex items-center gap-2 px-4 py-2.5 rounded-lg bg-amber-500 text-sm font-semibold text-white hover:bg-amber-600 transition-colors">
              <RefreshCw className="size-4" /> Open Data Sync
            </Link>
          )}
        </div>
      ) : viewMode === "board" ? (
        <div className="flex flex-1 overflow-hidden">
          <WorkOrderBoard
            slug={slug} statuses={statuses} workOrders={filteredOrders}
            cardFaceFields={cardFaceFields} isLight={true}
            isLoading={statusLoading || woLoading} selectedId={selectedId}
            isAdmin={isAdmin}
            showMonthBadge={showMonthBadge}
            onSelectCard={(id) => { setSelectedId(id); router.push(`/bajaj/work-orders/${id}`); }}
            onDrop={handleDrop}
          />
        </div>
      ) : (
        <div className="flex flex-1 overflow-hidden bg-white dark:bg-[#0d0d0d]">
          <WorkOrderSpreadsheet
            workOrders={filteredOrders}
            statuses={statuses}
            isLoading={statusLoading || woLoading}
          />
        </div>
      )}
    </div>
  );
}
