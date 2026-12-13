import type { Metadata } from "next";
import Image from "next/image";
import { redirect } from "next/navigation";
import { getSession } from "@/lib/session";
import { homePathFor } from "@/lib/roles";
import { logPublicView } from "@/lib/public-view";
import { REVOS_PLATFORM_URL, SiteFooter, SiteHeader } from "@/components/public/site-chrome";
import { TrackedLink } from "@/components/public/tracked-link";
import { PremierWellnessMark } from "@/components/public/logo";
import { BRAND, OPT_IN_PATH, SUPPORT_EMAIL, SUPPORT_PHONE } from "@/lib/sms-program";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: `${BRAND} · Scheduling, reminders and billing for partner clinics`,
  description: `${BRAND} schedules appointments, sends appointment reminders and handles payments and memberships for the wellness clinics we partner with. A RevOS service.`,
};

/**
 * revosportal.com. Signed-in staff go straight to their dashboard. Everyone
 * else gets the public Premier Wellness site: Telnyx and the carriers check
 * that the brand on the text campaign has a working website (rejection 804,
 * December 2026), and before this the root only showed a login form.
 *
 * Every claim here is already on the live text, privacy and terms pages.
 */
export default async function Home() {
  const session = await getSession();
  if (session?.user) redirect(homePathFor(session.user.originalRole));
  await logPublicView("ui.home.view");

  return (
    <div className="min-h-screen flex flex-col bg-white text-ink">
      <SiteHeader page="home" />
      <main className="flex-1">
        <Hero />
        <Services />
        <HowItWorks />
        <TextsBand />
        <ForClinics />
        <Contact />
      </main>
      <SiteFooter page="home" />
    </div>
  );
}

function Hero() {
  return (
    <section className="relative overflow-hidden border-b border-line bg-gradient-to-b from-emerald-50/70 via-white to-white">
      <div className="mx-auto grid max-w-6xl items-center gap-12 px-4 sm:px-6 py-16 sm:py-24 lg:grid-cols-2">
        <div>
          <p className="inline-flex items-center gap-2 rounded-full border border-emerald-200 bg-white px-3 py-1 text-xs font-medium text-emerald-800">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-600" aria-hidden="true" />
            The patient service behind our partner clinics
          </p>
          <h1 className="mt-5 text-4xl sm:text-5xl font-semibold tracking-tight leading-[1.1]">
            Your clinic visits, booked, remembered and taken care of.
          </h1>
          <p className="mt-5 max-w-xl text-lg leading-8 text-ink-muted">
            {BRAND} schedules consultations, sends appointment reminders and handles payments and monthly memberships
            for the wellness clinics we partner with.
          </p>
          <div className="mt-8 flex flex-wrap gap-3">
            <TrackedLink href={OPT_IN_PATH} from="home" to="text_reminders" className="btn-primary !px-5 !py-2.5">
              Get text reminders
            </TrackedLink>
            <TrackedLink href="#contact" from="home" to="contact" className="btn-secondary !px-5 !py-2.5">
              Contact us
            </TrackedLink>
          </div>
          <p className="mt-6 text-sm text-ink-subtle">
            Clinic staff?{" "}
            <TrackedLink href="/login" from="home" to="sign_in" className="font-medium text-ink underline underline-offset-4">
              Sign in to RevOS
            </TrackedLink>
          </p>
        </div>
        <PhoneMock />
      </div>
    </section>
  );
}

/** A phone showing the real reminder wording (src/lib/texting/messages.ts). */
function PhoneMock() {
  return (
    <div className="relative mx-auto w-full max-w-sm" aria-label="Sample appointment reminder texts">
      <div className="absolute -inset-6 -z-10 rounded-[3rem] bg-emerald-100/50 blur-2xl" aria-hidden="true" />
      <div className="rounded-[2.5rem] border border-line bg-white p-3 shadow-xl shadow-emerald-900/10">
        <div className="rounded-[2rem] bg-surface-base px-4 pb-6 pt-4">
          <div className="flex items-center gap-2.5 border-b border-line pb-3">
            <PremierWellnessMark className="h-7 w-7" />
            <div>
              <p className="text-sm font-semibold leading-tight">{BRAND}</p>
              <p className="text-[11px] text-ink-subtle">Text message</p>
            </div>
          </div>
          <div className="mt-4 space-y-3 text-[13px] leading-5">
            <Bubble>
              {BRAND}: Reminder, you have an appointment at your clinic tomorrow, Jan 8 at 10:30 AM. Reply YES to
              confirm. Reply STOP to opt out.
            </Bubble>
            <Bubble mine>YES</Bubble>
            <Bubble>
              {BRAND}: Thanks, you&apos;re confirmed for Thu, Jan 8 at 10:30 AM at your clinic. Reply STOP to opt out.
            </Bubble>
          </div>
          <p className="mt-4 text-center text-[11px] text-ink-subtle">Sample messages</p>
        </div>
      </div>
    </div>
  );
}

function Bubble({ mine, children }: { mine?: boolean; children: React.ReactNode }) {
  return (
    <div className={`flex ${mine ? "justify-end" : "justify-start"}`}>
      <p
        className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 ${
          mine ? "rounded-br-md bg-emerald-700 text-white" : "rounded-bl-md bg-white text-ink border border-line"
        }`}
      >
        {children}
      </p>
    </div>
  );
}

const SERVICES = [
  {
    title: "Appointment scheduling",
    body: "Our scheduling team books and confirms consultations for our partner clinics, so you get a time that works.",
    icon: (
      <path d="M7 3v3m10-3v3M4 9h16M5 5h14a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm4 9 2 2 4-4" />
    ),
  },
  {
    title: "Text reminders",
    body: "Patients who sign up get a booking confirmation and reminders before each visit, and can confirm with a reply.",
    icon: <path d="M4 5h16v11H8l-4 4V5Zm4 4h8m-8 3h5" />,
  },
  {
    title: "Payments and memberships",
    body: "We process payments and monthly memberships for our partner clinics' patients, and help with billing questions.",
    icon: <path d="M3 7h18v10H3V7Zm0 3h18M7 14h3" />,
  },
];

function Services() {
  return (
    <section id="services" className="scroll-mt-20 py-20 sm:py-24">
      <div className="mx-auto max-w-6xl px-4 sm:px-6">
        <SectionHeading eyebrow="What we do" title="One team for scheduling, reminders and billing" />
        <div className="mt-12 grid gap-5 md:grid-cols-3">
          {SERVICES.map((s) => (
            <div key={s.title} className="rounded-2xl border border-line bg-white p-7 shadow-sm">
              <span className="inline-flex h-11 w-11 items-center justify-center rounded-xl bg-emerald-50 text-emerald-700">
                <svg viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  {s.icon}
                </svg>
              </span>
              <h3 className="mt-5 text-lg font-semibold">{s.title}</h3>
              <p className="mt-2 text-sm leading-6 text-ink-muted">{s.body}</p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

const STEPS = [
  { title: "Book your consultation", body: "Our scheduling team helps you book a consultation at one of our partner clinics." },
  { title: "Get your reminders", body: "Sign up for texts and we confirm your booking and remind you before your visit." },
  { title: "Simple billing", body: `Payments and your monthly membership are handled by ${BRAND}, and our team is here for questions.` },
];

function HowItWorks() {
  return (
    <section id="how-it-works" className="scroll-mt-20 border-y border-line bg-surface-base py-20 sm:py-24">
      <div className="mx-auto max-w-6xl px-4 sm:px-6">
        <SectionHeading eyebrow="How it works" title="From your first call to your monthly membership" />
        <ol className="mt-12 grid gap-8 md:grid-cols-3">
          {STEPS.map((s, i) => (
            <li key={s.title} className="relative">
              <span className="flex h-10 w-10 items-center justify-center rounded-full bg-ink text-sm font-semibold text-white">
                {i + 1}
              </span>
              <h3 className="mt-4 text-lg font-semibold">{s.title}</h3>
              <p className="mt-2 text-sm leading-6 text-ink-muted">{s.body}</p>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

function TextsBand() {
  return (
    <section className="py-20 sm:py-24">
      <div className="mx-auto max-w-6xl px-4 sm:px-6">
        <div className="grid gap-8 rounded-3xl bg-emerald-700 px-6 py-10 text-white sm:px-10 md:grid-cols-[1.4fr_1fr] md:items-center">
          <div>
            <h2 className="text-2xl sm:text-3xl font-semibold tracking-tight">Never miss an appointment</h2>
            <p className="mt-3 max-w-xl leading-7 text-emerald-50">
              Sign up for appointment reminders, offers, or both by text. Each is optional. Msg &amp; data rates may
              apply. Reply STOP to opt out or HELP for help at any time.
            </p>
          </div>
          <div className="md:text-right">
            <TrackedLink
              href={OPT_IN_PATH}
              from="home"
              to="text_reminders"
              className="btn inline-flex bg-white !px-5 !py-2.5 font-medium text-emerald-800 hover:bg-emerald-50"
            >
              Sign up for texts
            </TrackedLink>
          </div>
        </div>
      </div>
    </section>
  );
}

function ForClinics() {
  return (
    <section id="clinics" className="scroll-mt-20 bg-ink py-20 sm:py-24 text-white">
      <div className="mx-auto grid max-w-6xl gap-10 px-4 sm:px-6 md:grid-cols-2 md:items-center">
        <div>
          <p className="text-sm font-medium text-emerald-300">For partner clinics and staff</p>
          <h2 className="mt-3 text-3xl font-semibold tracking-tight">Powered by RevOS</h2>
          <p className="mt-4 max-w-lg leading-7 text-white/70">
            RevOS is the platform behind {BRAND}. Our partner clinics and team use it to manage scheduling, patient
            billing and memberships in one place.
          </p>
          <div className="mt-8 flex flex-wrap gap-3">
            <TrackedLink href="/login" from="home" to="sign_in" className="btn inline-flex bg-white !px-5 !py-2.5 text-ink hover:bg-white/90">
              Staff sign in
            </TrackedLink>
            <TrackedLink
              href={REVOS_PLATFORM_URL}
              from="home"
              to="revos_platform"
              className="btn inline-flex border border-white/25 !px-5 !py-2.5 text-white hover:bg-white/10"
            >
              About RevOS
            </TrackedLink>
          </div>
        </div>
        <div className="flex justify-center md:justify-end">
          <div className="rounded-3xl border border-white/10 bg-white/5 px-12 py-10">
            <Image
              src="/logogrey.png"
              alt="RevOS"
              width={240}
              height={80}
              loading="eager"
              className="h-16 w-auto brightness-0 invert"
            />
          </div>
        </div>
      </div>
    </section>
  );
}

function Contact() {
  const phoneHref = SUPPORT_PHONE ? `tel:+1${SUPPORT_PHONE.replace(/\D/g, "")}` : null;
  return (
    <section id="contact" className="scroll-mt-20 py-20 sm:py-24">
      <div className="mx-auto max-w-6xl px-4 sm:px-6">
        <SectionHeading eyebrow="Contact" title="Questions about an appointment, a payment or your membership?" />
        <div className="mt-10 grid gap-5 sm:grid-cols-2">
          {SUPPORT_PHONE && phoneHref && (
            <TrackedLink href={phoneHref} from="home" to="phone" className="group rounded-2xl border border-line p-7 hover:border-emerald-300 hover:bg-emerald-50/40">
              <p className="text-sm text-ink-subtle">Call us</p>
              <p className="mt-1 text-xl font-semibold whitespace-nowrap group-hover:text-emerald-800">{SUPPORT_PHONE}</p>
            </TrackedLink>
          )}
          {SUPPORT_EMAIL && (
            <TrackedLink href={`mailto:${SUPPORT_EMAIL}`} from="home" to="email" className="group rounded-2xl border border-line p-7 hover:border-emerald-300 hover:bg-emerald-50/40">
              <p className="text-sm text-ink-subtle">Email us</p>
              <p className="mt-1 text-xl font-semibold break-all group-hover:text-emerald-800">{SUPPORT_EMAIL}</p>
            </TrackedLink>
          )}
        </div>
      </div>
    </section>
  );
}

function SectionHeading({ eyebrow, title }: { eyebrow: string; title: string }) {
  return (
    <div className="max-w-2xl">
      <p className="text-sm font-medium text-emerald-700">{eyebrow}</p>
      <h2 className="mt-2 text-3xl sm:text-4xl font-semibold tracking-tight">{title}</h2>
    </div>
  );
}
