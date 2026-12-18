"use client";

/**
 * Admin → Clinics: the clinic's connect link (/connect/<token>), where the
 * clinic connects its CRM or uploads leads without a login. Copy or open the
 * live link, or make one. Turning a link off and longer links are on the
 * clinic's call center Import tab ("Manage").
 */
import Link from "next/link";
import { useState } from "react";
import { CopyButton } from "@/components/copy-button";
import { trackEvent } from "@/components/track";
import type { LiveLinkView } from "@/lib/call-center/connect-link";

/** Same on the server and in the browser, so the first render matches. */
export function linkUntil(expiresAt: string | null): string {
  if (!expiresAt) return "No end date";
  const d = new Date(expiresAt).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "America/Chicago",
  });
  return `Until ${d}`;
}

export function ConnectLinkCell({
  clinicId,
  clinicActive,
  link,
}: {
  clinicId: string;
  clinicActive: boolean;
  link: LiveLinkView | null;
}) {
  const [current, setCurrent] = useState(link);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!clinicActive) return <span className="text-xs text-slate-400">Clinic is off</span>;

  async function make() {
    const replace = !!current;
    if (replace && !confirm("Make a new link? The current link stops working.")) return;
    trackEvent("ui.admin_clinics.link_make", { target: clinicId, detail: replace ? "replace" : "new" });
    setBusy(true);
    setError(null);
    let message: string | null = null;
    try {
      const res = await fetch(`/api/call-center/${clinicId}/connect-links`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        link?: { id: string; url: string; expiresAt: string | null };
      };
      if (!res.ok || !json.link) message = json.error || "Couldn't make the link.";
      else setCurrent({ id: json.link.id, url: json.link.url, expiresAt: json.link.expiresAt, lastUsedAt: null });
    } catch {
      message = "Lost the connection. Try again.";
    }
    if (message) {
      setError(message);
      trackEvent("ui.admin_clinics.link_error", { target: clinicId, detail: message });
    }
    setBusy(false);
  }

  const manage = (
    <Link href={`/call-center/${clinicId}/import#clinic-link`} className="text-brand-600 hover:underline">
      Manage
    </Link>
  );

  return (
    <div className="space-y-1 min-w-[15rem]">
      {current?.url ? (
        <>
          <div className="flex items-center gap-2">
            <a
              href={current.url}
              target="_blank"
              rel="noopener noreferrer"
              title={current.url}
              onClick={() => trackEvent("ui.admin_clinics.link_open", { target: clinicId })}
              className="block max-w-[12rem] truncate font-mono text-xs text-brand-600 hover:underline"
            >
              {current.url.replace(/^https?:\/\//, "")}
            </a>
            <CopyButton
              value={current.url}
              onCopied={() => trackEvent("ui.admin_clinics.link_copy", { target: clinicId })}
            />
          </div>
          <div className="text-xs text-slate-500">
            {linkUntil(current.expiresAt)} · {manage}
          </div>
        </>
      ) : (
        <div className="flex items-center gap-2">
          <button type="button" className="btn-secondary" disabled={busy} onClick={() => void make()}>
            {busy ? "Making…" : current ? "Make a new link" : "Make link"}
          </button>
          {current && <span className="text-xs text-red-600">Can&apos;t show the current link.</span>}
        </div>
      )}
      {error && <p className="text-xs text-red-600">{error}</p>}
    </div>
  );
}
