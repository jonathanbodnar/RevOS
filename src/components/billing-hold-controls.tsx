"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { trackEvent } from "@/components/track";
import type { HeldPlanView, HoldCardView } from "@/lib/disputes/billing-hold";

const day = (iso: string | null) =>
  iso ? new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }) : "—";

/**
 * Billing held for a card dispute (src/lib/disputes/billing-hold.ts): the
 * held plans with Resume, and the blocked cards with Unblock. Who may do
 * what comes from the page; the routes check it again.
 */
export function BillingHoldControls({
  where,
  plans,
  cards,
  canResume,
  canUnblock,
  compact = false,
}: {
  where: "patient" | "disputes";
  plans: HeldPlanView[];
  cards: HoldCardView[];
  canResume: boolean;
  canUnblock: boolean;
  compact?: boolean;
}) {
  const blocked = cards.filter((c) => c.blocked);
  if (!plans.length && !blocked.length) return null;
  return (
    <div className={compact ? "space-y-1 text-xs" : "rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"}>
      {!compact && <div className="font-semibold">Billing on hold · card disputed</div>}
      {plans.map((p) => (
        <HeldPlan key={`${p.kind}:${p.id}`} plan={p} cards={cards} canResume={canResume} where={where} compact={compact} />
      ))}
      {blocked.map((c) => (
        <BlockedCard key={c.id} card={c} canUnblock={canUnblock} where={where} />
      ))}
      {!compact && (
        <div className="mt-1 text-xs text-amber-800">
          The bank has a dispute on this patient&apos;s card, so RevOS stopped charging it. {canResume ? "Resume a plan on another card (or after the dispute is settled) when they should keep paying." : "RevOS billing will resume it if they should keep paying."}
        </div>
      )}
    </div>
  );
}

function HeldPlan({ plan, cards, canResume, where, compact }: { plan: HeldPlanView; cards: HoldCardView[]; canResume: boolean; where: string; compact: boolean }) {
  const router = useRouter();
  const usable = cards.filter((c) => !c.blocked);
  const [open, setOpen] = useState(false);
  const [nextDay, setNextDay] = useState(plan.defaultDay);
  const [cardId, setCardId] = useState(usable.find((c) => c.id === plan.cardId)?.id ?? usable[0]?.id ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setSaving(true);
    setError(null);
    trackEvent("ui.billing_hold.resume_save", { target: plan.id, detail: where });
    try {
      const res = await fetch("/api/admin/billing-holds/resume", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: plan.kind, id: plan.id, nextDay, paymentMethodId: cardId || null }),
      });
      const j = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(j.error || "Couldn't resume it. Try again.");
      setOpen(false);
      router.refresh();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Couldn't resume it. Try again.";
      setError(msg);
      trackEvent("ui.billing_hold.error", { target: plan.id, detail: msg });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={compact ? "" : "mt-1"}>
      <span className="font-medium">On hold — card disputed:</span> {plan.label}
      {plan.dueOn ? ` · was due ${day(plan.dueOn)}` : ""} · held {day(plan.heldOn)}
      {canResume && !open && (
        <button
          type="button"
          className="btn-ghost ml-2 px-2 py-0.5 text-xs"
          onClick={() => {
            setOpen(true);
            trackEvent("ui.billing_hold.resume_open", { target: plan.id, detail: where });
          }}
        >
          Resume
        </button>
      )}
      {open && (
        <div className="mt-1 flex flex-wrap items-end gap-2 rounded border border-amber-200 bg-white p-2 text-xs text-slate-700">
          <label className="flex flex-col">
            Next billing date
            <input type="date" className="input py-0.5 text-xs" value={nextDay} onChange={(e) => setNextDay(e.target.value)} />
          </label>
          <label className="flex flex-col">
            Card
            <select className="input py-0.5 text-xs" value={cardId} onChange={(e) => setCardId(e.target.value)}>
              {!usable.length && <option value="">No card without a dispute</option>}
              {usable.map((c) => (
                <option key={c.id} value={c.id}>
                  ••{c.last4 ?? "????"}
                </option>
              ))}
            </select>
          </label>
          <button type="button" className="btn-primary px-2 py-0.5 text-xs" disabled={saving || !cardId} onClick={save}>
            {saving ? "Saving…" : "Resume billing"}
          </button>
          <button
            type="button"
            className="btn-ghost px-2 py-0.5 text-xs"
            disabled={saving}
            onClick={() => {
              setOpen(false);
              setError(null);
              trackEvent("ui.billing_hold.resume_cancel", { target: plan.id, detail: where });
            }}
          >
            Cancel
          </button>
          {!usable.length && <div className="w-full text-amber-800">Add a new card for the patient first: the disputed one can&apos;t be used.</div>}
          {error && <div className="w-full text-red-700">{error}</div>}
        </div>
      )}
    </div>
  );
}

function BlockedCard({ card, canUnblock, where }: { card: HoldCardView; canUnblock: boolean; where: string }) {
  const router = useRouter();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function unblock() {
    if (!window.confirm(`Unblock card ••${card.last4 ?? "????"}? RevOS may charge it again. Its held plans stay on hold until someone resumes them.`)) {
      trackEvent("ui.billing_hold.unblock_cancel", { target: card.id, detail: where });
      return;
    }
    setSaving(true);
    setError(null);
    trackEvent("ui.billing_hold.unblock", { target: card.id, detail: where });
    try {
      const res = await fetch("/api/admin/billing-holds/unblock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paymentMethodId: card.id }),
      });
      const j = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(j.error || "Couldn't unblock it. Try again.");
      router.refresh();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Couldn't unblock it. Try again.";
      setError(msg);
      trackEvent("ui.billing_hold.error", { target: card.id, detail: msg });
    } finally {
      setSaving(false);
    }
  }
  return (
    <div>
      <span className="font-medium">Blocked card:</span> ••{card.last4 ?? "????"} (disputed; RevOS won&apos;t charge it)
      {canUnblock && (
        <button type="button" className="btn-ghost ml-2 px-2 py-0.5 text-xs" disabled={saving} onClick={unblock}>
          {saving ? "Unblocking…" : "Unblock card"}
        </button>
      )}
      {error && <div className="text-red-700">{error}</div>}
    </div>
  );
}
