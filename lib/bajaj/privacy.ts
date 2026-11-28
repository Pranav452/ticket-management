/**
 * Privacy mode flag (server only).
 *
 * Stored globally in app_config."bajaj_privacy_mode" as
 *   { enabled, updated_at, updated_by }
 * and toggled by an admin from Settings → Security. Read on the hot path of
 * every work-order response, so it sits behind a short per-instance cache
 * (globalThis — survives dev recompiles, same pattern as the Google token in
 * lib/bajaj/google-sheets.ts). On Vercel each instance keeps its own copy, so a
 * toggle reaches other instances within TTL_MS (1s — kept short so a flip is
 * effectively instant everywhere).
 *
 * Masking helpers live in lib/bajaj/privacy-mask.ts (client-safe) and are
 * re-exported here so routes import one module.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { createAdminClient } from "@/lib/supabase/admin";

export * from "@/lib/bajaj/privacy-mask";

export const PRIVACY_KEY = "bajaj_privacy_mode";
// Short on purpose: a toggle must reach every instance almost at once. The read
// is a single-row PK lookup that routes run in parallel with their main query,
// so a 1s TTL just dedupes bursts. Clients resync after PRIVACY_RESYNC_MS (1.5s).
const TTL_MS = 1_000;

export interface PrivacyConfig {
  enabled: boolean;
  updated_at: string | null;
  updated_by: string | null;
}

const OFF: PrivacyConfig = { enabled: false, updated_at: null, updated_by: null };
/** Returned (never cached) when the flag can't be read and nothing is cached. */
const FAIL_CLOSED: PrivacyConfig = { enabled: true, updated_at: null, updated_by: null };

type Cached = { cfg: PrivacyConfig; staleAt: number };
const g = globalThis as typeof globalThis & { __bajajPrivacyMode?: Cached };

async function readConfig(sb: SupabaseClient): Promise<PrivacyConfig> {
  const { data, error } = await sb
    .from("app_config").select("value").eq("key", PRIVACY_KEY).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data?.value) return OFF;
  try {
    const p = JSON.parse(data.value) as Partial<PrivacyConfig>;
    return {
      enabled:    p.enabled === true,
      updated_at: typeof p.updated_at === "string" ? p.updated_at : null,
      updated_by: typeof p.updated_by === "string" ? p.updated_by : null,
    };
  } catch {
    return OFF; // corrupt stored value — treat as off
  }
}

/**
 * Current config. `fresh` skips the cache (the settings GET). On a DB error the
 * last known value wins, so a transient failure never silently unmasks. With no
 * cached value (cold start) it fails CLOSED — reports privacy ON — and does not
 * cache that, so the next request retries the read and recovers the real flag.
 */
export async function getPrivacyConfig(
  sb?: SupabaseClient, opts: { fresh?: boolean } = {},
): Promise<PrivacyConfig> {
  const now = Date.now();
  const hit = g.__bajajPrivacyMode;
  if (!opts.fresh && hit && hit.staleAt > now) return hit.cfg;
  try {
    const cfg = await readConfig(sb ?? createAdminClient());
    g.__bajajPrivacyMode = { cfg, staleAt: now + TTL_MS };
    return cfg;
  } catch (err) {
    if (hit) {
      console.error("[privacy] read failed — using last known value", err);
      return hit.cfg;
    }
    console.error("[privacy] read failed with no cached value — failing closed (masked)", err);
    return FAIL_CLOSED;
  }
}

/** True when work-order identity fields must be masked in responses. */
export async function isPrivacyModeOn(sb?: SupabaseClient): Promise<boolean> {
  return (await getPrivacyConfig(sb)).enabled;
}

/** Persist the flag and refresh this instance's cache immediately. */
export async function savePrivacyMode(
  sb: SupabaseClient, enabled: boolean, actorEmail: string,
): Promise<PrivacyConfig> {
  const cfg: PrivacyConfig = {
    enabled, updated_at: new Date().toISOString(), updated_by: actorEmail,
  };
  const { error } = await sb
    .from("app_config")
    .upsert({ key: PRIVACY_KEY, value: JSON.stringify(cfg) }, { onConflict: "key" });
  if (error) throw new Error(`Privacy mode save failed: ${error.message}`);
  g.__bajajPrivacyMode = { cfg, staleAt: Date.now() + TTL_MS };
  return cfg;
}
