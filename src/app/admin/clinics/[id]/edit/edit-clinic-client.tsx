"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { trackEvent } from "@/components/track";
import type { AutomationsState } from "@/lib/payouts/automations";

type Provider = { id: string; name: string | null; email: string };

export function EditClinicClient({
  clinic,
  providers,
  defaultProvider,
  automations,
  today,
}: {
  providers: Provider[];
  defaultProvider: { providerId: string | null; unassignedCount: number; patientCount: number };
  automations: AutomationsState;
  today: string;
  clinic: {
    id: string;
    name: string;
    slug: string;
    logoUrl: string | null;
    revosDownPaymentSharePct: number;
    implementorFeeCents: number;
    revosRecurringShareCents: number;
  };
}) {
  const [name, setName] = useState(clinic.name);
  const [logoUrl, setLogoUrl] = useState(clinic.logoUrl);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [msg, setMsg] = useState<{ type: "ok" | "err"; text: string } | null>(
    null,
  );
  const fileRef = useRef<HTMLInputElement>(null);

  // Revenue-share config
  const [downPct, setDownPct] = useState(String(clinic.revosDownPaymentSharePct));
  const [implFee, setImplFee] = useState((clinic.implementorFeeCents / 100).toFixed(2));
  const [recurShare, setRecurShare] = useState((clinic.revosRecurringShareCents / 100).toFixed(2));
  const [savingShare, setSavingShare] = useState(false);

  async function saveShareConfig() {
    setMsg(null);
    const pct = parseInt(downPct, 10);
    const fee = Math.round(parseFloat(implFee) * 100);
    const recur = Math.round(parseFloat(recurShare) * 100);
    if (Number.isNaN(pct) || pct < 0 || pct > 100) {
      setMsg({ type: "err", text: "Down payment share must be 0–100%." });
      return;
    }
    if (Number.isNaN(fee) || fee < 0 || Number.isNaN(recur) || recur < 0) {
      setMsg({ type: "err", text: "Enter valid dollar amounts." });
      return;
    }
    setSavingShare(true);
    const res = await fetch(`/api/admin/clinics/${clinic.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        revosDownPaymentSharePct: pct,
        implementorFeeCents: fee,
        revosRecurringShareCents: recur,
      }),
    });
    setSavingShare(false);
    setMsg(
      res.ok
        ? { type: "ok", text: "Revenue-share settings saved." }
        : { type: "err", text: "Failed to save revenue-share settings." },
    );
  }

  async function saveName() {
    setMsg(null);
    setSaving(true);
    const res = await fetch(`/api/admin/clinics/${clinic.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    setSaving(false);
    if (res.ok) {
      setMsg({ type: "ok", text: "Clinic name updated." });
    } else {
      const d = (await res.json().catch(() => ({}))) as { error?: string };
      setMsg({ type: "err", text: d.error || "Failed to update." });
    }
  }

  async function uploadLogo(file: File) {
    if (file.size > 2 * 1024 * 1024) {
      setMsg({ type: "err", text: "Logo must be under 2 MB." });
      return;
    }
    setMsg(null);
    setUploading(true);

    const reader = new FileReader();
    reader.onload = async () => {
      const base64 = reader.result as string;
      const res = await fetch(`/api/admin/clinics/${clinic.id}/logo`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ logo: base64 }),
      });
      setUploading(false);
      if (res.ok) {
        const d = (await res.json()) as { logoUrl?: string };
        setLogoUrl(d.logoUrl ?? base64);
        setMsg({ type: "ok", text: "Logo uploaded." });
      } else {
        setMsg({ type: "err", text: "Failed to upload logo." });
      }
    };
    reader.onerror = () => {
      setUploading(false);
      setMsg({ type: "err", text: "Failed to read file." });
    };
    reader.readAsDataURL(file);
  }

  async function removeLogo() {
    setMsg(null);
    const res = await fetch(`/api/admin/clinics/${clinic.id}/logo`, {
      method: "DELETE",
    });
    if (res.ok) {
      setLogoUrl(null);
      setMsg({ type: "ok", text: "Logo removed." });
    } else {
      setMsg({ type: "err", text: "Failed to remove logo." });
    }
  }

  return (
    <div className="space-y-6 max-w-xl">
      <div className="flex items-center gap-3">
        <Link
          href="/admin/clinics"
          className="text-sm text-slate-500 hover:text-slate-700"
        >
          ← Clinics
        </Link>
      </div>

      <div>
        <h2 className="text-xl font-semibold text-slate-900">
          Edit clinic
        </h2>
        <p className="text-sm text-slate-500 mt-0.5">
          {clinic.name} · <code className="text-xs">{clinic.slug}</code>
        </p>
      </div>

      {msg && (
        <div
          className={`text-sm rounded-lg p-3 ${
            msg.type === "ok"
              ? "bg-emerald-50 text-emerald-700 border border-emerald-100"
              : "bg-red-50 text-red-700 border border-red-100"
          }`}
        >
          {msg.text}
        </div>
      )}

      {/* Revenue share */}
      <div className="card-pad space-y-4">
        <div>
          <label className="label">Revenue share &amp; fees</label>
          <p className="text-xs text-slate-500 mt-0.5">
            Controls how the reporting center splits revenue between RevOS and
            this clinic.
          </p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label className="label">RevOS down-payment share (%)</label>
            <input
              className="input"
              inputMode="numeric"
              value={downPct}
              onChange={(e) => setDownPct(e.target.value)}
            />
            <p className="text-xs text-slate-400 mt-1">% of each down payment RevOS keeps.</p>
          </div>
          <div>
            <label className="label">Implementor commission ($)</label>
            <input
              className="input"
              inputMode="decimal"
              value={implFee}
              onChange={(e) => setImplFee(e.target.value)}
            />
            <p className="text-xs text-slate-400 mt-1">Paid per down payment, from the clinic&apos;s share.</p>
          </div>
          <div>
            <label className="label">RevOS recurring share ($)</label>
            <input
              className="input"
              inputMode="decimal"
              value={recurShare}
              onChange={(e) => setRecurShare(e.target.value)}
            />
            <p className="text-xs text-slate-400 mt-1">Per subscription cycle.</p>
          </div>
        </div>
        <div className="flex justify-end">
          <button className="btn-primary" onClick={saveShareConfig} disabled={savingShare}>
            {savingShare ? "Saving…" : "Save revenue share"}
          </button>
        </div>
      </div>

      <AutomationsCard clinicId={clinic.id} initial={automations} today={today} onMessage={setMsg} />

      <DefaultProviderCard
        clinicId={clinic.id}
        providers={providers}
        initial={defaultProvider}
        onMessage={setMsg}
      />

      {/* Clinic name */}
      <div className="card-pad space-y-3">
        <label className="label">Clinic name</label>
        <div className="flex items-center gap-3">
          <input
            className="input flex-1"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <button
            className="btn-primary whitespace-nowrap"
            onClick={saveName}
            disabled={saving || !name.trim() || name === clinic.name}
          >
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
      </div>

      {/* Logo */}
      <div className="card-pad space-y-4">
        <div>
          <label className="label">Clinic logo</label>
          <p className="text-xs text-slate-500 mt-0.5">
            Shown on payment pages and hosted payment links. PNG or SVG
            recommended, max 2 MB.
          </p>
        </div>

        <div className="flex items-center gap-4">
          <div className="flex h-16 w-16 items-center justify-center rounded-xl border border-slate-200 bg-slate-50 overflow-hidden shrink-0">
            {logoUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={logoUrl}
                alt="Clinic logo"
                className="h-full w-full object-contain"
              />
            ) : (
              <span className="text-xl font-bold text-slate-300">
                {clinic.name.charAt(0).toUpperCase()}
              </span>
            )}
          </div>

          <div className="flex flex-col gap-2">
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) uploadLogo(f);
                e.target.value = "";
              }}
            />
            <button
              type="button"
              className="btn-secondary text-xs"
              onClick={() => fileRef.current?.click()}
              disabled={uploading}
            >
              {uploading ? "Uploading…" : "Upload logo"}
            </button>
            {logoUrl && (
              <button
                type="button"
                className="text-xs text-slate-400 hover:text-red-600"
                onClick={removeLogo}
              >
                Remove logo
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function providerLabel(p: Provider): string {
  return p.name ? `${p.name} (${p.email})` : p.email;
}

const dollars = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * The RevOS Automations tier: on/off, the monthly fee and the start date. The
 * fee comes out of what RevOS owes the clinic each month it's on (payout runs,
 * the reports balance, clinic earnings and the API all show it as its own line).
 */
function AutomationsCard({
  clinicId,
  initial,
  today,
  onMessage,
}: {
  clinicId: string;
  initial: AutomationsState;
  today: string;
  onMessage: (m: { type: "ok" | "err"; text: string } | null) => void;
}) {
  const router = useRouter();
  const [enabled, setEnabled] = useState(initial.enabled);
  const [monthly, setMonthly] = useState((initial.monthlyCents / 100).toFixed(2));
  const [startOn, setStartOn] = useState(initial.startOn ?? today);
  const [busy, setBusy] = useState(false);
  const changed =
    enabled !== initial.enabled ||
    (enabled && (Math.round(parseFloat(monthly) * 100) !== initial.monthlyCents || (!initial.started && startOn !== (initial.startOn ?? today))));

  async function save() {
    onMessage(null);
    setBusy(true);
    const res = await fetch(`/api/admin/clinics/${clinicId}/automations`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled, monthly, startOn: initial.started ? undefined : startOn }),
    }).catch(() => null);
    setBusy(false);
    const d = (await res?.json().catch(() => ({}))) as { data?: { action: string; from?: string; startOn?: string }; error?: string } | undefined;
    if (!res?.ok || !d?.data) {
      const text = d?.error || "Failed to save the Automations tier.";
      onMessage({ type: "err", text });
      trackEvent("ui.automations.error", { target: clinicId, detail: text });
      return;
    }
    const a = d.data.action;
    onMessage({
      type: "ok",
      text:
        a === "started"
          ? `Automations tier on: ${dollars(Math.round(parseFloat(monthly) * 100))} a month from ${d.data.startOn ?? startOn}${d.data.startOn && d.data.startOn !== startOn ? " (this month's fee was already taken)" : ""}.`
          : a === "stopped" || a === "cancelled"
            ? "Automations tier off. No more monthly fees."
            : a === "fee_changed"
              ? `The new fee starts ${d.data.from}.`
              : a === "updated"
                ? `Automations tier updated: it starts ${d.data.startOn ?? startOn}.`
                : "Nothing changed.",
    });
    router.refresh();
  }

  return (
    <div className="card-pad space-y-4">
      <div>
        <label className="label">RevOS Automations tier</label>
        <p className="text-xs text-slate-500 mt-0.5">
          While it&apos;s on, the monthly fee is taken out of what RevOS owes this clinic, once a month on the start day.
          It isn&apos;t charged to a card and doesn&apos;t turn any feature on or off.
        </p>
      </div>
      <label className="flex items-center gap-2 text-sm text-slate-700">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} disabled={busy} />
        On
      </label>
      {enabled && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="label">Monthly fee ($)</label>
            <input className="input" inputMode="decimal" value={monthly} onChange={(e) => setMonthly(e.target.value)} disabled={busy} />
            {initial.started && <p className="text-xs text-slate-400 mt-1">A new fee starts at the next monthly date.</p>}
          </div>
          <div>
            <label className="label">Start date</label>
            <input type="date" className="input" value={startOn} onChange={(e) => setStartOn(e.target.value)} disabled={busy || initial.started} />
            {initial.started && <p className="text-xs text-slate-400 mt-1">Fixed once the first fee was taken.</p>}
          </div>
        </div>
      )}
      {initial.periods.length > 0 && (
        <ul className="text-xs text-slate-500 space-y-0.5">
          {initial.periods.map((p) => (
            <li key={p.id}>
              {dollars(p.monthlyCents)}/month from {p.startOn}
              {p.endOn ? ` until ${p.endOn}` : " (on)"}
            </li>
          ))}
        </ul>
      )}
      <div className="flex justify-end">
        <button className="btn-primary" onClick={save} disabled={busy || !changed}>
          {busy ? "Saving…" : "Save Automations tier"}
        </button>
      </div>
    </div>
  );
}

/**
 * The provider every new patient at this clinic is assigned to, plus a one-step
 * catch-up for the patients already here. See src/lib/default-provider.ts.
 */
function DefaultProviderCard({
  clinicId,
  providers,
  initial,
  onMessage,
}: {
  clinicId: string;
  providers: Provider[];
  initial: { providerId: string | null; unassignedCount: number; patientCount: number };
  onMessage: (m: { type: "ok" | "err"; text: string } | null) => void;
}) {
  const [saved, setSaved] = useState(initial.providerId);
  const [choice, setChoice] = useState(initial.providerId ?? "");
  const [assignExisting, setAssignExisting] = useState(true);
  const [unassigned, setUnassigned] = useState(initial.unassignedCount);
  const [busy, setBusy] = useState(false);

  const changed = (choice || null) !== saved;
  const chosen = providers.find((p) => p.id === choice) ?? null;
  const savedProvider = providers.find((p) => p.id === saved) ?? null;
  // Before saving a new choice, every patient may still need assigning; the
  // server counts exactly once the choice is saved.
  const toAssign = changed ? initial.patientCount : unassigned;

  async function save(opts: { assign: boolean }) {
    onMessage(null);
    setBusy(true);
    const res = await fetch(`/api/admin/clinics/${clinicId}/default-provider`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ providerId: choice || null, assignExisting: opts.assign }),
    });
    setBusy(false);
    const d = (await res.json().catch(() => ({}))) as {
      data?: { providerId: string | null; assigned: number; remaining: number };
      error?: string;
    };
    if (!res.ok || !d.data) {
      onMessage({ type: "err", text: d.error || "Failed to save the default provider." });
      return;
    }
    setSaved(d.data.providerId);
    setUnassigned(d.data.remaining);
    const name = chosen ? chosen.name || chosen.email : null;
    onMessage({
      type: "ok",
      text: !name
        ? "Default provider cleared. Patients keep the providers they have."
        : d.data.assigned > 0
          ? `${name} is the default provider and now sees ${d.data.assigned.toLocaleString()} more patient${d.data.assigned === 1 ? "" : "s"}.`
          : `${name} is the default provider.`,
    });
  }

  return (
    <div className="card-pad space-y-4">
      <div>
        <label className="label">Default provider</label>
        <p className="text-xs text-slate-500 mt-0.5">
          New patients at this clinic are assigned to this provider
          automatically, so they can see them without anyone ticking a box.
          Any patient&apos;s providers can still be changed on their profile.
        </p>
      </div>

      {providers.length === 0 ? (
        <p className="text-sm text-slate-500">
          This clinic has no active providers yet. Add one under Users, then
          come back to set the default.
        </p>
      ) : (
        <>
          <select
            className="input"
            value={choice}
            onChange={(e) => setChoice(e.target.value)}
            disabled={busy}
          >
            <option value="">No default provider</option>
            {providers.map((p) => (
              <option key={p.id} value={p.id}>
                {providerLabel(p)}
              </option>
            ))}
          </select>

          {changed && chosen && initial.patientCount > 0 && (
            <label className="flex items-center gap-2 text-sm text-slate-700">
              <input
                type="checkbox"
                checked={assignExisting}
                onChange={(e) => setAssignExisting(e.target.checked)}
                disabled={busy}
              />
              Also assign the clinic&apos;s current patients to{" "}
              {chosen.name || chosen.email}
            </label>
          )}

          {!changed && savedProvider && toAssign > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
              <span>
                {toAssign.toLocaleString()} patient{toAssign === 1 ? " isn't" : "s aren't"}{" "}
                assigned to {savedProvider.name || savedProvider.email} yet.
              </span>
              <button
                className="btn-secondary !py-1 text-xs"
                onClick={() => save({ assign: true })}
                disabled={busy}
              >
                {busy ? "Assigning…" : toAssign === 1 ? "Assign now" : `Assign all ${toAssign.toLocaleString()}`}
              </button>
            </div>
          )}

          <div className="flex justify-end">
            <button
              className="btn-primary"
              onClick={() => save({ assign: !!chosen && assignExisting })}
              disabled={busy || !changed}
            >
              {busy ? "Saving…" : "Save default provider"}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
