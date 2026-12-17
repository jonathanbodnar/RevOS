import type { Metadata } from "next";
import { PublicShell } from "@/components/public/public-shell";
import { logPublicView } from "@/lib/public-view";
import {
  APPOINTMENT_FREQUENCY,
  BRAND,
  MARKETING_FREQUENCY,
  MARKETING_OPT_IN_CONFIRMATION,
  NO_SALE_STATEMENT,
  VERBAL_OPT_IN_CONFIRMATION,
  VERBAL_OPT_IN_SCRIPT,
} from "@/lib/sms-program";
import { TextRemindersForm } from "./form";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: `Text messages · ${BRAND}`,
  description: `Sign up for appointment reminders and offers by text from ${BRAND}.`,
};

/** The public opt-in page the A2P 10DLC campaign points carriers to. */
export default async function TextRemindersPage() {
  await logPublicView("ui.text_reminders.view");
  return (
    <PublicShell page="text_reminders">
      <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight">Text messages from {BRAND}</h1>
      <p className="mt-3 text-ink-muted leading-7">
        Sign up for appointment reminders, offers, or both. Each one is optional.
      </p>

      <section className="card-pad mt-8" aria-labelledby="what-h">
        <h2 id="what-h" className="section-title">What you can sign up for</h2>
        <h3 className="mt-4 text-sm font-semibold text-ink">Appointment texts</h3>
        <ul className="mt-2 space-y-2 text-sm leading-6 text-ink-muted list-disc pl-5">
          <li>A confirmation when you book an appointment</li>
          <li>Reminders 48 hours before, 24 hours before and on the morning of your appointment</li>
          <li>A text if your appointment is moved or cancelled</li>
        </ul>
        <p className="mt-2 text-sm leading-6 text-ink-muted">
          Message frequency varies, {APPOINTMENT_FREQUENCY}. They never include medical details.
        </p>
        <h3 className="mt-5 text-sm font-semibold text-ink">Offers</h3>
        <p className="mt-2 text-sm leading-6 text-ink-muted">
          Promotions and specials from {BRAND}, {MARKETING_FREQUENCY}.
        </p>
        <p className="mt-4 text-sm leading-6 text-ink-muted">Msg &amp; data rates may apply.</p>
      </section>

      <section className="card-pad mt-6" aria-labelledby="signup-h">
        <h2 id="signup-h" className="section-title">Sign up</h2>
        <TextRemindersForm />
      </section>

      <section className="card-pad mt-6" aria-labelledby="phone-h">
        <h2 id="phone-h" className="section-title">Signing up by phone</h2>
        <p className="mt-2 text-sm leading-6 text-ink-muted">
          When you book by phone, our scheduling team reads you this, word for word, and only signs you up if you say
          yes:
        </p>
        <blockquote className="mt-3 rounded-lg border-l-4 border-emerald-300 bg-emerald-50/60 px-4 py-3 text-sm leading-6 text-ink">
          &ldquo;{VERBAL_OPT_IN_SCRIPT}&rdquo;
        </blockquote>
        <p className="mt-3 text-sm leading-6 text-ink-muted">
          We record the date, time, staff member and phone number, and text you this confirmation:
        </p>
        <blockquote className="mt-2 rounded-lg border border-line px-4 py-3 text-sm leading-6 text-ink">&ldquo;{VERBAL_OPT_IN_CONFIRMATION}&rdquo;</blockquote>
        <p className="mt-3 text-sm leading-6 text-ink-muted">
          Offers start only if you reply YES to that text. Then we send: &ldquo;{MARKETING_OPT_IN_CONFIRMATION}&rdquo; If you
          don&apos;t reply YES, you only get appointment texts.
        </p>
      </section>

      <p className="mt-6 text-sm leading-6 text-ink-muted">{NO_SALE_STATEMENT}</p>

      <section className="mt-8 text-sm leading-6 text-ink-muted" aria-labelledby="stop-h">
        <h2 id="stop-h" className="section-title">Stopping texts</h2>
        <p className="mt-2">
          Reply <strong className="text-ink">STOP</strong> to any text from us to stop all texts. You&apos;ll get one
          message confirming you&apos;re unsubscribed, and no more after that. Reply{" "}
          <strong className="text-ink">START</strong> to sign up again, or <strong className="text-ink">HELP</strong> for
          help.
        </p>
      </section>
    </PublicShell>
  );
}
