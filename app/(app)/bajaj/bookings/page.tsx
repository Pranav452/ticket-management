import { redirect } from "next/navigation";
import {
  FALLBACK_ADMIN_EMAIL, getBajajUserRow, getCurrentUserEmail,
} from "@/lib/bajaj/permissions";
import { BajajBookingsClient } from "@/components/bajaj/BajajBookingsClient";

export const dynamic = "force-dynamic";
export const metadata = { title: "Bookings & Rates — Bajaj Logistics" };

export default async function BajajBookingsPage() {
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
      <BajajBookingsClient />
    </div>
  );
}
