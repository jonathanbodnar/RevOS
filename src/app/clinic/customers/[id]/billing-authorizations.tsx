"use client";

import { trackEvent } from "@/components/track";

export type BillingAuthView = {
  id: string;
  /** Already formatted on the server ("Dec 31, 2026, 2:05 PM"). */
  when: string;
  version: string;
  text: string;
  context: "checkout" | "card_update";
};

/**
 * The patient's recurring-billing authorizations (src/lib/recurring-auth):
 * the box they ticked at checkout or with a new card, word for word. Banks
 * ask for this in a "cancelled recurring payment" dispute.
 */
export function BillingAuthorizations({
  customerId,
  items,
  uncovered,
}: {
  customerId: string;
  items: BillingAuthView[];
  /** Active plans no authorization on file covers (started before the box). */
  uncovered: number;
}) {
  return (
    <div className="card-pad">
      <h3 className="text-sm font-semibold text-slate-900 mb-2">Billing authorization</h3>
      {items.length === 0 ? (
        <p className="text-sm text-slate-500">
          No billing authorization on file. Plans started before Dec 31, 2026 had no recurring-billing box.
        </p>
      ) : (
        <ul className="space-y-2">
          {items.map((a) => (
            <li key={a.id} className="text-sm text-slate-700">
              <details
                onToggle={(e) => {
                  if ((e.currentTarget as HTMLDetailsElement).open) {
                    trackEvent("ui.patient.billing_auth.open", { target: customerId, detail: a.context });
                  }
                }}
              >
                <summary className="cursor-pointer">
                  Agreed to recurring billing on {a.when} (v{a.version})
                  {a.context === "card_update" ? " · with a new card" : ""}
                  <span className="text-xs text-slate-400"> · view the wording</span>
                </summary>
                <p className="mt-2 rounded-md bg-slate-50 p-3 text-xs text-slate-600 whitespace-pre-wrap">{a.text}</p>
              </details>
            </li>
          ))}
        </ul>
      )}
      {items.length > 0 && uncovered > 0 && (
        <p className="text-xs text-slate-500 mt-2">
          {uncovered} active plan{uncovered === 1 ? "" : "s"} with no billing authorization on file.
        </p>
      )}
    </div>
  );
}
