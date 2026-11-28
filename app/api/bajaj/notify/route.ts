import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { requireApprovedUser } from "@/lib/bajaj/guards";
import { escapeHtml, sendNotifyEmail } from "@/lib/email/notify";
import { hasMask, unmaskText, workOrderTitles } from "@/lib/bajaj/privacy-titles";
import { isPrivacyModeOn } from "@/lib/bajaj/privacy";

/** Stored recipients may be a jsonb array or a JSON string (same parse as reminders/route.ts). */
function parseRecipients(raw: unknown): string[] {
  if (!raw) return [];
  let list: unknown = raw;
  if (!Array.isArray(list)) {
    try { list = JSON.parse(String(raw)); } catch { return []; }
  }
  return Array.isArray(list) ? list.map((r) => String(r ?? "").trim().toLowerCase()) : [];
}

/**
 * Same owner-or-admin rule as canModifyReminder (reminders/[id]), widened to the
 * reminder's recipients — they are already meant to receive its text.
 */
function canSendReminder(
  reminder: { created_by?: string | null; recipients?: unknown },
  email: string,
  isAdmin: boolean,
): boolean {
  if (isAdmin) return true;
  const me = email.trim().toLowerCase();
  if (!me) return false;
  if (String(reminder.created_by ?? "").trim().toLowerCase() === me) return true;
  return parseRecipients(reminder.recipients).includes(me);
}

// POST /api/bajaj/notify
// Body: { to: string, subject?: string, workOrderId: string, workOrderSummary: string, message: string, senderName: string, reminderId?: string }
//
// Privacy mode — the browser never relays real values it wasn't shown:
//   - reminderId: the reminder's STORED summary/message (always real) are used;
//     any summary/message/subject text from the client is ignored. While the
//     mode is on only the reminder's creator, a recipient, or an admin may send
//     it (else 403).
//   - otherwise, while the mode is on: for ADMINS, masked card-title shapes in
//     summary/subject/message are swapped for the work order's real title; a
//     non-admin's email goes out as they saw it (masked), so this route can't be
//     used to pull identity the screen is hiding. With the mode off nothing is
//     rewritten — a "****" in the text is something the user typed.
// Recipients ("to") always come from the client.
export async function POST(req: NextRequest) {
  // Only approved Bajaj users may send notifications through the shared sender.
  const auth = await requireApprovedUser();
  if (auth instanceof NextResponse) return auth;

  const body = await req.json();
  const { to, reminderId } = body;
  let { workOrderId, workOrderSummary, message } = body;
  let subjectIn: unknown = body.subject;

  if (reminderId) {
    const sb = createAdminClient();
    const [{ data: reminder, error }, privacyOn] = await Promise.all([
      sb
        .from("bajaj_reminders")
        .select("id, work_order_id, work_order_summary, message, created_by, recipients")
        .eq("id", String(reminderId))
        .maybeSingle(),
      isPrivacyModeOn(sb),
    ]);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    if (!reminder) return NextResponse.json({ error: "Reminder not found" }, { status: 404 });
    // The stored text is REAL even while privacy mode is on — then only the
    // reminder's creator, one of its recipients, or an admin may have it emailed
    // out. With the mode off everyone already sees that text, so no change.
    if (privacyOn && !canSendReminder(reminder, auth.email, auth.isAdmin))
      return NextResponse.json({ error: "Not allowed to send this reminder" }, { status: 403 });
    workOrderId      = reminder.work_order_id ?? workOrderId;
    workOrderSummary = reminder.work_order_summary ?? "";
    message          = reminder.message ?? "";
    subjectIn        = `Reminder — ${workOrderSummary}`;
  }

  if (!to || !message) {
    return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
  }

  // Masked text from a privacy-masked card — admins get the real title put back.
  // Skipped for reminders (their stored text is authoritative), with the mode
  // off, and for non-admins. No DB read when nothing is masked.
  if (
    !reminderId &&
    (hasMask(workOrderSummary) || hasMask(subjectIn) || hasMask(message)) &&
    auth.isAdmin &&
    (await isPrivacyModeOn())
  ) {
    const titles = workOrderId ? await workOrderTitles(createAdminClient(), String(workOrderId)) : null;
    if (titles) {
      if (typeof workOrderSummary === "string") workOrderSummary = unmaskText(workOrderSummary, titles, true);
      if (typeof subjectIn === "string")        subjectIn        = unmaskText(subjectIn, titles, false);
      if (typeof message === "string")          message          = unmaskText(message, titles, false);
    }
    if (hasMask(workOrderSummary) || hasMask(subjectIn) || hasMask(message)) {
      return NextResponse.json(
        { error: "Could not resolve the masked work-order details for this email." },
        { status: 422 },
      );
    }
  }

  // Sender identity comes from the session, not the body.
  const senderName = auth.email;

  const subject = (subjectIn as string | undefined) ?? `Work Order Update — ${workOrderSummary ?? workOrderId}`;

  const result = await sendNotifyEmail({
    to,
    subject,
    senderName,
    workOrderSummary,
    messageHtml: escapeHtml(message),
  });

  if (!result.success) {
    console.error("Resend error:", result.error);
    return NextResponse.json({ error: result.error }, { status: 500 });
  }

  if (result.demo) return NextResponse.json({ success: true, demo: true });
  return NextResponse.json({ success: true, id: result.id });
}
