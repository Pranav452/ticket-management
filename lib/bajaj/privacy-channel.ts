/**
 * Instant cross-tab / cross-device sync for the privacy flag (client only).
 *
 * Two transports, same neutral ping:
 *  - a Supabase Realtime BROADCAST channel (other devices) — no table, no RLS,
 *    no DDL;
 *  - a same-origin window BroadcastChannel (other tabs in this browser), so
 *    tabs still sync while Realtime is down.
 * When an admin's toggle is saved, that tab pings both; every other open tab
 * re-reads the flag at once instead of waiting for its poll/focus refetch.
 * After a Realtime reconnect, listeners are also told to re-read — a ping sent
 * during the outage would otherwise be lost.
 *
 * Names and payload are deliberately neutral ("bajaj-cfg" / "sync", empty
 * payload): privacy mode never announces itself, not even on the wire. The
 * channel is public, so the listener fan-out is throttled (≤ 1 per second) —
 * spamming it can't turn into a refetch storm.
 */

import type { RealtimeChannel } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/client";

const TOPIC = "bajaj-cfg";
const EVENT = "sync";
const THROTTLE_MS = 1_000;

interface SyncState {
  channel:    RealtimeChannel | null;
  local:      BroadcastChannel | null;
  listeners:  Set<() => void>;
  subscribed: number;          // SUBSCRIBED callbacks seen (≥2 ⇒ reconnects)
  lastFire:   number;
  timer:      ReturnType<typeof setTimeout> | null;
}

// Kept on globalThis so an HMR re-evaluation reuses the live channel + listener
// set instead of binding a second handler (realtime-js hands back the existing
// channel for the same topic, so re-binding would double every ping).
const KEY = "__bajajCfgSync" as const;
type G = typeof globalThis & { [KEY]?: SyncState };

function state(): SyncState {
  const g = globalThis as G;
  return (g[KEY] ??= {
    channel: null, local: null, listeners: new Set(), subscribed: 0, lastFire: 0, timer: null,
  });
}

/** Leading + trailing throttle: fire now if idle, else once at the window's end. */
function fanOut(): void {
  const s = state();
  if (s.timer) return;                       // a trailing run is already queued
  const wait = s.lastFire + THROTTLE_MS - Date.now();
  const run = () => {
    s.timer = null;
    s.lastFire = Date.now();
    s.listeners.forEach((fn) => { try { fn(); } catch { /* one bad listener can't block others */ } });
  };
  if (wait <= 0) run();
  else s.timer = setTimeout(run, wait);
}

/** One shared, lazily-joined pair of transports for the app's lifetime. */
function ensureChannel(): SyncState {
  const s = state();
  if (typeof window === "undefined") return s;

  if (!s.local && typeof BroadcastChannel !== "undefined") {
    try {
      s.local = new BroadcastChannel(TOPIC);
      s.local.onmessage = () => fanOut();
    } catch { /* unsupported / blocked — Realtime alone still works */ }
  }

  const client = createClient();
  // Re-create if someone removed our channel (e.g. removeAllChannels on logout).
  if (s.channel && !client.getChannels().includes(s.channel)) {
    s.channel = null;
    s.subscribed = 0;
  }
  if (!s.channel) {
    s.channel = client.channel(TOPIC);
    s.channel
      .on("broadcast", { event: EVENT }, () => fanOut())
      .subscribe((status) => {
        if (status !== "SUBSCRIBED") return;
        // First join is the normal start; every later one is a rejoin after an
        // outage — catch up on anything announced while we were disconnected.
        if (++s.subscribed > 1) fanOut();
      });
  }
  return s;
}

/** Run `fn` whenever another tab/device announces a config change. Returns unsubscribe. */
export function onConfigSync(fn: () => void): () => void {
  const s = ensureChannel();
  s.listeners.add(fn);
  return () => { s.listeners.delete(fn); };
}

/** Tell every other open tab/device to re-read the config now (fire-and-forget). */
export function announceConfigSync(): void {
  const s = ensureChannel();
  try { s.local?.postMessage({}); } catch { /* best effort */ }
  s.channel
    ?.send({ type: "broadcast", event: EVENT, payload: {} })
    .catch(() => { /* best effort — the poll/focus refetch still catches it */ });
}
