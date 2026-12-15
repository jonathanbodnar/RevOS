"use client";

/**
 * A calendar link Google Calendar subscribes to (no Google sign-in): make it,
 * copy it, replace it, or turn it off, with the steps to add it. The routes
 * log making and turning off links; copying and opening the steps are
 * tracked here.
 */
import { useState } from "react";
import type { FeedView } from "@/lib/schedule/feeds-server";
import { formatDateTime } from "@/lib/call-center/time";
import { SCHEDULE_TIMEZONE } from "@/lib/schedule/team";
import { trackSchedule } from "./track";

export function CalendarLinkCard({
  kind,
  clinicId,
  initial,
  title,
  description,
}: {
  kind: "user" | "clinic";
  clinicId?: string;
  initial: FeedView | null;
  title: string;
  description: string;
}) {
  const [feed, setFeed] = useState<FeedView | null>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [help, setHelp] = useState(false);

  async function call(method: "POST" | "DELETE") {
    if (method === "DELETE" && !confirm("Turn this link off? Calendars that use it stop updating.")) return;
    if (method === "POST" && feed && !confirm("Make a new link? The old one stops working, so anyone using it has to add the new one.")) return;
    setBusy(true);
    setError(null);
    const res = await fetch("/api/schedule/feeds", {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind, ...(clinicId ? { clinicId } : {}) }),
    }).catch(() => null);
    const d = (res ? await res.json().catch(() => ({})) : {}) as { data?: FeedView; error?: string };
    setBusy(false);
    if (!res?.ok) {
      const msg = d.error || "Couldn't change the link. Try again.";
      setError(msg);
      trackSchedule("ui.calendar_feed.error", { target: kind, detail: msg });
      return;
    }
    setFeed(method === "POST" ? (d.data ?? null) : null);
  }

  async function copy() {
    if (!feed?.url) return;
    try {
      await navigator.clipboard.writeText(feed.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
      trackSchedule("ui.calendar_feed.copy", { target: kind });
    } catch {
      setError("Couldn't copy. Select the link and copy it by hand.");
      trackSchedule("ui.calendar_feed.error", { target: kind, detail: "copy" });
    }
  }

  return (
    <div className="card-pad space-y-3">
      <div>
        <h3 className="text-base font-semibold text-ink">{title}</h3>
        <p className="text-sm text-ink-muted mt-0.5">{description}</p>
      </div>
      {feed ? (
        <div className="space-y-2">
          {feed.url ? (
            <input className="input font-mono text-xs" readOnly value={feed.url} onFocus={(e) => e.currentTarget.select()} aria-label="Calendar link" />
          ) : (
            <p className="text-sm text-ink-muted">This link can&apos;t be shown again. Make a new one to copy it.</p>
          )}
          <div className="flex flex-wrap gap-2">
            {feed.url && (
              <button type="button" className="btn-primary" onClick={copy}>
                {copied ? "Copied" : "Copy link"}
              </button>
            )}
            <button type="button" className="btn-secondary" disabled={busy} onClick={() => call("POST")}>
              New link
            </button>
            <button type="button" className="btn-ghost" disabled={busy} onClick={() => call("DELETE")}>
              Turn off
            </button>
          </div>
          <p className="text-xs text-ink-subtle">
            {feed.lastFetchedAt ? `Last read by a calendar ${formatDateTime(feed.lastFetchedAt, SCHEDULE_TIMEZONE)} (Central).` : "No calendar has read it yet."}
          </p>
        </div>
      ) : (
        <button type="button" className="btn-primary" disabled={busy} onClick={() => call("POST")}>
          {busy ? "Making it…" : "Get a calendar link"}
        </button>
      )}
      {error && <div className="text-sm text-red-600 bg-red-50 border border-red-100 rounded-md px-3 py-2">{error}</div>}
      <div>
        <button
          type="button"
          className="btn-link text-sm"
          onClick={() => {
            setHelp((v) => !v);
            if (!help) trackSchedule("ui.calendar_feed.help_open", { target: kind });
          }}
        >
          {help ? "Hide the steps" : "How to add it to Google Calendar"}
        </button>
      </div>
      {help && (
        <ol className="list-decimal pl-5 text-sm text-ink-muted space-y-1">
          <li>Copy the link above.</li>
          <li>
            Open Google Calendar on a computer. Next to <strong>Other calendars</strong>, click <strong>+</strong>, then{" "}
            <strong>From URL</strong>.
          </li>
          <li>
            Paste the link and click <strong>Add calendar</strong>. It shows on your phone too.
          </li>
          <li>Google checks for changes every few hours, so a new booking can take a while to show.</li>
          <li>Keep the link private: anyone who has it can see these consults. Make a new link if it gets shared.</li>
        </ol>
      )}
    </div>
  );
}
