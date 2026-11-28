import { redirect } from "next/navigation";
import {
  FALLBACK_ADMIN_EMAIL, getBajajUserRow, getCurrentUserEmail,
} from "@/lib/bajaj/permissions";
import { BajajExportClient } from "@/components/bajaj/BajajExportClient";

export const dynamic = "force-dynamic";
export const metadata = { title: "Export — Bajaj Logistics" };

export default async function BajajExportPage() {
  // JWT verified locally (getClaims, no Auth round trip) + the cached
  // bajaj_users row — was getUser() (network) followed by a DB read.
  const email = await getCurrentUserEmail();
  if (!email) redirect("/login");

  if (email.toLowerCase() !== FALLBACK_ADMIN_EMAIL) {
    const bajajUser = await getBajajUserRow(email);
    if (!bajajUser || bajajUser.status !== "approved") redirect("/bajaj/home");
  }

  return (
    <div className="flex flex-col h-full overflow-hidden">
      <BajajExportClient />
    </div>
  );
}
