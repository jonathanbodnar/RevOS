"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { trackEvent } from "@/components/track";
import { BillingHoldControls } from "@/components/billing-hold-controls";
import { formatMoneyCents } from "@/lib/format";
import { cycleLabel, disputeStatusLabel, refundedAndChargedBack } from "@/lib/disputes/labels";
import type { DisputeFilter, DisputeRow } from "@/lib/disputes/queries";
import { OpenCustomerLink } from "../transactions/open-customer-link";
import type { ClinicOption } from "../customers/assign-clinic";

const FILTER_LABEL: Record<DisputeFilter, string> = { all: "All", open: "Open", unhandled: "Not handled" };

const day = (iso: string | null) =>
  iso ? new Date(`${iso.slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }) : "—";
const when = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/Chicago" });

const STATUS_BADGE: Record<string, string> = { OPEN: "badge-red", REVERSED: "badge-green", CLOSED: "badge-slate" };

export function DisputesClient({
  rows,
  filter,
  canOpenPatient,
  canUnblock,
  clinics,
}: {
  rows: DisputeRow[];
  filter: DisputeFilter;
  canOpenPatient: boolean;
  /** Super admins: billing can resume a held plan but not unblock a card. */
  canUnblock: boolean;
  clinics: ClinicOption[];
}) {
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-1.5 text-xs">
        {(Object.keys(FILTER_LABEL) as DisputeFilter[]).map((f) => (
          <Link
            key={f}
            href={f === "all" ? "/admin/disputes" : `/admin/disputes?show=${f}`}
            onClick={() => trackEvent("ui.disputes.filter", { detail: f })}
            className={filter === f ? "btn-primary px-2 py-0.5" : "btn-ghost px-2 py-0.5"}
          >
            {FILTER_LABEL[f]}
          </Link>
        ))}
      </div>
      <div className="card overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Received</th>
              <th>Patient</th>
              <th>Dispute</th>
              <th>Status</th>
              <th>Payment in RevOS</th>
              <th>Plan now</th>
              <th>In RevOS</th>
              <th>Handled</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={8} className="py-6 text-center text-slate-500">
                  {filter === "all" ? "No disputes yet." : `No ${FILTER_LABEL[filter].toLowerCase()} disputes.`}
                </td>
              </tr>
            )}
            {rows.map((r) => (
              <DisputeRowView key={r.id} r={r} canOpenPatient={canOpenPatient} canUnblock={canUnblock} clinics={clinics} />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function DisputeRowView({ r, canOpenPatient, canUnblock, clinics }: { r: DisputeRow; canOpenPatient: boolean; canUnblock: boolean; clinics: ClinicOption[] }) {
  const doubled = refundedAndChargedBack(r);
  return (
    <tr className="align-top">
      <td className="whitespace-nowrap">
        <div>{day(r.receivedOn)}</div>
        <div className="text-xs text-slate-500">Case {r.caseNumber}</div>
      </td>
      <td>
        <div className="text-xs text-slate-500">{r.clinic?.name ?? "No clinic"}</div>
        {r.customer ? (
          canOpenPatient ? (
            <span onClickCapture={() => trackEvent("ui.disputes.open_patient", { target: r.customer!.id, detail: r.status })}>
              <OpenCustomerLink
                customerId={r.customer.id}
                clinicId={r.clinic?.id ?? r.customer.clinicId}
                customerClinicId={r.customer.clinicId}
                name={r.customer.name}
                clinics={clinics}
              />
            </span>
          ) : (
            <div>{r.customer.shortName}</div>
          )
        ) : (
          <div className="text-slate-500">
            Not matched{r.last4 ? ` · card ••${r.last4}` : ""}
          </div>
        )}
        {r.customer && !r.customer.isActive && <span className="badge-slate text-xs">inactive</span>}
        <div className="text-xs text-slate-500">Implementor: {r.implementor ?? "none"}</div>
      </td>
      <td>
        <div className="font-medium">{formatMoneyCents(r.amountCents)}</div>
        <div className="text-xs text-slate-600">{r.reason ?? "No reason given"}</div>
        <div className={`text-xs ${r.cycle > 1 ? "font-medium text-red-700" : "text-slate-500"}`}>{cycleLabel(r.cycle)} case</div>
      </td>
      <td>
        <span className={STATUS_BADGE[r.status] ?? "badge-yellow"}>{disputeStatusLabel(r.status)}</span>
      </td>
      <td className="text-xs">
        {r.charge ? (
          <>
            <div>
              {when(r.charge.createdAt)} · {formatMoneyCents(r.charge.amountCents)}
            </div>
            <div className="text-slate-500">
              RevOS shows it {r.charge.status}
              {r.charge.refundedCents > 0 ? ` · refunded ${formatMoneyCents(r.charge.refundedCents)}` : ""}
            </div>
            {doubled && (
              <div className="mt-1 font-medium text-red-700" title="Refunded in RevOS and the chargeback wasn't reversed: the patient may have had the money back twice. Check the Fortis deposits.">
                Refunded AND charged back
              </div>
            )}
          </>
        ) : (
          <span className="text-slate-500">Charged {day(r.transactionOn)}; no RevOS payment found</span>
        )}
      </td>
      <td className="text-xs">
        {!r.customer ? (
          "—"
        ) : r.plan.active ? (
          <span className="font-medium text-red-700">Still billing{r.plan.nextPaymentOn ? ` · next ${day(r.plan.nextPaymentOn)}` : ""}</span>
        ) : r.plan.held ? null : r.plan.lastEndedAt ? (
          `Cancelled ${day(r.plan.lastEndedAt)}`
        ) : (
          "No plan"
        )}
        {r.billingAction === "historic_in_use" && (
          <div className="mt-1">
            <span className="badge-yellow" title="An older case (from before RevOS held billing): its card wasn't blocked because it still pays an active plan.">
              Card still billing an active plan: decide
            </span>
          </div>
        )}
        {r.holds && <BillingHoldControls where="disputes" plans={r.holds.plans} cards={r.holds.cards} canResume canUnblock={canUnblock} compact />}
      </td>
      <td className="text-xs text-slate-600">
        {r.customer && r.cancelRequests != null ? (
          <>
            <div>Last InBody: {day(r.lastInBodyOn)}</div>
            <div>
              Cancel requests: {r.cancelRequests} · Notes: {r.notesCount}
            </div>
          </>
        ) : (
          "—"
        )}
      </td>
      <td className="min-w-[12rem]">
        <HandleCell r={r} />
      </td>
    </tr>
  );
}

function HandleCell({ r }: { r: DisputeRow }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState(r.handled?.note ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setSaving(true);
    setError(null);
    trackEvent("ui.disputes.handle", { target: r.id, detail: r.handled ? "save_again" : "save" });
    try {
      const res = await fetch(`/api/admin/disputes/${r.id}/handle`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ note }),
      });
      const j = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(j.error || "Couldn't save that. Try again.");
      setOpen(false);
      router.refresh();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Couldn't save that. Try again.";
      setError(msg);
      trackEvent("ui.disputes.error", { target: r.id, detail: msg });
    } finally {
      setSaving(false);
    }
  }

  if (!open) {
    return (
      <div className="space-y-1 text-xs">
        {r.handled && (
          <div className="text-slate-600">
            Handled {when(r.handled.at)}
            {r.handled.by ? ` by ${r.handled.by}` : ""}
            {r.handled.note ? `: ${r.handled.note}` : ""}
          </div>
        )}
        <button
          className="btn-ghost px-2 py-0.5 text-xs"
          onClick={() => {
            setOpen(true);
            trackEvent("ui.disputes.handle", { target: r.id, detail: "open" });
          }}
        >
          {r.handled ? "Edit note" : "Mark handled"}
        </button>
      </div>
    );
  }
  return (
    <div className="space-y-1">
      <textarea
        className="input text-xs"
        rows={3}
        maxLength={1000}
        placeholder="What was done (sent evidence, accepted, refunded…)"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        disabled={saving}
      />
      {error && <div className="text-xs text-red-600">{error}</div>}
      <div className="flex gap-1">
        <button className="btn-primary px-2 py-0.5 text-xs" onClick={save} disabled={saving}>
          {saving ? "Saving…" : "Save"}
        </button>
        <button
          className="btn-ghost px-2 py-0.5 text-xs"
          onClick={() => {
            setOpen(false);
            setError(null);
            trackEvent("ui.disputes.handle", { target: r.id, detail: "cancel" });
          }}
          disabled={saving}
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
