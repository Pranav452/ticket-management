-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 011: Privacy-mode guard (bajaj_work_orders + app_config + bajaj_reminders)
-- ─────────────────────────────────────────────────────────────────────────────
--
--   !!! NOT APPLIED AUTOMATICALLY !!!
--   Nothing in this repo runs migrations. Paste this whole file into the
--   Supabase SQL editor and run it by hand. It is idempotent — safe to re-run.
--
-- Context: "Privacy mode" (Settings → Security, stored in
-- app_config."bajaj_privacy_mode") makes every API response / server page show
-- the work-order identity fields (wo, brand, variant …) as "****". Masking is
-- done server-side only, in the routes that build browser responses
-- (lib/bajaj/privacy-mask.ts). This migration adds two database-level backstops:
--
--   PART A — trigger that refuses to persist a mask token ("****", "*", …) into
--            any identity key of bajaj_work_orders.data. If a masked value ever
--            round-trips back through a save/sync/rollback path, the write fails
--            loudly instead of silently destroying the real WO number.
--            Always safe: no legitimate WO / brand / variant is all-asterisks.
--
--   PART B — RLS hardening. Today any approved user can SELECT/INSERT/UPDATE
--            bajaj_work_orders directly with the public anon key + their own
--            session JWT, which bypasses the server-side masking entirely. The
--            app never touches this table from the browser (every read/write
--            goes through API routes using createAdminClient() = service role,
--            which bypasses RLS), so the approved-user policies are replaced by
--            a single admin-only policy. app_config gets RLS with NO policies so
--            no browser client can read or flip the privacy flag, sheet sources,
--            bookings or version snapshots directly. bajaj_reminders gets the
--            same admin-only treatment as bajaj_work_orders: reminders are
--            stored with the REAL card title (work_order_summary / message —
--            the cron emails them later, possibly after privacy is turned off)
--            and are only masked when an API route serializes them, so the
--            RESET_fresh_schema.sql approved-user policies ("read reminders",
--            "write reminders") would leak real WO numbers. The app only reads
--            and writes reminders via /api/bajaj/reminders*, /api/bajaj/notify
--            and /api/cron/bajaj-reminders, all on the service role.
--
-- ── How to apply ─────────────────────────────────────────────────────────────
--   1. (Optional) pre-check — rows that ALREADY hold a mask token. The trigger
--      only blocks new writes / changes, so existing rows keep working, but you
--      will want to repair these from the Google Sheet or a version snapshot:
--
--        SELECT id, module_id, k AS key, data->>k AS value
--        FROM bajaj_work_orders,
--             unnest(ARRAY['wo','WO','veh','veh_category',
--                          'brand','Brand','variant','Variant',
--                          'po_no','lc_no']) AS k
--        WHERE data->>k ~ '^[[:space:]]*\*+[[:space:]]*$';
--
--   2. Run this file in the Supabase SQL editor (runs as postgres).
--   3. Check the NOTICE output — it lists every policy that was dropped.
--   4. Smoke test the app: board, spreadsheet, detail page, import, sheet sync,
--      archive, live map, reminders (create / list / done / delete / "Send
--      now") and the reminders cron. All of them go through the service role
--      and must be unaffected.
--
-- ── How to roll back ─────────────────────────────────────────────────────────
--   PART A:
--     DROP TRIGGER IF EXISTS bajaj_work_orders_block_mask ON public.bajaj_work_orders;
--     DROP FUNCTION IF EXISTS public.bajaj_block_masked_values();
--
--   PART B (restores the original 002_bajaj_schema.sql policies):
--     DROP POLICY IF EXISTS "bajaj_work_orders_admin_all" ON public.bajaj_work_orders;
--     CREATE POLICY "bajaj_work_orders_select" ON public.bajaj_work_orders FOR SELECT USING (is_bajaj_approved());
--     CREATE POLICY "bajaj_work_orders_update" ON public.bajaj_work_orders FOR UPDATE USING (is_bajaj_approved());
--     CREATE POLICY "bajaj_work_orders_insert" ON public.bajaj_work_orders FOR INSERT WITH CHECK (is_bajaj_approved());
--     CREATE POLICY "bajaj_work_orders_admin"  ON public.bajaj_work_orders USING (is_bajaj_admin());
--     ALTER TABLE public.app_config DISABLE ROW LEVEL SECURITY;
--   PART B, reminders (restores the RESET_fresh_schema.sql policies — the only
--   migration that defines any for bajaj_reminders):
--     DROP POLICY IF EXISTS "bajaj_reminders_admin_all" ON public.bajaj_reminders;
--     CREATE POLICY "read reminders"  ON public.bajaj_reminders FOR SELECT USING (is_bajaj_approved() OR is_bajaj_admin());
--     CREATE POLICY "write reminders" ON public.bajaj_reminders FOR ALL    USING (is_bajaj_approved() OR is_bajaj_admin());
--   (If the NOTICE output in step 3 listed other policy names — e.g. the
--    RESET_fresh_schema.sql ones for bajaj_work_orders, or ad-hoc Studio
--    policies — recreate those instead.)
-- ─────────────────────────────────────────────────────────────────────────────


-- ═════════════════════════════════════════════════════════════════════════════
-- PART A — never persist a mask token into a work-order identity field
-- ═════════════════════════════════════════════════════════════════════════════
-- Keys must stay in sync with MASKED_KEYS in lib/bajaj/privacy-mask.ts.
-- The regex mirrors isMaskToken(): an all-asterisk string, surrounding
-- whitespace ignored. Blank / missing values are never blocked.
-- UPDATEs are only rejected when the key's value actually CHANGES to a mask
-- token, so a row that somehow already holds "****" can still be edited
-- (e.g. a status move) and repaired, rather than becoming un-updatable.

CREATE OR REPLACE FUNCTION public.bajaj_block_masked_values()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  k text;
  v text;
BEGIN
  IF NEW.data IS NULL OR jsonb_typeof(NEW.data) <> 'object' THEN
    RETURN NEW;
  END IF;

  FOREACH k IN ARRAY ARRAY['wo', 'WO', 'veh', 'veh_category',
                           'brand', 'Brand', 'variant', 'Variant',
                           'po_no', 'lc_no']
  LOOP
    v := NEW.data ->> k;
    CONTINUE WHEN v IS NULL OR v !~ '^[[:space:]]*\*+[[:space:]]*$';

    -- Nested IF (not OR) so OLD is never evaluated on INSERT.
    IF TG_OP = 'INSERT' THEN
      NULL;  -- always reject below
    ELSIF (OLD.data ->> k) IS NOT DISTINCT FROM v THEN
      CONTINUE;  -- unchanged pre-existing value — let the rest of the update through
    END IF;

    RAISE EXCEPTION 'privacy mask "%" cannot be saved into bajaj_work_orders.data->>%', v, k
      USING ERRCODE = 'check_violation',
            DETAIL  = format('%s on work order %s', TG_OP, COALESCE(NEW.id::text, '(new)')),
            HINT    = 'A privacy-mode (masked) value reached a write path. Write the real value; masking must only happen in browser responses.';
  END LOOP;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS bajaj_work_orders_block_mask ON public.bajaj_work_orders;
CREATE TRIGGER bajaj_work_orders_block_mask
  BEFORE INSERT OR UPDATE ON public.bajaj_work_orders
  FOR EACH ROW EXECUTE FUNCTION public.bajaj_block_masked_values();


-- ═════════════════════════════════════════════════════════════════════════════
-- PART B — RLS hardening (recommended)
-- ═════════════════════════════════════════════════════════════════════════════
-- Service role (createAdminClient(), scripts/_sb.mjs, cron routes) bypasses
-- RLS, so none of this changes app behaviour. It only closes the direct
-- anon-key + user-JWT path from the browser / PostgREST.
--
-- Admin helper: reuses the existing is_bajaj_admin() (SECURITY DEFINER,
-- latest definition in 010_fix_admin_rls.sql: owner email OR an approved
-- bajaj_users row with role admin/superadmin). Not redefined here.

-- ── B1. bajaj_work_orders: admin-only ────────────────────────────────────────
ALTER TABLE public.bajaj_work_orders ENABLE ROW LEVEL SECURITY;

-- Drop EVERY existing policy on the table, whatever it is called. Live DBs may
-- carry the 002_bajaj_schema.sql names ("bajaj_work_orders_select/_update/
-- _insert/_admin"), the RESET_fresh_schema.sql names ("read/insert/update/
-- delete work_orders") or ad-hoc ones added in Studio; any of them left behind
-- would keep the approved-user read path open (permissive policies are OR-ed).
DO $$
DECLARE
  p record;
BEGIN
  FOR p IN
    SELECT policyname
    FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'bajaj_work_orders'
  LOOP
    RAISE NOTICE 'bajaj_work_orders: dropping policy "%"', p.policyname;
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.bajaj_work_orders', p.policyname);
  END LOOP;
END;
$$;

DROP POLICY IF EXISTS "bajaj_work_orders_admin_all" ON public.bajaj_work_orders;
CREATE POLICY "bajaj_work_orders_admin_all" ON public.bajaj_work_orders
  FOR ALL
  USING (is_bajaj_admin())
  WITH CHECK (is_bajaj_admin());

-- ── B2. app_config: RLS on, no policies (service role only) ─────────────────
-- Holds the privacy flag, sheet sources, bookings, rate card and version
-- snapshots (full board copies — including real WO numbers). Every app read
-- and write is server-side via the service role. handle_new_user() reads
-- dev_email from here but is SECURITY DEFINER (owned by postgres, the table
-- owner), so it is unaffected. ENABLE is a no-op if RLS is already on.
ALTER TABLE public.app_config ENABLE ROW LEVEL SECURITY;

-- "No policies" = deny all for anon/authenticated. Drop any that exist
-- (e.g. a read policy added in Studio), listing them in the NOTICE output.
DO $$
DECLARE
  p record;
BEGIN
  FOR p IN
    SELECT policyname
    FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'app_config'
  LOOP
    RAISE NOTICE 'app_config: dropping policy "%"', p.policyname;
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.app_config', p.policyname);
  END LOOP;
END;
$$;

-- ── B3. bajaj_reminders: admin-only ──────────────────────────────────────────
-- Stored reminders keep the REAL card title (work_order_summary, message) so
-- the cron can email it later; privacy masking happens only when
-- /api/bajaj/reminders serializes them. Every app read/write is service role.
-- Guarded with to_regclass so the file still runs on a DB that never created
-- the table (it only exists via RESET_fresh_schema.sql / the MSSQL setup).
DO $$
DECLARE
  p record;
BEGIN
  IF to_regclass('public.bajaj_reminders') IS NULL THEN
    RAISE NOTICE 'bajaj_reminders: table not found — skipping';
    RETURN;
  END IF;

  EXECUTE 'ALTER TABLE public.bajaj_reminders ENABLE ROW LEVEL SECURITY';

  -- Drop EVERY existing policy (RESET_fresh_schema.sql "read reminders" /
  -- "write reminders", or ad-hoc Studio ones) — permissive policies are OR-ed,
  -- so any leftover approved-user policy would keep the direct read path open.
  FOR p IN
    SELECT policyname
    FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'bajaj_reminders'
  LOOP
    RAISE NOTICE 'bajaj_reminders: dropping policy "%"', p.policyname;
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.bajaj_reminders', p.policyname);
  END LOOP;

  EXECUTE 'DROP POLICY IF EXISTS "read reminders" ON public.bajaj_reminders';
  EXECUTE 'DROP POLICY IF EXISTS "write reminders" ON public.bajaj_reminders';
  EXECUTE 'DROP POLICY IF EXISTS "bajaj_reminders_admin_all" ON public.bajaj_reminders';
  EXECUTE 'CREATE POLICY "bajaj_reminders_admin_all" ON public.bajaj_reminders
             FOR ALL
             USING (is_bajaj_admin())
             WITH CHECK (is_bajaj_admin())';
END;
$$;

-- ── Verify (optional) ────────────────────────────────────────────────────────
--   SELECT relname, relrowsecurity FROM pg_class
--   WHERE relname IN ('bajaj_work_orders', 'app_config',
--                     'bajaj_reminders');                            -- all true
--   SELECT tablename, policyname, cmd FROM pg_policies
--   WHERE tablename IN ('bajaj_work_orders', 'app_config',
--                       'bajaj_reminders');                          -- 2 rows:
--     bajaj_work_orders_admin_all, bajaj_reminders_admin_all
--   SELECT tgname FROM pg_trigger
--   WHERE tgrelid = 'public.bajaj_work_orders'::regclass AND NOT tgisinternal;
