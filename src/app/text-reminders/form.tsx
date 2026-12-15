"use client";

import { useState } from "react";
import { TrackedLink } from "@/components/public/tracked-link";
import { trackPublic } from "@/components/public/track";
import { usMobile } from "@/lib/phone";
import {
  ACCOUNT_DISCLOSURE_BODY,
  ACCOUNT_DISCLOSURE_VERSION,
  APPOINTMENT_DISCLOSURE_BODY,
  BRAND,
  DISCLOSURE_VERSION,
  MARKETING_DISCLOSURE_BODY,
  PRIVACY_PATH,
  TERMS_PATH,
} from "@/lib/sms-program";

type Box = "appointments" | "marketing" | "billing";
type ErrorReason = "missing_name" | "invalid_phone" | "rate_limited" | "stale_page" | "server" | "network";

const policyLink = "font-medium text-ink underline underline-offset-2";

export function TextRemindersForm() {
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [phone, setPhone] = useState("");
  const [boxes, setBoxes] = useState<Record<Box, boolean>>({ appointments: false, marketing: false, billing: false });
  const [website, setWebsite] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ appointments: boolean; marketing: boolean; billing: boolean; phone: string } | null>(null);

  const fail = (reason: ErrorReason, message: string) => {
    setError(message);
    trackPublic({ action: "ui.text_reminders.error", reason });
  };

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!firstName.trim() || !lastName.trim()) return fail("missing_name", "Please enter your first and last name.");
    if (!usMobile(phone)) return fail("invalid_phone", "Enter a 10-digit US mobile number.");
    setSaving(true);
    try {
      const res = await fetch("/api/public/sms-consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          firstName,
          lastName,
          phone,
          ...boxes,
          website,
          disclosureVersion: DISCLOSURE_VERSION,
          accountDisclosureVersion: ACCOUNT_DISCLOSURE_VERSION,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string; phone?: string };
      if (!res.ok) {
        const reason: ErrorReason =
          res.status === 429
            ? "rate_limited"
            : res.status === 409
              ? "stale_page"
              : res.status === 400
                ? /mobile/i.test(body.error ?? "") ? "invalid_phone" : "missing_name"
                : "server";
        return fail(reason, body.error || "We couldn't save that. Please try again.");
      }
      setDone({ ...boxes, phone: body.phone ?? phone });
    } catch {
      fail("network", "We couldn't reach our server. Check your connection and try again.");
    } finally {
      setSaving(false);
    }
  }

  if (done) {
    const kinds = [done.appointments && "about your appointments", done.billing && "about your plan", done.marketing && "with occasional offers"].filter(
      Boolean,
    ) as string[];
    const what = kinds.length > 1 ? `${kinds.slice(0, -1).join(", ")} and ${kinds[kinds.length - 1]}` : kinds[0] ?? "";
    const any = done.appointments || done.marketing || done.billing;
    return (
      <div className="mt-4" role="status">
        <p className="text-base font-semibold text-ink">{any ? "You're signed up" : "Saved"}</p>
        <p className="mt-1 text-sm leading-6 text-ink-muted">
          {any
            ? `${BRAND} will text ${done.phone} ${what}. Reply STOP to any text to opt out, or HELP for help.`
            : `We won't text ${done.phone}. You can come back to this page any time to sign up.`}
        </p>
      </div>
    );
  }

  const box = (key: Box, body: string) => (
    <div className="flex items-start gap-3 rounded-xl border border-line bg-surface-base p-4">
      <input
        id={`tr-${key}`}
        type="checkbox"
        className="mt-1 h-4 w-4 shrink-0 accent-black"
        checked={boxes[key]}
        onChange={(e) => {
          const checked = e.target.checked;
          setBoxes((b) => ({ ...b, [key]: checked }));
          trackPublic({ action: "ui.text_reminders.consent_toggle", box: key, checked });
        }}
      />
      <label htmlFor={`tr-${key}`} className="text-sm leading-6 text-ink">
        {body} See our{" "}
        <TrackedLink href={PRIVACY_PATH} from="text_reminders" to="privacy" newTab className={policyLink}>
          Privacy Policy
        </TrackedLink>{" "}
        and{" "}
        <TrackedLink href={TERMS_PATH} from="text_reminders" to="terms" newTab className={policyLink}>
          Terms
        </TrackedLink>
        .
      </label>
    </div>
  );

  return (
    <form onSubmit={submit} noValidate className="mt-4 space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label htmlFor="tr-first" className="label">First name</label>
          <input
            id="tr-first"
            className="input"
            autoComplete="given-name"
            maxLength={60}
            value={firstName}
            onChange={(e) => setFirstName(e.target.value)}
          />
        </div>
        <div>
          <label htmlFor="tr-last" className="label">Last name</label>
          <input
            id="tr-last"
            className="input"
            autoComplete="family-name"
            maxLength={60}
            value={lastName}
            onChange={(e) => setLastName(e.target.value)}
          />
        </div>
      </div>
      <div>
        <label htmlFor="tr-phone" className="label">Mobile number</label>
        <input
          id="tr-phone"
          className="input"
          type="tel"
          inputMode="tel"
          autoComplete="tel-national"
          placeholder="(555) 555-0123"
          maxLength={20}
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
          aria-describedby="tr-phone-help"
        />
        <p id="tr-phone-help" className="help-text">US mobile numbers only.</p>
      </div>

      {/* Off-screen trap for form-filling bots; people never see or tab to it. */}
      <div className="absolute -left-[10000px] h-px w-px overflow-hidden" aria-hidden="true">
        <label htmlFor="tr-website">Website</label>
        <input id="tr-website" tabIndex={-1} autoComplete="off" value={website} onChange={(e) => setWebsite(e.target.value)} />
      </div>

      {box("appointments", APPOINTMENT_DISCLOSURE_BODY)}
      {box("billing", ACCOUNT_DISCLOSURE_BODY)}
      {box("marketing", MARKETING_DISCLOSURE_BODY)}
      <p className="help-text !mt-2">Every box is optional. We only send the kinds of texts you check.</p>

      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}

      <button type="submit" className="btn-primary w-full sm:w-auto" disabled={saving}>
        {saving ? "Saving…" : "Submit"}
      </button>
    </form>
  );
}
