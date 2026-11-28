import { Suspense } from "react";
import { redirect } from "next/navigation";
import { AdminPanel } from "@/components/bajaj/AdminPanel";
import { missingSheetSyncEnv } from "@/lib/bajaj/google-sheets";
import { sheetSyncEnabled } from "@/lib/bajaj/sheet-sources";
import {
  FALLBACK_ADMIN_EMAIL, getBajajUserRow, getCurrentUserEmail, isAdminRole,
} from "@/lib/bajaj/permissions";

export const dynamic = "force-dynamic";
export const metadata = { title: "Admin — Bajaj Logistics" };

/** Approved admin/superadmin (or the hardcoded fallback owner). */
async function isApprovedAdmin(email: string): Promise<boolean> {
  if (email.toLowerCase() === FALLBACK_ADMIN_EMAIL) return true;
  const row = await getBajajUserRow(email);
  return !!row && row.status === "approved" && isAdminRole(row.role);
}

export default async function BajajAdminPage() {
  /* ── Server-side role guard ─────────────────────────────────────────────── */
  // JWT verified locally (getClaims, no Auth round trip) + the cached
  // bajaj_users row — was getUser() (network) followed by a DB read.
  const email = await getCurrentUserEmail();
  if (!email) redirect("/login");

  // The sync flag (env check + cached sources config, never rejects) is only
  // a boolean for the panel — start it alongside the role check.
  const syncEnabledP = sheetSyncEnabled();

  // Redirect viewers, operators, unapproved users, and anyone not in the DB
  if (!(await isApprovedAdmin(email))) redirect("/bajaj/home");

  const syncEnabled = await syncEnabledP;

  return (
    <div className="flex flex-col h-full overflow-hidden" style={{ background: "var(--main-bg)" }}>
      <div className="flex items-center gap-3 px-6 py-4 border-b flex-shrink-0" style={{ background: "var(--card-bg)", borderColor: "var(--border-color)" }}>
        <div className="flex size-7 items-center justify-center rounded-md bg-amber-50 dark:bg-amber-500/10">
          <span className="text-sm">🛡</span>
        </div>
        <div>
          <h1 className="text-[15px] font-semibold text-gray-900 dark:text-white leading-none">Admin</h1>
          <p className="text-[11px] text-gray-400 dark:text-white/40 leading-none mt-0.5">User access · Sheet sources · Sync &amp; versions · Audit log</p>
        </div>
      </div>
      <div className="flex-1 overflow-y-auto">
        <Suspense>
          <AdminPanel sheetSync={{ enabled: syncEnabled, missingEnv: missingSheetSyncEnv() }} />
        </Suspense>
      </div>
    </div>
  );
}
