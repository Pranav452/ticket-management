/**
 * Privacy mode — masking helpers. Pure and client-safe (no server imports), so
 * API routes, server pages and client components share one definition.
 *
 * When an admin turns privacy mode on (Settings → Security), every user sees the
 * work-order number, brand and variant as "****". Masking happens ONLY where a
 * response is built for the browser — never inside shared DB-read helpers:
 * sheet-sync, versions (snapshot/rollback), archive, repair and workflow all
 * read real rows and write them back, so a masked read there would persist
 * "****" into the table.
 */

export const MASK = "****";

/**
 * jsonb keys that identify a work order on screen. On-screen "Brand" is `veh`
 * and "Variant" is `veh_category` (WorkOrderSpreadsheet); cards read
 * `brand`/`variant` (the import copies veh into variant). Capitalised keys are
 * legacy spellings still read by WorkOrderCard.
 */
export const MASKED_KEYS: readonly string[] = [
  "wo", "WO", "veh", "veh_category", "brand", "Brand", "variant", "Variant",
  // PO / LC numbers identify the customer order and its letter of credit.
  "po_no", "lc_no",
];

const MASKED_SET: ReadonlySet<string> = new Set(MASKED_KEYS);

export function isMaskedKey(key: string): boolean {
  return MASKED_SET.has(key);
}

/** "****" or any all-asterisk string — a value that came out of a masked view. */
export function isMaskToken(v: unknown): boolean {
  return typeof v === "string" && /^\*+$/.test(v.trim());
}

function hasValue(v: unknown): boolean {
  return v != null && String(v).trim() !== "";
}

/**
 * Free-text keys that may quote a WO number or vehicle ("WO 5471067 delayed",
 * "Pulsar 150 short-shipped"). The sheet sync writes "remark" (import-map.mjs
 * maps "Remarks"/"Remark 1" onto it); "remarks"/"remark_1" are legacy spellings
 * that may still sit in older rows.
 */
export const FREE_TEXT_KEYS: readonly string[] = ["remark", "remarks", "remark_1"];

const FREE_TEXT_SET: ReadonlySet<string> = new Set(FREE_TEXT_KEYS);

export function isFreeTextKey(key: string): boolean {
  return FREE_TEXT_SET.has(key);
}

/**
 * Masked copy of a work-order `data` object. Blank values stay blank so an empty
 * field doesn't suddenly look filled; non-identifying keys (category, port,
 * vessel, container…) are untouched. Free-text remark fields are scrubbed with
 * scrubWoText against this row's own real identity values (wo, veh, brand,
 * variant…), so a remark quoting the WO number or vehicle shows "****" there.
 */
export function maskWorkOrderData<T>(data: T): T {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  const src = data as Record<string, unknown>;
  const out: Record<string, unknown> = { ...src };

  // Real identity values of this row — collected before masking. Longest first
  // so "Pulsar 150 NS" is replaced whole before "Pulsar 150" can split it.
  const known = [...new Set(
    MASKED_KEYS
      .map((k) => src[k])
      .filter((v) => hasValue(v) && typeof v !== "object")
      .map((v) => String(v).trim()),
  )].sort((a, b) => b.length - a.length);

  for (const k of MASKED_KEYS) {
    if (hasValue(out[k])) out[k] = MASK;
  }
  for (const k of FREE_TEXT_KEYS) {
    const v = out[k];
    if (typeof v === "string" && hasValue(v)) out[k] = scrubWoText(v, known);
  }
  return out as T;
}

/**
 * Recursively masks MASKED_KEYS — plus `extraKeys` (e.g. "wo_ref", "woA",
 * "work_orders") — anywhere inside a JSON value. For audit-log old/new values
 * and admin diagnostics. Scalars under a masked key become MASK; arrays of
 * scalars become arrays of MASK; nested objects are walked.
 */
export function deepMask(value: unknown, extraKeys: readonly string[] = []): unknown {
  const keys: ReadonlySet<string> = extraKeys.length
    ? new Set([...MASKED_KEYS, ...extraKeys])
    : MASKED_SET;

  const maskLeaf = (v: unknown): unknown => (hasValue(v) ? MASK : v);

  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== "object") return v;
    const out: Record<string, unknown> = {};
    for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
      if (!keys.has(k)) { out[k] = walk(child); continue; }
      if (Array.isArray(child)) {
        out[k] = child.map((c) => (c && typeof c === "object" ? walk(c) : maskLeaf(c)));
      } else if (child && typeof child === "object") {
        out[k] = walk(child);
      } else {
        out[k] = maskLeaf(child);
      }
    }
    return out;
  };

  return walk(value);
}

/** "WO 5471067", "WO#123", "(WO: 5327994/L1)" — WO numbers always start with a digit. */
const WO_REF_RE = /\bWO\b[\s#:.\-]*\d[A-Za-z0-9/_\-]*/gi;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Scrubs WO references out of free text (rule warnings, HAZ block reasons, sync
 * diagnostics): "WO 5471067" → "WO ****", plus every occurrence of an
 * explicitly known WO number (`knownWos`, e.g. collected from a result set).
 */
export function scrubWoText(text: string, knownWos: Iterable<string> = []): string {
  if (!text) return text;
  let out = text.replace(WO_REF_RE, `WO ${MASK}`);
  for (const raw of knownWos) {
    const wo = String(raw ?? "").trim();
    if (wo.length < 3 || isMaskToken(wo)) continue;
    out = out.replace(new RegExp(escapeRe(wo), "gi"), MASK);
  }
  return out;
}
