/**
 * Privacy mode — real vs masked work-order card titles (server only).
 *
 * While privacy mode is on the browser only ever sees "****" for the WO number,
 * brand and variant, so any text it builds from a card title (reminder
 * summaries, default "<reason> — <title>" messages, Email Notify subjects)
 * arrives here masked. Reminders are STORED with real values (the cron emails
 * them later) and staff emails carry real values, so the server puts the real
 * title back — the browser never relays values it was not shown.
 *
 * Used by POST /api/bajaj/reminders and POST /api/bajaj/notify. Never call this
 * from shared lib/bajaj read helpers — it is for request/response handling only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { isMaskToken, MASK, maskWorkOrderData } from "@/lib/bajaj/privacy-mask";

export interface WorkOrderTitles {
  /** Title a normal card shows, e.g. "Pulsar · NS200" or "WO 5471067". */
  real: string;
  /** Title the same card shows with privacy on, e.g. "****" or "WO ****". */
  masked: string;
  /** Real WO number when the row has one — "WO ****" is put back as "WO <no>". */
  wo: string | null;
}

/**
 * Card title — mirrors components/bajaj/WorkOrderDetailPage.tsx exactly:
 * "Brand · Variant", collapsed to a single "****" when every part is masked,
 * else "WO <no>" (falling back to the row id).
 */
export function cardTitle(data: unknown, workOrderId: string): string {
  const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const wo         = String(d.wo ?? workOrderId);
  const brand      = d.veh          ? String(d.veh)          : (d.brand   ? String(d.brand)   : "");
  const variant    = d.veh_category ? String(d.veh_category) : (d.variant ? String(d.variant) : "");
  const titleParts = [brand, variant].filter(Boolean);
  return (titleParts.length > 0 && titleParts.every(isMaskToken) ? MASK : titleParts.join(" · ")) || `WO ${wo}`;
}

/**
 * The work order's real card title plus the title a privacy-masked card shows.
 * Null when the row can't be read.
 */
export async function workOrderTitles(
  sb: SupabaseClient,
  workOrderId: string,
): Promise<WorkOrderTitles | null> {
  const { data, error } = await sb
    .from("bajaj_work_orders").select("data").eq("id", workOrderId).maybeSingle();
  if (error || !data) return null;
  const d = (data.data ?? {}) as Record<string, unknown>;
  const rawWo = d.wo != null ? String(d.wo).trim() : "";
  return {
    real:   cardTitle(d, workOrderId),
    masked: cardTitle(maskWorkOrderData(d), workOrderId),
    wo:     rawWo && !isMaskToken(rawWo) ? rawWo : null,
  };
}

/** True when `v` is a string carrying the mask (or is an all-asterisk token). */
export function hasMask(v: unknown): v is string {
  return typeof v === "string" && (v.includes(MASK) || isMaskToken(v));
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Put real values back into text built from a masked card. One left-to-right
 * pass, longest shape first: the exact masked title, "**** · ****", "WO ****"
 * (→ "WO <real no>" when known, else the real title) and any remaining bare
 * "****" (→ the real title). A single pass means inserted real text is never
 * re-scanned.
 *
 * `wholeIfMasked` (for title-like fields such as a summary): if anything
 * mask-like is still left afterwards (e.g. a lone "***"), the whole text
 * becomes the real title.
 */
export function unmaskText(
  text: string,
  titles: Pick<WorkOrderTitles, "real" | "masked"> & { wo?: string | null },
  wholeIfMasked: boolean,
): string {
  if (!text) return text;
  const woReal = titles.wo ? `WO ${titles.wo}` : titles.real;
  const shapes = new Map<string, string>();
  // Literal shapes; all-asterisk ones are covered by the generic run below.
  if (titles.masked && !isMaskToken(titles.masked)) shapes.set(titles.masked, titles.real);
  shapes.set(`${MASK} · ${MASK}`, titles.real);
  if (!shapes.has(`WO ${MASK}`)) shapes.set(`WO ${MASK}`, woReal);
  const literals = [...shapes.keys()].sort((a, b) => b.length - a.length);
  const re = new RegExp([...literals.map(escapeRe), "\\*{4,}"].join("|"), "g");

  let out = text.replace(re, (m) => shapes.get(m) ?? titles.real);
  if (wholeIfMasked && (out.includes(MASK) || isMaskToken(out))) out = titles.real;
  return out;
}
