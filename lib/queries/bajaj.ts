"use client";

import { useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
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

export function useBajajModules() {
  return useQuery<BajajModule[]>({
    queryKey: ["bajaj", "modules"],
    queryFn:  () => apiFetch("/api/bajaj/modules"),
    staleTime: 60_000,
  });
}

// ─── Board Config ─────────────────────────────────────────────────────────────
// Components call useBajajBoardConfig(moduleSlug) — we map slug → module_id
// via a two-step fetch.

export function useBajajBoardConfig(moduleSlug: string) {
  return useQuery<BajajBoardConfig | null>({
    queryKey: ["bajaj", "board-config", moduleSlug],
    queryFn:  async () => {
      // fetch all modules to resolve slug → id
      const modules: BajajModule[] = await apiFetch("/api/bajaj/modules");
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
  updated_at: string | null;
  updated_by: string | null;
}

/** Server instances cache the flag for 5s (lib/bajaj/privacy.ts TTL_MS), so a
 * refetch right after a flip may still be served under the old flag — every
 * client resync is repeated once after this delay. */
export const PRIVACY_RESYNC_MS = 6_000;

export function usePrivacyMode() {
  return useQuery<BajajPrivacyConfig>({
    queryKey: ["bajaj", "privacy"],
    queryFn:  () => apiFetch("/api/bajaj/privacy"),
    staleTime: 30_000,
    refetchOnWindowFocus: true,
    // Poll so an open (visible) tab notices another admin's toggle within a
    // minute. TanStack pauses this while the tab is hidden.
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
    onMutate: async (enabled) => {
      await qc.cancelQueries({ queryKey: ["bajaj", "privacy"] });
      const prev = qc.getQueryData<BajajPrivacyConfig>(["bajaj", "privacy"]);
      qc.setQueryData<BajajPrivacyConfig>(["bajaj", "privacy"], {
        updated_at: prev?.updated_at ?? null,
        updated_by: prev?.updated_by ?? null,
        enabled,
      });
      return { prev };
    },
    onError: (_err, _enabled, ctx) => {
      if (ctx?.prev) qc.setQueryData(["bajaj", "privacy"], ctx.prev);
    },
    // Every cached work-order / search / export payload was built under the old
    // flag — refetch them all so masked (or unmasked) data replaces it. Other
    // server instances cache the flag for up to 5s, so the immediate refetch
    // may still be served under the old flag; refetch once more after that.
    onSettled: () => {
      setTimeout(() => { qc.invalidateQueries({ queryKey: ["bajaj"] }); }, PRIVACY_RESYNC_MS);
      return qc.invalidateQueries({ queryKey: ["bajaj"] });
    },
  });
}

// ─── Statuses ─────────────────────────────────────────────────────────────────
// Components pass module_id directly; also accept slug (for board client).

export function useBajajStatuses(moduleIdOrSlug?: string) {
  return useQuery<BajajStatus[]>({
    queryKey: ["bajaj", "statuses", moduleIdOrSlug],
    queryFn:  async () => {
      if (!moduleIdOrSlug) return apiFetch("/api/bajaj/statuses");
      // Try as module_id first (UUID pattern)
      const isUUID = /^[0-9a-f-]{36}$/i.test(moduleIdOrSlug);
      if (isUUID) {
        return apiFetch(`/api/bajaj/statuses?module_id=${moduleIdOrSlug}`);
      }
      // It's a slug — resolve to id first
      const modules: BajajModule[] = await apiFetch("/api/bajaj/modules");
      const mod = modules.find((m) => m.slug === moduleIdOrSlug);
      if (!mod) return [];
      return apiFetch(`/api/bajaj/statuses?module_id=${mod.id}`);
    },
    staleTime: 60_000,
  });
}

// ─── Work Orders ──────────────────────────────────────────────────────────────
// Return flat array (components don't handle pagination object).

export function useWorkOrders(moduleSlug: string, filters?: WorkOrderFilters) {
  return useQuery<BajajWorkOrder[]>({
    queryKey: ["bajaj", "work-orders", moduleSlug, filters],
    queryFn:  async () => {
      // Page through ALL work orders so a board with >200 rows never silently
      // drops cards. One request when the module has ≤200 WOs (the common case);
      // additional pages only when it actually exceeds the page size.
      const pageSize = 200;
      const all: BajajWorkOrder[] = [];
      let page = 1;
      // Hard ceiling guards against an unexpected loop (50 pages = 10k WOs).
      for (let i = 0; i < 50; i++) {
        const result: { data: BajajWorkOrder[]; total?: number } = await apiFetch(
          `/api/bajaj/work-orders${buildQS({
            module:     moduleSlug,
            statusId:   filters?.statusId,
            search:     filters?.search,
            dateFrom:   filters?.dateFrom,
            dateTo:     filters?.dateTo,
            month:      filters?.month,
            page,
            pageSize,
          })}`
        );
        all.push(...result.data);
        const total = result.total ?? all.length;
        if (result.data.length < pageSize || all.length >= total) break;
        page++;
      }
      return all;
    },
    staleTime: 30_000,
  });
}

export function useWorkOrder(id: string | null) {
  return useQuery<BajajWorkOrder>({
    queryKey: ["bajaj", "work-order", id],
    enabled:  !!id,
    queryFn:  () => apiFetch(`/api/bajaj/work-orders/${id}`),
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
