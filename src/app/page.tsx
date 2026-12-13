import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getSession } from "@/lib/session";
import { homePathFor } from "@/lib/roles";
import { logPublicView } from "@/lib/public-view";
import { PublicShell } from "@/components/public/public-shell";
import { ContactOptions } from "@/components/public/contact";
import { TrackedLink } from "@/components/public/tracked-link";
import { BRAND, OPT_IN_PATH } from "@/lib/sms-program";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: `${BRAND} · Scheduling, reminders and billing for partner clinics`,
  description: `${BRAND} schedules appointments, sends appointment reminders and handles payments and memberships for the wellness clinics we partner with. A RevOS service.`,
};

const link = "font-medium text-ink underline underline-offset-2";

/**
 * revosportal.com. Signed-in staff go straight to their dashboard. Everyone
 * else gets the public Premier Wellness page: carriers and Telnyx check that
 * the brand on the text campaign has a working website (rejection 804,
 * December 2026), and before this the root only showed a login form.
 */
export default async function Home() {
  const session = await getSession();
  if (session?.user) redirect(homePathFor(session.user.originalRole));
  await logPublicView("ui.home.view");

  return (
    <PublicShell page="home">
      <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight">{BRAND}</h1>
      <p className="mt-3 text-lg leading-8 text-ink">
        Scheduling, appointment reminders and billing for the wellness clinics we partner with.
      </p>
      <p className="mt-3 text-ink-muted leading-7">
        {BRAND} is the patient-facing service of RevOS. When you book with one of our partner clinics, our team may
        schedule your visit, remind you about it, and take care of your payments and monthly membership.
      </p>

      <section className="mt-8 grid gap-4 sm:grid-cols-3" aria-label="What we do">
        <div className="card-pad">
          <h2 className="text-sm font-semibold text-ink">Appointment scheduling</h2>
          <p className="mt-2 text-sm leading-6 text-ink-muted">
            Our scheduling team books and confirms consultations for our partner clinics.
          </p>
        </div>
        <div className="card-pad">
          <h2 className="text-sm font-semibold text-ink">Text reminders</h2>
          <p className="mt-2 text-sm leading-6 text-ink-muted">
            Patients who sign up get a booking confirmation and reminders before each visit.
          </p>
        </div>
        <div className="card-pad">
          <h2 className="text-sm font-semibold text-ink">Payments and memberships</h2>
          <p className="mt-2 text-sm leading-6 text-ink-muted">
            We process payments and monthly memberships for our partner clinics&apos; patients.
          </p>
        </div>
      </section>

      <section className="card-pad mt-6" aria-labelledby="texts-h">
        <h2 id="texts-h" className="section-title">Texts from {BRAND}</h2>
        <p className="mt-2 text-sm leading-6 text-ink-muted">
          Get appointment reminders, offers, or both by text. Each is optional, and you can reply STOP at any time.{" "}
          <TrackedLink href={OPT_IN_PATH} from="home" to="text_reminders" className={link}>
            Sign up for texts
          </TrackedLink>
          .
        </p>
      </section>

      <section className="card-pad mt-6" aria-labelledby="contact-h">
        <h2 id="contact-h" className="section-title">Contact us</h2>
        <p className="mt-2 text-sm leading-6 text-ink-muted">
          Questions about an appointment, a payment or your membership? You can{" "}
          <ContactOptions page="home" className={link} />.
        </p>
      </section>

      <section className="mt-8 text-sm leading-6 text-ink-muted" aria-labelledby="staff-h">
        <h2 id="staff-h" className="section-title">For partner clinics and staff</h2>
        <p className="mt-2">
          Our partner clinics and team use{" "}
          <TrackedLink href="https://revosplatform.com" from="home" to="revos_platform" className={link}>
            RevOS
          </TrackedLink>{" "}
          to manage scheduling and billing.{" "}
          <TrackedLink href="/login" from="home" to="sign_in" className={link}>
            Staff sign in
          </TrackedLink>
          .
        </p>
      </section>
    </PublicShell>
  );
}
