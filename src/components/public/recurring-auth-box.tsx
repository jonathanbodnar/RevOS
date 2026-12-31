"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { trackPublic, type RecurringAuthMode } from "@/components/public/track";
import type { RecurringPlanKind } from "@/lib/recurring-auth";

/**
 * The recurring-billing box (src/lib/recurring-auth): the exact wording the
 * server checks, unticked until the payer ticks it. Records one view per page
 * view (the first time it shows) and every tick.
 */
export function RecurringAuthBox({
  text,
  plan,
  sessionId,
  mode,
  checked,
  disabled,
  onChange,
}: {
  text: string;
  plan: RecurringPlanKind;
  sessionId: string;
  mode: RecurringAuthMode;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  const seen = useRef(false);
  useEffect(() => {
    if (seen.current) return;
    seen.current = true;
    trackPublic({ action: "ui.pay.recurring_auth.view", session: sessionId, mode, plan });
  }, [sessionId, mode, plan]);

  return (
    <label className="flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-50/60 p-3 text-xs text-slate-700">
      <input
        type="checkbox"
        className="mt-0.5"
        checked={checked}
        disabled={disabled}
        onChange={(e) => {
          onChange(e.target.checked);
          trackPublic({ action: "ui.pay.recurring_auth.toggle", session: sessionId, mode, checked: e.target.checked });
        }}
        aria-describedby="recurring-auth-text"
      />
      <span id="recurring-auth-text">{text}</span>
    </label>
  );
}

/**
 * The card form, covered until the box is ticked. The card form's own button
 * is inside Fortis's frame (it can't be disabled from here), so a cover stops
 * the card being submitted; tapping it records the attempt.
 */
export function RecurringAuthGate({
  locked,
  sessionId,
  mode,
  children,
}: {
  locked: boolean;
  sessionId: string;
  mode: RecurringAuthMode;
  children: ReactNode;
}) {
  const lastBlocked = useRef(0);
  return (
    <div className="relative">
      {children}
      {locked && (
        <button
          type="button"
          className="absolute inset-0 z-10 flex items-center justify-center bg-white/75 px-4 text-sm font-medium text-slate-700"
          onClick={() => {
            // One record per few seconds, however many taps.
            if (Date.now() - lastBlocked.current < 3000) return;
            lastBlocked.current = Date.now();
            trackPublic({ action: "ui.pay.recurring_auth.blocked", session: sessionId, mode, at: "card_form" });
          }}
        >
          <span className="rounded-md bg-white px-3 py-2 shadow-sm ring-1 ring-slate-200">
            Tick the box above to agree to the later payments, then enter your card.
          </span>
        </button>
      )}
    </div>
  );
}
