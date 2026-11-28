"use client";

import { useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient, replaceEqualDeep } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { announceConfigSync } from "@/lib/bajaj/privacy-channel";
import { useAuthStore } from "@/lib/stores/auth-store";
import type {
  BajajModule,
  BajajStatus,
  BajajBoardConfig,
  BajajWorkOrder,
  BajajComment,
  BajajUser,
  BajajAuditLog,
  BajajAnalytics,
  WorkOrderFilters,
  BajajReminder,
  BajajUserRole,
} from "@/lib/types/bajaj";

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function apiFetch<T>(url: string, opts?: RequestInit): Promise<T> {
  const res = await fetch(url, opts);
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText);
    throw new Error(`[${res.status}] ${text}`);
  }
  return res.json() as Promise<T>;
}

function buildQS(params: Record<string, string | number | undefined | null>): string {
  const sp = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => {
    if (v != null && v !== "") sp.set(k, String(v));
  });
  const s = sp.toString();
  return s ? `?${s}` : "";
}

// ─── Modules ──────────────────────────────────────────────────────────────────

const MODULES_KEY = ["bajaj", "modules"] as const;
const MODULES_STALE_MS = 60_000;
const fetchModules = () => apiFetch<BajajModule[]>("/api/bajaj/modules");

/** Modules from the shared ["bajaj","modules"] cache — one request per board
 * visit no matter how many hooks need slug → id (in-flight fetches dedupe). */
function ensureModules(qc: QueryClient): Promise<BajajModule[]> {
  return qc.ensureQueryData({ queryKey: MODULES_KEY, queryFn: fetchModules, staleTime: MODULES_STALE_MS });
}

export function useBajajModules() {
  return useQuery<BajajModule[]>({
    queryKey: MODULES_KEY,
    queryFn:  fetchModules,
    staleTime: MODULES_STALE_MS,
  });
}

// ─── Board Config ─────────────────────────────────────────────────────────────
// Components call useBajajBoardConfig(moduleSlug) — we map slug → module_id
// via the cached modules list.

export function useBajajBoardConfig(moduleSlug: string) {
  const qc = useQueryClient();
  return useQuery<BajajBoardConfig | null>({
    queryKey: ["bajaj", "board-config", moduleSlug],
    queryFn:  async () => {
      const modules = await ensureModules(qc);
      const mod = modules.find((m) => m.slug === moduleSlug);
      if (!mod) return null;
      return apiFetch<BajajBoardConfig>(
        `/api/bajaj/board-config${buildQS({ module_id: mod.id })}`
      );
    },
    staleTime: 60_000,
  });
}

export function useUpdateBajajBoardConfig() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { moduleId: string; cardFaceFields: string[]; uniqueKeyField: string | null }) =>
      apiFetch("/api/bajaj/board-config", {
        method:  "PATCH",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify({
          module_id:        vars.moduleId,
          card_face_fields: vars.cardFaceFields,
          unique_key_field: vars.uniqueKeyField,
        }),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["bajaj", "board-config"] }),
  });
}

// ─── Privacy mode ─────────────────────────────────────────────────────────────
// Global admin toggle (Settings → Security). Masking itself is server-side; the
// client only uses the flag for the banner and to keep inline edits locked.

export interface BajajPrivacyConfig {
  enabled: boolean;
  /** Admin-only — non-admins receive just { enabled }. */
  updated_at?: string | null;
  updated_by?: string | null;
}

/** Server instances cache the flag for 1s (lib/bajaj/privacy.ts TTL_MS), so a
 * refetch right after a flip may still be served under the old flag — every
 * client resync is repeated once after this delay. Must stay above TTL_MS. */
export const PRIVACY_RESYNC_MS = 1_500;

/** Query families whose payloads carry masked fields — the only ones a privacy
 * flip needs to refetch (modules, statuses, board config, users… are unaffected).
 * Any family whose name contains "work-order" is included automatically (e.g.
 * the home page's "recently-updated-work-orders"), so a new work-order screen
 * can't silently drop out of the resync. */
const PRIVACY_SENSITIVE = new Set([
  "audit-logs", "analytics", "reminders", "search", "validation",
]);

function isPrivacySensitiveKey(key: readonly unknown[]): boolean {
  if (key[0] !== "bajaj") return false;
  const family = String(key[1]);
  return family.includes("work-order") || PRIVACY_SENSITIVE.has(family);
}

/**
 * After a privacy flip: refetch the privacy-sensitive queries on screen, and DROP
 * the off-screen ones — their data was shaped under the old flag, and keeping it
 * would flash it on a later visit (Back to a board) or seed a card's detail page
 * with it. Dropped queries simply load fresh when next used.
 */
export function invalidatePrivacySensitive(qc: ReturnType<typeof useQueryClient>) {
  qc.removeQueries({
    predicate: (q) => isPrivacySensitiveKey(q.queryKey) && q.getObserversCount() === 0,
  });
  return qc.invalidateQueries({ predicate: (q) => isPrivacySensitiveKey(q.queryKey) });
}

function stampOf(c: BajajPrivacyConfig | undefined): number {
  return c?.updated_at ? Date.parse(c.updated_at) : NaN;
}

/** Never let an older flag (a GET that left before a save landed) replace a
 * newer one. Only comparable when both sides carry updated_at (admins). */
function keepNewerPrivacy(oldData: unknown, newData: unknown): unknown {
  const oldT = stampOf(oldData as BajajPrivacyConfig | undefined);
  const newT = stampOf(newData as BajajPrivacyConfig | undefined);
  if (!Number.isNaN(oldT) && !Number.isNaN(newT) && newT < oldT) return oldData;
  return replaceEqualDeep(oldData, newData);
}

export function usePrivacyMode(opts?: { enabled?: boolean }) {
  // Only an approved Bajaj user can read the flag (others get 403) — gate here
  // so no caller (settings, detail, export, bookings…) polls for anyone else.
  const hasBajajUser = useAuthStore((s) => !!s.bajajUser);
  return useQuery<BajajPrivacyConfig>({
    queryKey: ["bajaj", "privacy"],
    queryFn:  () => apiFetch("/api/bajaj/privacy"),
    enabled:  (opts?.enabled ?? true) && hasBajajUser,
    structuralSharing: keepNewerPrivacy,
    staleTime: 10_000,
    refetchOnWindowFocus: true,
    // Fallback only — a toggle normally arrives instantly over the realtime
    // channel (lib/bajaj/privacy-channel.ts). TanStack pauses this while hidden.
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
    // Non-Bajaj users (e.g. on /chats) get 403 — don't hammer the endpoint.
    retry: false,
  });
}

/**
 * For screens that load with plain fetch() + useState (not TanStack, so the
 * ["bajaj"] invalidation never reaches them). Returns a counter that bumps when
 * the flag changes after its first successful load — and once more after
 * PRIVACY_RESYNC_MS for the server cache. Starts at 0 and does not change when
 * the flag first resolves, so adding it to effect deps costs no extra fetch.
 */
export function usePrivacyEpoch(): number {
  const enabled = usePrivacyMode().data?.enabled;

  // Track flips during render (React's "adjust state on prop change" pattern)
  // rather than in an effect, so the bump lands in the same commit.
  const [track, setTrack] = useState<{ prev: boolean | undefined; flips: number }>({ prev: undefined, flips: 0 });
  if (enabled !== undefined && enabled !== track.prev) {
    setTrack({ prev: enabled, flips: track.prev === undefined ? track.flips : track.flips + 1 });
  }

  const [late, setLate] = useState(0);
  useEffect(() => {
    if (track.flips === 0) return;
    const t = setTimeout(() => setLate((n) => n + 1), PRIVACY_RESYNC_MS);
    return () => clearTimeout(t);
  }, [track.flips]);

  return track.flips + late;
}

export function useUpdatePrivacyMode() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (enabled: boolean) =>
      apiFetch<BajajPrivacyConfig>("/api/bajaj/privacy", {
        method:  "PUT",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify({ enabled }),
      }),
    // No optimistic write to the shared flag: flipping it before the server has
    // saved made the sync hook refetch work orders under the OLD flag (the
    // "didn't refresh" bug). The switch shows the pending value via
    // mutation.variables instead. Cancel any in-flight flag GET so it can't land
    // after (and overwrite) the confirmed value below.
    onMutate: () => qc.cancelQueries({ queryKey: ["bajaj", "privacy"] }),
    // Once the server confirms, store its value — usePrivacySync (app-layout)
    // sees the change and refetches in this tab — and ping every other open
    // tab/device to do the same right now.
    onSuccess: (saved) => {
      qc.setQueryData<BajajPrivacyConfig>(["bajaj", "privacy"], saved);
      announceConfigSync();
    },
  });
}

// ─── Statuses ─────────────────────────────────────────────────────────────────
// Components pass module_id directly; also accept slug (for board client).

export function useBajajStatuses(moduleIdOrSlug?: string) {
  const qc = useQueryClient();
  return useQuery<BajajStatus[]>({
    queryKey: ["bajaj", "statuses", moduleIdOrSlug],
    queryFn:  async () => {
      if (!moduleIdOrSlug) return apiFetch("/api/bajaj/statuses");
      // Try as module_id first (UUID pattern)
      const isUUID = /^[0-9a-f-]{36}$/i.test(moduleIdOrSlug);
      if (isUUID) {
        return apiFetch(`/api/bajaj/statuses?module_id=${moduleIdOrSlug}`);
      }
      // It's a slug — resolve to id via the cached modules list
      const modules = await ensureModules(qc);
      const mod = modules.find((m) => m.slug === moduleIdOrSlug);
      if (!mod) return [];
      return apiFetch(`/api/bajaj/statuses?module_id=${mod.id}`);
    },
    staleTime: 60_000,
  });
}

// ─── Work Orders ──────────────────────────────────────────────────────────────
// Return flat array (components don't handle pagination object).

const WO_PAGE_SIZE = 200;
/** Hard ceiling (50 pages = 10k WOs) guards against an unexpected total. */
const WO_MAX_PAGES = 50;

type WorkOrderPage = { data: BajajWorkOrder[]; total?: number | null };

export function useWorkOrders(
  moduleSlug: string,
  filters?: WorkOrderFilters,
  opts?: { enabled?: boolean },
) {
  return useQuery<BajajWorkOrder[]>({
    queryKey: ["bajaj", "work-orders", moduleSlug, filters],
    enabled:  opts?.enabled ?? true,
    queryFn:  async ({ signal }) => {
      // Fetch ALL work orders so a board with >200 rows never silently drops
      // cards. Page 1 carries the COUNT; the remaining pages (if any) then go
      // out in parallel with count=none so the server skips re-counting.
      const fetchPage = (page: number, count?: "none") =>
        apiFetch<WorkOrderPage>(
          `/api/bajaj/work-orders${buildQS({
            module:   moduleSlug,
            statusId: filters?.statusId,
            search:   filters?.search,
            dateFrom: filters?.dateFrom,
            dateTo:   filters?.dateTo,
            month:    filters?.month,
            page,
            pageSize: WO_PAGE_SIZE,
            count,
          })}`,
          { signal },
        );

      const first = await fetchPage(1);
      const pages: BajajWorkOrder[][] = [first.data];

      if (first.data.length >= WO_PAGE_SIZE) {
        if (typeof first.total === "number") {
          const last = Math.min(WO_MAX_PAGES, Math.ceil(first.total / WO_PAGE_SIZE));
          const rest = await Promise.all(
            Array.from({ length: Math.max(0, last - 1) }, (_, i) => fetchPage(i + 2, "none")),
          );
          rest.forEach((r) => pages.push(r.data));
        } else {
          // No total reported — fall back to walking pages until a short one.
          for (let page = 2; page <= WO_MAX_PAGES; page++) {
            const r = await fetchPage(page, "none");
            pages.push(r.data);
            if (r.data.length < WO_PAGE_SIZE) break;
          }
        }
      }

      // Rows can shift between page reads (offset paging) — drop duplicates so
      // a card never renders twice.
      const seen = new Set<string>();
      return pages.flat().filter((wo) => (seen.has(wo.id) ? false : (seen.add(wo.id), true)));
    },
    // Month / filter switches on the same board keep showing the previous
    // cards until the new set arrives (no empty flash); a different board
    // starts clean so another module's cards never appear.
    placeholderData: (prev, prevQuery) =>
      prevQuery?.queryKey[2] === moduleSlug ? prev : undefined,
    staleTime: 30_000,
  });
}

/** The freshest cached board list row for `id`, so opening a card renders at once. */
function findCachedWorkOrder(qc: QueryClient, id: string) {
  let best: { wo: BajajWorkOrder; at: number } | undefined;
  for (const q of qc.getQueryCache().findAll({ queryKey: ["bajaj", "work-orders"] })) {
    // An invalidated list (e.g. right after a privacy flip) holds data shaped
    // under the old flag — never seed a detail page from it.
    if (q.state.isInvalidated) continue;
    const list = q.state.data as BajajWorkOrder[] | undefined;
    if (!Array.isArray(list) || (best && q.state.dataUpdatedAt <= best.at)) continue;
    const wo = list.find((w) => w.id === id);
    if (wo) best = { wo, at: q.state.dataUpdatedAt };
  }
  return best;
}

export function useWorkOrder(id: string | null) {
  const qc = useQueryClient();
  return useQuery<BajajWorkOrder>({
    queryKey: ["bajaj", "work-order", id],
    enabled:  !!id,
    queryFn:  ({ signal }) => apiFetch(`/api/bajaj/work-orders/${id}`, { signal }),
    // Seeded from the board list; stamped with the list's fetch time so the
    // normal staleness rules still refetch the full record in the background.
    initialData:          () => (id ? findCachedWorkOrder(qc, id)?.wo : undefined),
    initialDataUpdatedAt: () => (id ? findCachedWorkOrder(qc, id)?.at : undefined),
  });
}

// Components call: mutate({ id, updates: { status_id, column_order, ... } })
export function useUpdateWorkOrder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, updates, force, baseUpdatedAt }: {
      id:      string;
      updates: Partial<BajajWorkOrder> & { status_id?: string | null; column_order?: number; assigned_to?: string | null };
      force?:  boolean;
      baseUpdatedAt?: string;
    }) => {
      const payload: Record<string, unknown> = { ...updates };
      if (force) payload.force = true;
      if (baseUpdatedAt) payload.baseUpdatedAt = baseUpdatedAt;

      const res = await fetch(`/api/bajaj/work-orders/${id}`, {
        method:  "PATCH",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify(payload),
      });

      // 409 = container/vessel soft block OR an optimistic-lock conflict
      if (res.status === 409) {
        const json = await res.json();
        // Optimistic-lock conflict: someone else changed the row. Refresh and stop.
        if (json.conflict) {
          qc.invalidateQueries({ queryKey: ["bajaj", "work-orders"] });
          qc.invalidateQueries({ queryKey: ["bajaj", "work-order"] });
          window.alert("⚠️ This work order was just changed by someone else. Your view has been refreshed — please re-apply your edit.");
          throw new Error("Work order changed elsewhere");
        }
        const msgs: string[] = (json.warnings ?? []).map((w: { message: string }) => w.message);
        const confirmed = window.confirm(
          `⚠️ Business rule warning:\n\n${msgs.join("\n\n")}\n\nOverride and save anyway?`
        );
        if (!confirmed) throw new Error("Cancelled by user");
        const retry = await fetch(`/api/bajaj/work-orders/${id}`, {
          method:  "PATCH",
          headers: { "Content-Type": "application/json" },
          body:    JSON.stringify({ ...updates, force: true }),
        });
        if (!retry.ok) throw new Error(await retry.text());
        return retry.json();
      }

      // 422 = required-field or billing prereq block
      if (res.status === 422) {
        const json = await res.json();
        const missing: string[] = json.missing ?? [];
        const canForce: boolean = json.requiresForce === true;

        if (canForce) {
          const confirmed = window.confirm(
            `⚠️ Missing required fields:\n\n• ${missing.join("\n• ")}\n\nMove anyway?`
          );
          if (!confirmed) throw new Error("Cancelled by user");
          const retry = await fetch(`/api/bajaj/work-orders/${id}`, {
            method:  "PATCH",
            headers: { "Content-Type": "application/json" },
            body:    JSON.stringify({ ...updates, force: true }),
          });
          if (!retry.ok) throw new Error(await retry.text());
          return retry.json();
        } else {
          // Hard block — no override (billing prereqs, HAZ isolation)
          const detail = missing.length ? `\n\nMissing / conflicting: ${missing.join(", ")}` : "";
          window.alert(`🚫 ${json.error}${detail}`);
          throw new Error(json.error);
        }
      }

      if (!res.ok) throw new Error(await res.text());
      const result = await res.json();

      // Surface auto-move feedback (LINKS invoice auto-complete)
      if (result.autoMovedTo) window.alert(`✅ Card auto-progressed to next stage based on a workflow rule.`);

      return result;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["bajaj", "work-orders"] });
      qc.invalidateQueries({ queryKey: ["bajaj", "work-order"] });
    },
  });
}

// ─── Comments ─────────────────────────────────────────────────────────────────
// Components pass workOrderId (camelCase string)

export function useBajajComments(workOrderId: string | null) {
  return useQuery<BajajComment[]>({
    queryKey: ["bajaj", "comments", workOrderId],
    enabled:  !!workOrderId,
    queryFn:  () => apiFetch(`/api/bajaj/comments?work_order_id=${workOrderId}`),
  });
}

// Components call: mutate({ workOrderId, authorId, authorEmail, authorName, content })
// authorId is treated as email (profile id = email in this system)
export function useAddBajajComment() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: {
      workOrderId:  string;
      authorId?:    string | null;   // legacy — treated as email
      authorEmail?: string | null;
      authorName?:  string | null;
      content:      string;
    }) =>
      apiFetch<BajajComment>("/api/bajaj/comments", {
        method:  "POST",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify({
          work_order_id: payload.workOrderId,
          author_email:  payload.authorEmail ?? payload.authorId ?? "unknown",
          author_name:   payload.authorName,
          content:       payload.content,
        }),
      }),
    onSuccess: (_data, vars) => {
      qc.invalidateQueries({ queryKey: ["bajaj", "comments", vars.workOrderId] });
    },
  });
}

// ─── Users ────────────────────────────────────────────────────────────────────

export function useBajajUsers() {
  return useQuery<BajajUser[]>({
    queryKey: ["bajaj", "users"],
    queryFn:  () => apiFetch("/api/bajaj/users"),
  });
}

// Components call: mutate({ bajajUserId, adminId })
export function useApproveBajajUser() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ bajajUserId, adminId }: { bajajUserId: string; adminId?: string }) =>
      apiFetch(`/api/bajaj/users/${bajajUserId}`, {
        method:  "PATCH",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify({ action: "approve", approved_by: adminId }),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["bajaj", "users"] }),
  });
}

export function useRejectBajajUser() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ bajajUserId, adminId }: { bajajUserId: string; adminId?: string }) =>
      apiFetch(`/api/bajaj/users/${bajajUserId}`, {
        method:  "PATCH",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify({ action: "reject", approved_by: adminId }),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["bajaj", "users"] }),
  });
}

// ─── Audit Logs ───────────────────────────────────────────────────────────────
// Components call: useBajajAuditLogs({ actorEmail, action, limit })

export function useBajajAuditLogs(params?: { actorEmail?: string; action?: string; limit?: number; targetId?: string } | number) {
  const resolved = typeof params === "number"
    ? { limit: params }
    : (params ?? {});

  return useQuery<BajajAuditLog[]>({
    queryKey: ["bajaj", "audit-logs", resolved],
    queryFn:  () =>
      apiFetch(
        `/api/bajaj/audit-logs${buildQS({
          limit:       resolved.limit ?? 50,
          actor_email: (resolved as { actorEmail?: string }).actorEmail,
          action:      (resolved as { action?: string }).action,
          target_id:   (resolved as { targetId?: string }).targetId,
        })}`
      ),
  });
}

// ─── Analytics ────────────────────────────────────────────────────────────────

export function useBajajAnalytics(moduleSlug?: string, month?: string) {
  return useQuery<BajajAnalytics>({
    queryKey: ["bajaj", "analytics", moduleSlug, month],
    queryFn:  () => apiFetch(`/api/bajaj/analytics${buildQS({ module: moduleSlug, month })}`),
    staleTime: 60_000,
  });
}

// ─── Reminders ────────────────────────────────────────────────────────────────

export function useBajajReminders(params?: { work_order_id?: string; module_id?: string }) {
  return useQuery<BajajReminder[]>({
    queryKey: ["bajaj", "reminders", params],
    queryFn:  () => apiFetch(`/api/bajaj/reminders${buildQS(params ?? {})}`),
  });
}

// Components call with camelCase: { workOrderId, moduleId, workOrderSummary, daysOffset, recipients, message, createdBy, due_at }
export function useCreateBajajReminder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: {
      workOrderId?:       string;
      work_order_id?:     string;
      moduleId?:          string;
      module_id?:         string;
      workOrderSummary?:  string;
      work_order_summary?:string;
      daysOffset?:        number;
      days_offset?:       number;
      recipients?:        string[];
      message?:           string;
      createdBy?:         string | null;
      created_by?:        string | null;
      due_at?:            string;
    }) =>
      apiFetch<BajajReminder>("/api/bajaj/reminders", {
        method:  "POST",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify({
          work_order_id:      payload.work_order_id  ?? payload.workOrderId,
          module_id:          payload.module_id       ?? payload.moduleId,
          work_order_summary: payload.work_order_summary ?? payload.workOrderSummary ?? "",
          days_offset:        payload.days_offset     ?? payload.daysOffset    ?? 0,
          recipients:         payload.recipients      ?? [],
          message:            payload.message         ?? "",
          created_by:         payload.created_by      ?? payload.createdBy     ?? null,
          due_at:             payload.due_at           ?? new Date(Date.now() + (payload.daysOffset ?? payload.days_offset ?? 0) * 86400_000).toISOString(),
        }),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["bajaj", "reminders"] }),
  });
}

// ─── User Roles ───────────────────────────────────────────────────────────────

export function useUpdateUserRole() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ userId, role }: { userId: string; role: string }) =>
      apiFetch(`/api/bajaj/users/${userId}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "set_role", role }),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["bajaj", "users"] }),
  });
}

export function useUpdateBajajUserRole() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ userId, role }: { userId: string; role: BajajUserRole }) =>
      apiFetch(`/api/bajaj/users/${userId}`, {
        method:  "PATCH",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify({ role }),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["bajaj", "users"] }),
  });
}

// Components call: mutate({ id, updates: { status, sent_at, ... } })
export function useUpdateBajajReminder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, updates }: { id: string; updates: Partial<BajajReminder> }) =>
      apiFetch(`/api/bajaj/reminders/${id}`, {
        method:  "PATCH",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify(updates),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["bajaj", "reminders"] }),
  });
}

// NOTE: the column-assignment / column-request / column-required-fields /
// auto-progression / role-permission hooks were removed — the Google Sheet is
// the single source of truth and permissions are simple roles (admin edits,
// everyone else read-only).
