"use client";

import { trackEvent } from "@/components/track";

export type CustomerText = {
  id: string;
  at: string;
  direction: "in" | "out";
  label: string;
  status: string;
  body: string;
};

const STATUS_TONE: Record<string, string> = {
  sent: "badge-green",
  delivered: "badge-green",
  queued: "badge-yellow",
  received: "badge-indigo",
  skipped: "badge-slate",
  failed: "badge-red",
};

/**
 * The patient's texts from Premier Wellness (welcome, receipts, reminders,
 * card requests, appointment texts) and their replies, newest first, plus
 * which kinds of texts they agreed to. Collapsed until opened.
 */
export function CustomerTexts({ customerId, texts, consent }: { customerId: string; texts: CustomerText[]; consent: string }) {
  return (
    <div className="card-pad">
      <details
        onToggle={(e) => {
          if ((e.currentTarget as HTMLDetailsElement).open) trackEvent("ui.customer_texts.open", { target: customerId, detail: String(texts.length) });
        }}
      >
        <summary className="cursor-pointer text-sm font-semibold text-slate-900">Texts ({texts.length})</summary>
        <p className="mt-2 text-xs text-slate-500">{consent}</p>
        {texts.length === 0 ? (
          <p className="mt-2 text-sm text-slate-500">No texts yet.</p>
        ) : (
          <ol className="mt-3 space-y-3">
            {texts.map((t) => (
              <li key={t.id} className="text-sm">
                <div className="flex items-center gap-2 text-xs text-slate-500">
                  <span>{new Date(t.at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</span>
                  <span>{t.direction === "in" ? "They texted" : t.label}</span>
                  <span className={STATUS_TONE[t.status] ?? "badge-slate"}>{t.status}</span>
                </div>
                <p className={`mt-1 whitespace-pre-wrap ${t.direction === "in" ? "text-slate-900" : "text-slate-700"}`}>{t.body}</p>
              </li>
            ))}
          </ol>
        )}
      </details>
    </div>
  );
}
