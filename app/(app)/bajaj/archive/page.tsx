import { redirect } from "next/navigation";
import { createAdminClient } from "@/lib/supabase/admin";
import { getArchived } from "@/lib/bajaj/archive";
import { isPrivacyModeOn, MASK, maskWorkOrderData } from "@/lib/bajaj/privacy";
import {
  FALLBACK_ADMIN_EMAIL, getBajajUserRow, getCurrentUserEmail,
} from "@/lib/bajaj/permissions";
import { ArchiveClient } from "@/components/bajaj/ArchiveClient";

export const dynamic = "force-dynamic";
export const metadata = { title: "Archive — Bajaj Logistics" };

async function isApproved(email: string): Promise<boolean> {
  if (email.toLowerCase() === FALLBACK_ADMIN_EMAIL) return true;
  const row = await getBajajUserRow(email);
  return !!row && row.status === "approved";
}

export default async function BajajArchivePage() {
  // JWT verified locally (getClaims, no Auth round trip). Only a signed-in
  // user gets past this line, so the data load can safely start now and
  // overlap the (cached) approval check — nothing is rendered until it passes.
  const email = await getCurrentUserEmail();
  if (!email) redirect("/login");

  // One admin client for both reads; the privacy flag runs alongside the fetch.
  const sb = createAdminClient();
  const dataP = Promise.all([getArchived(sb), isPrivacyModeOn(sb)]);
  dataP.catch(() => {}); // re-awaited below; never an unhandled rejection on redirect

  if (!(await isApproved(email))) redirect("/bajaj/home");

  const [rows, privacy] = await dataP;

  // Privacy mode: mask at the props boundary only — getArchived() is shared
  // with restore paths that must keep seeing the real values.
  const viewRows = privacy
    ? rows.map((r) => ({ ...r, wo: r.wo ? MASK : r.wo, data: maskWorkOrderData(r.data) }))
    : rows;

  return (
    <div className="flex flex-col h-full overflow-hidden">
      <ArchiveClient rows={viewRows} />
    </div>
  );
}
