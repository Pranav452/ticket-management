import { redirect } from "next/navigation";
import { cookies } from "next/headers";
import { createServerClient } from "@supabase/ssr";
import { createAdminClient } from "@/lib/supabase/admin";
import { getArchived } from "@/lib/bajaj/archive";
import { isPrivacyModeOn, MASK, maskWorkOrderData } from "@/lib/bajaj/privacy";
import { ArchiveClient } from "@/components/bajaj/ArchiveClient";

export const dynamic = "force-dynamic";
export const metadata = { title: "Archive — Bajaj Logistics" };

export default async function BajajArchivePage() {
  const cookieStore = await cookies();
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { cookies: { getAll: () => cookieStore.getAll(), setAll: () => {} } }
  );

  const { data: { user } } = await supabase.auth.getUser();
  if (!user?.email) redirect("/login");

  const { data: bajajUser } = await supabase
    .from("bajaj_users")
    .select("status")
    .eq("email", user.email)
    .maybeSingle();

  if (!bajajUser || bajajUser.status !== "approved") redirect("/bajaj/home");

  // One admin client for both reads; the privacy flag runs alongside the fetch.
  const sb = createAdminClient();
  const [rows, privacy] = await Promise.all([getArchived(sb), isPrivacyModeOn(sb)]);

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
