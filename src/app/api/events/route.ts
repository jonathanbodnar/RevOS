import { NextResponse } from "next/server";
import { z } from "zod";
import { logAudit } from "@/lib/audit";
import { createRateLimiter } from "@/lib/rate-limit";
import { getSession } from "@/lib/session";

export const dynamic = "force-dynamic";

/** Signed-in taps, opens and errors (see `src/components/track.ts`). */
const ACTIONS = [
  "ui.assign_clinic.select",
  "ui.assign_clinic.error",
  "ui.customer_profile.tab",
  "ui.customer_notes.error",
  // The clinic switcher (src/components/clinic-switcher.tsx); the switch
  // itself is logged by the JWT callback as clinic_membership.switch.
  "ui.clinic_switcher.open",
  "ui.clinic_switcher.dismiss",
  "ui.clinic_switcher.error",
  // Admin → Users "Also works at" editor; saves are logged by its route.
  "ui.admin_user_clinics.open",
  "ui.admin_user_clinics.cancel",
  "ui.admin_user_clinics.error",
  // Patient profile → subscription "Swap card"; the swap itself is logged by
  // its route as subscription.swap_card (or .failed).
  "ui.swap_card.open",
  "ui.swap_card.cancel",
  "ui.swap_card.error",
  // Admin → Fortis billing: each button (detail = action, ":dry" for a dry run),
  // its errors, and a not-billed row's patient opened (detail = kind).
  "ui.admin_fortis_move.run",
  "ui.admin_fortis_move.error",
  "ui.admin_fortis_move.open_patient",
  "ui.admin_fortis_move.fix",
  "ui.admin_fortis_move.dismiss",
  // Payout runs, invoices and payroll (admin) and clinic earnings: dialogs
  // opened or cancelled (detail = which), CSV downloads (detail = which),
  // and errors shown. The actions themselves are logged by their routes.
  "ui.payouts.open",
  "ui.payouts.cancel",
  "ui.payouts.csv",
  "ui.payouts.error",
  // Admin → Payouts → Import: the workbook picked (detail = tabs found) and errors.
  "ui.payout_import.file",
  "ui.payout_import.error",
  // Admin → Payouts → Sheet: clinic/month picked, a value edited (detail = the
  // column's type, never the value), copy, paste, column and row actions
  // (detail = which), and errors shown. Saves are logged by their routes.
  "ui.payout_sheet.pick",
  "ui.payout_sheet.cell_edit",
  "ui.payout_sheet.copy",
  "ui.payout_sheet.paste",
  "ui.payout_sheet.column",
  "ui.payout_sheet.row",
  "ui.payout_sheet.error",
  // Forms and a column's menu opened, and edits or prompts cancelled (detail = which).
  "ui.payout_sheet.open",
  "ui.payout_sheet.dismiss",
  // Clinic edit → Automations tier, and patient → Paid at clinic: errors shown.
  "ui.automations.error",
  "ui.outside_payment.error",
  // Clinic → API: a new key copied, and errors shown.
  "ui.clinic_api_key.copy",
  "ui.clinic_api.error",
  // Patient profile → "Forward cancel request" dialog; the request itself is
  // logged by its route as cancel_request.create.
  "ui.cancel_request.open",
  "ui.cancel_request.cancel",
  "ui.cancel_request.error",
  // Admin → Cancellations: each button (detail = which) and its errors; the
  // changes are logged by their routes as cancel_request.*.
  "ui.admin_cancel_requests.action",
  "ui.admin_cancel_requests.error",
  "ui.admin_churn_report.download",
  "ui.admin_churn_import.action",
  "ui.admin_churn_import.error",
  // Admin → Anomalies: each button (detail = which) and its errors.
  "ui.admin_anomalies.action",
  "ui.admin_anomalies.error",
  // Admin → Flows: a flow paused or resumed at a clinic (detail = "<flow>:on|off"),
  // a fee approved or waived (detail = the action), a section opened, and errors.
  // The changes themselves are logged by their routes (flow.pause/resume, noshow_fee.*).
  "ui.admin_flows.pause",
  "ui.admin_flows.fee",
  "ui.admin_flows.section",
  "ui.admin_flows.error",
  "ui.admin_implementors.error",
  "ui.admin_implementors.link_create",
  "ui.admin_implementors.link_revoke",
  "ui.admin_implementors.link_copy",
  "ui.admin_implementors.set_usual_clinic",
  "ui.admin_implementor.days_set",
  "ui.admin_implementor.work_days",
  "ui.admin_implementor.month",
  "ui.admin_implementor.error",
  "ui.admin_implementor.day_pick",
  "ui.admin_flows.all_clinics_text_open",
  "ui.admin_flows.dismiss",
  // Admin → Flows → a clinic's settings: save, a template reset to the default,
  // the preview opened (detail = template key), and errors.
  "ui.admin_flow_settings.save",
  "ui.admin_flow_settings.reset",
  "ui.admin_flow_settings.preview",
  "ui.admin_flow_settings.error",
  // Patient profile → the Texts card opened.
  "ui.customer_texts.open",
  // Patient profile → "+ Add card" opened / closed without saving, and errors
  // shown in it; a saved card is logged by its route as payment_method.create.
  "ui.add_card.open",
  "ui.add_card.close",
  "ui.add_card.error",
  // Patient profile → the save-card link copied, "Regenerate" cancelled, and
  // errors; the links are logged by their route as save_card_link.create/.rotate.
  "ui.card_link.copy",
  "ui.card_link.cancel",
  "ui.card_link.error",
  // Patient profile → one-time charge errors; charges are logged by their route.
  "ui.charge_form.error",
  // Patient profile → holds: "+ Place hold" opened, a hold form, capture or
  // void dismissed (detail = which), and errors; the holds themselves are
  // logged by their routes as hold.place/.capture/.void.
  "ui.holds.open",
  "ui.holds.cancel",
  "ui.holds.error",
  // Clinic → Team: the add or edit form opened / cancelled, a remove not
  // confirmed (detail = add|edit|remove), a role picked (detail =
  // "add:FRONT_DESK"), and errors. Changes are logged by the team routes
  // (team.member.add/.update/.role_set/.remove).
  "ui.clinic_team.open",
  "ui.clinic_team.cancel",
  "ui.clinic_team.role",
  "ui.clinic_team.error",
  // Admin → Users → Add a user: a role picked (detail = the role), and errors;
  // the user is logged by its route as user.create.
  "ui.admin_users.role",
  "ui.admin_users.error",
  // Admin → Clinics → Connect link: a clinic's link copied or opened, "Make
  // link" tapped (detail = new|replace), and errors (target = clinic id). The
  // link itself is logged by its route as connect_link.create.
  "ui.admin_clinics.link_copy",
  "ui.admin_clinics.link_open",
  "ui.admin_clinics.link_make",
  "ui.admin_clinics.link_error",
  // Admin → Disputes: a patient opened (target = patient, detail = the case's
  // status), "Mark handled" opened / saved / cancelled (detail = which), a
  // filter picked (detail = which), and errors shown. Saves are logged by
  // their route as dispute.handled.
  "ui.disputes.open_patient",
  "ui.disputes.handle",
  "ui.disputes.filter",
  "ui.disputes.error",
  "ui.patient.dispute_banner.open_disputes",
  // Billing held for a card dispute (patient page, Admin → Disputes): Resume
  // opened / saved / cancelled (target = the plan, detail = where), a card
  // unblocked (target = the card) and errors shown. Saves are logged by their
  // routes as dispute.billing_resumed / dispute.card_unblocked.
  "ui.billing_hold.resume_open",
  "ui.billing_hold.resume_save",
  "ui.billing_hold.resume_cancel",
  "ui.billing_hold.unblock",
  "ui.billing_hold.unblock_cancel",
  "ui.billing_hold.error",
] as const;

const Body = z.object({
  action: z.enum(ACTIONS),
  /** An id the event is about (a customer, clinic or tab). Not checked: a label only. */
  target: z.string().max(60).optional(),
  /** Short context, such as the error message shown. Never patient data. */
  detail: z.string().max(120).optional(),
});

const perUser = createRateLimiter(120, 60_000);

export async function POST(req: Request) {
  const session = await getSession();
  if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (perUser.hit(session.user.id) > perUser.limit) return new NextResponse(null, { status: 429 });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Unknown event." }, { status: 400 });
  const { action, target, detail } = parsed.data;
  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    clinicId: session.user.effectiveClinicId ?? null,
    action,
    targetType: target ? "Label" : null,
    targetId: target ?? null,
    metadata: detail ? { detail } : {},
  });
  return new NextResponse(null, { status: 204 });
}
