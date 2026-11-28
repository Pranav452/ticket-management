/**
 * GET   /api/bajaj/work-orders/[id]
 * PATCH /api/bajaj/work-orders/[id]  { status_id?, column_order?, data?, force? }
 *
 * Permission model: the Google Sheet drives all card data/movement — manual
 * mutations are admin corrections. Any PATCH requires role admin/superadmin;
 * everyone else is read-only (403).
 *
 * Business rules enforced here:
 *  1. Invoice auto-complete — LINKS WOs auto-move to Completed when invoice_no is set
 *  2. BL 48-hour alert — fires after any save if sailing date passed 48h with no BL
 *  3. SI Cutoff escalation — fires after save if SI cutoff passed and SI not filed
 *  4. HAZ container restriction — HAZ WOs cannot share containers with non-HAZ (hard block)
 *
 * Privacy mode: GET / conflict payloads mask identity fields and rule text is
 * WO-scrubbed; PATCH refuses "****" placeholders always (identity fields, and
 * free-text remarks unless unchanged from the stored value), and any
 * identity-field write while the mode is on. Validation, workflow and audit use real values.
 */

import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { requireApprovedUser, requireAdmin } from "@/lib/bajaj/guards";
import { validateWorkOrderRules } from "@/lib/bajaj/validation";
import {
  checkInvoiceAutoComplete,
  checkBL48hrAlert,
  checkSICutoffAlert,
  checkHAZContainerRule,
  isHazValue,
} from "@/lib/bajaj/workflow";
import {
  MASK,
  isPrivacyModeOn,
  isFreeTextKey,
  isMaskedKey,
  isMaskToken,
  maskWorkOrderData,
  scrubWoText,
} from "@/lib/bajaj/privacy";

/**
 * Privacy-mode scrub for rule/HAZ text sent to the browser. scrubWoText covers
 * "WO 123" refs and known numbers; the HAZ reasons say "work order 5471067"
 * (other WO, unknown here), so mask any digit-bearing token after "work order".
 */
function scrubRuleText(text: string, knownWos: string[]): string {
  return scrubWoText(text, knownWos)
    .replace(/\bwork order\s+(?=[^\s.,;]*\d)[A-Za-z0-9][A-Za-z0-9/_\-]*/gi, "work order ****");
}

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const auth = await requireApprovedUser();
    if (auth instanceof NextResponse) return auth;

    const { id } = await params;
    const sb = createAdminClient();

    const [{ data, error }, privacyOn] = await Promise.all([
      sb
        .from("bajaj_work_orders")
        .select(`
          id, module_id, module_slug, status_id, data, column_order,
          import_batch_id, created_at, updated_at,
          bajaj_statuses ( id, name, color_hex, display_order )
        `)
        .eq("id", id)
        .single(),
      isPrivacyModeOn(sb),
    ]);

    if (error) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const status = Array.isArray(data.bajaj_statuses)
      ? data.bajaj_statuses[0]
      : data.bajaj_statuses;

    return NextResponse.json({
      id:              data.id,
      module_id:       data.module_id,
      module_slug:     data.module_slug,
      status_id:       data.status_id ?? null,
      data:            privacyOn ? maskWorkOrderData(data.data ?? {}) : (data.data ?? {}),
      column_order:    data.column_order ?? 0,
      import_batch_id: data.import_batch_id ?? null,
      created_at:      data.created_at,
      updated_at:      data.updated_at,
      status:          status ? { id: status.id, name: status.name, color_hex: status.color_hex } : null,
    });
  } catch (err) {
    console.error("[GET /api/bajaj/work-orders/[id]]", err);
    return NextResponse.json({ error: "Failed to fetch work order" }, { status: 500 });
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // ── Role check — only admin/superadmin may mutate (viewers are read-only) ─
    const auth = await requireAdmin();
    if (auth instanceof NextResponse) return auth;

    const { id } = await params;
    const body = await req.json() as {
      status_id?:     string | null;
      column_order?:  number;
      data?:          Record<string, unknown>;
      force?:         boolean;
      baseUpdatedAt?: string;
    };

    const actorEmail = auth.email;
    const sb         = createAdminClient();
    const force      = body.force === true;

    // ── Privacy write guard (ALWAYS, flag-independent) ──────────────────────
    // A tab loaded while privacy mode was on still holds "****" after an admin
    // turns it off — never let that placeholder overwrite a real WO/brand/variant.
    const incomingKeys = body.data && typeof body.data === "object"
      ? Object.keys(body.data) : [];
    if (incomingKeys.some((k) => isMaskedKey(k) && isMaskToken(body.data![k]))) {
      return NextResponse.json({
        error:         "Masked values (****) can't be saved. Reload the page and try again.",
        requiresForce: false,
      }, { status: 422 });
    }

    // ── Fetch current WO (needed for multiple checks below) + privacy flag ──
    const [{ data: currentWO }, privacyOn] = await Promise.all([
      sb
        .from("bajaj_work_orders")
        .select("module_id, module_slug, status_id, data, updated_at")
        .eq("id", id)
        .single(),
      isPrivacyModeOn(sb),
    ]);

    // Privacy mode on: identity fields are read-only for everyone (admins see
    // "****" too, so any edit to them would be blind).
    if (privacyOn && incomingKeys.some(isMaskedKey)) {
      return NextResponse.json({
        error:         "Identity fields are locked while privacy mode is on.",
        requiresForce: false,
      }, { status: 422 });
    }

    const moduleSlug  = currentWO?.module_slug ?? "";
    const moduleId    = currentWO?.module_id   ?? "";
    const curStatusId = currentWO?.status_id   ?? null;
    const prevData    = (currentWO?.data ?? {}) as Record<string, unknown>;
    // Real WO number of this card — scrubbed out of rule text in privacy mode.
    const knownWos    = prevData["wo"] != null ? [String(prevData["wo"])] : [];

    // ── Privacy write guard for free text (ALWAYS, flag-independent) ────────
    // A remark shown scrubbed ("WO **** delayed") and saved back would replace
    // the real text. Refuse "****" in free text unless the stored value is
    // exactly the same string — a remark that genuinely contains "****" still
    // round-trips unchanged. Runs before the conflict check so a doomed save
    // isn't offered a force-apply.
    if (incomingKeys.some((k) => {
      const v = body.data![k];
      return isFreeTextKey(k) && typeof v === "string" && v.includes(MASK) && prevData[k] !== v;
    })) {
      return NextResponse.json({
        error:         "Text containing hidden values (****) can't be saved. Turn privacy mode off and reload to edit it.",
        requiresForce: false,
      }, { status: 422 });
    }

    // ── Optimistic concurrency check (opt-in) ───────────────────────────────
    // If the client tells us which version it edited (baseUpdatedAt) and the row
    // has since changed, reject the data edit instead of clobbering another
    // user. `force` overrides (the user has chosen to apply anyway).
    if (body.baseUpdatedAt && "data" in body && !force &&
        currentWO?.updated_at && currentWO.updated_at !== body.baseUpdatedAt) {
      return NextResponse.json({
        conflict: true,
        error:    "This work order was changed by someone else.",
        current:  {
          data:       privacyOn ? maskWorkOrderData(prevData) : prevData,
          status_id:  curStatusId,
          updated_at: currentWO.updated_at,
        },
      }, { status: 409 });
    }

    // Merged WO data for checks (prev + incoming)
    const mergedData: Record<string, unknown> = {
      ...prevData,
      ...(body.data ?? {}),
    };

    // ── Container / vessel business rule validation ──────────────────────────
    if (body.data && !force) {
      const newData     = body.data;
      const containerno = String(newData["containerno"] ?? newData["container_no"] ?? "");
      const vslname     = String(newData["vslname"]     ?? "");
      const assy_config = String(newData["assy_config"] ?? "");

      if (containerno || vslname) {
        let country = String(newData["country"] ?? prevData["country"] ?? "");
        if (!country && moduleSlug === "srilanka") country = "Sri Lanka";

        const warnings = await validateWorkOrderRules(sb, [{
          country, containerno: containerno || null,
          vslname: vslname || null, assy_config: assy_config || null,
          excludeId: id,
        }]);
        if (warnings.length > 0) {
          // Validation ran on real values; only the text sent back is scrubbed.
          const out = privacyOn
            ? warnings.map((w) => ({
                ...w,
                message: scrubRuleText(w.message, knownWos),
                ...(w.detail !== undefined ? { detail: scrubRuleText(w.detail, knownWos) } : {}),
              }))
            : warnings;
          return NextResponse.json({ warnings: out, requiresForce: true }, { status: 409 });
        }
      }

      // ── HAZ container restriction (hard block — no force override) ─────────
      const incomingContainerno = String(body.data["containerno"] ?? body.data["container_no"] ?? prevData["containerno"] ?? "");
      const isHAZ = isHazValue(body.data["haz"] ?? prevData["haz"]);

      if (incomingContainerno) {
        const hazCheck = await checkHAZContainerRule(sb, id, incomingContainerno, isHAZ);
        if (hazCheck.blocked) {
          return NextResponse.json({
            error:         privacyOn && hazCheck.reason
              ? scrubRuleText(hazCheck.reason, knownWos)
              : hazCheck.reason,
            requiresForce: false, // hard block — HAZ safety cannot be overridden
          }, { status: 422 });
        }
      }
    }

    // NOTE: the old required-field / Billing-prerequisite move gates are gone —
    // the Google Sheet drives card movement; admin manual moves are corrections.

    // ── Build update payload ─────────────────────────────────────────────────
    const updates: Record<string, unknown> = {};

    if ("status_id"    in body) updates.status_id    = body.status_id ?? null;
    if ("column_order" in body) updates.column_order = body.column_order;

    if (body.data && Object.keys(body.data).length > 0) {
      updates.data = mergedData;
    }

    if (Object.keys(updates).length === 0)
      return NextResponse.json({ success: true });

    // Bump updated_at so the optimistic-lock version advances on every write.
    updates.updated_at = new Date().toISOString();

    const { error } = await sb
      .from("bajaj_work_orders")
      .update(updates)
      .eq("id", id);

    if (error) return NextResponse.json({ error: error.message }, { status: 500 });

    // ── Post-save: invoice auto-complete (LINKS only) ────────────────────────
    let autoMovedTo: string | null = null;
    if (body.data && moduleId) {
      const completedStatusId = await checkInvoiceAutoComplete(
        sb, moduleId, body.data, prevData
      );
      if (completedStatusId && completedStatusId !== curStatusId) {
        await sb
          .from("bajaj_work_orders")
          .update({ status_id: completedStatusId })
          .eq("id", id);
        autoMovedTo = completedStatusId;

        await sb.from("bajaj_audit_logs").insert({
          actor_email: "system",
          action:      "moved_card",
          target_type: "work_order",
          target_id:   id,
          new_value:   { status_id: completedStatusId, reason: "invoice_no set — auto-completed" },
        });
      }
    }

    // ── Post-save: BL 48-hour alert (async, non-blocking) ───────────────────
    if (body.data) {
      checkBL48hrAlert(sb, id, mergedData).catch(e =>
        console.warn("[BL48hr]", e)
      );
    }

    // ── Post-save: SI cutoff escalation (async, non-blocking) ───────────────
    if (body.data) {
      checkSICutoffAlert(sb, id, mergedData).catch(e =>
        console.warn("[SICutoff]", e)
      );
    }

    // ── Audit log ────────────────────────────────────────────────────────────
    const action = "status_id" in body ? "moved_card"
                 : "data"      in body ? "edited_field"
                 : "work_order.update";

    await sb.from("bajaj_audit_logs").insert({
      actor_email: actorEmail ?? "system",
      action,
      target_type: "work_order",
      target_id:   id,
      new_value:   body,
    });

    return NextResponse.json({ success: true, autoMovedTo });
  } catch (err) {
    console.error("[PATCH /api/bajaj/work-orders/[id]]", err);
    return NextResponse.json({ error: "Failed to update work order" }, { status: 500 });
  }
}
