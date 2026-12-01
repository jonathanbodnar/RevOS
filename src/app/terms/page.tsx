import type { Metadata } from "next";
import { ContactOptions, contactText } from "@/components/public/contact";
import { H2, LegalTitle, P, UL } from "@/components/public/legal";
import { PublicShell } from "@/components/public/public-shell";
import { TrackedLink } from "@/components/public/tracked-link";
import { logPublicView } from "@/lib/public-view";
import {
  APPOINTMENT_FREQUENCY,
  BRAND,
  MARKETING_FREQUENCY,
  OPT_IN_PATH,
  PRIVACY_PATH,
} from "@/lib/sms-program";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: `Terms · ${BRAND}`,
  description: `Terms for text messages from ${BRAND} and this website.`,
};

const link = "font-medium text-ink underline underline-offset-2";

export default async function TermsPage() {
  await logPublicView("ui.terms.view");
  return (
    <PublicShell page="terms">
      <LegalTitle>Terms and Conditions</LegalTitle>
      <P>These terms cover text messages from {BRAND} and your use of this website.</P>

      <H2 id="text-messaging">Text messages</H2>
      <UL>
        <li>
          <strong className="text-ink">Program:</strong> {BRAND} sends two kinds of texts, each only to people who opt
          in to it. <em>Appointment texts</em> are confirmations, reminders 48 hours before, 24 hours before and on the
          morning of each appointment, and notices when an appointment is rescheduled or cancelled. <em>Offers</em> are
          recurring automated marketing texts with promotions and specials from {BRAND}.
        </li>
        <li>
          <strong className="text-ink">Signing up:</strong> for appointment texts, check the appointment box on our{" "}
          <TrackedLink href={OPT_IN_PATH} from="terms" to="text_reminders" className={link}>
            text sign-up page
          </TrackedLink>{" "}
          or tell our scheduling team when you book. For offers, check the offers box on the same page. Consent is not a
          condition of purchase.
        </li>
        <li>
          <strong className="text-ink">Frequency:</strong> appointment texts vary, {APPOINTMENT_FREQUENCY}. Offers are{" "}
          {MARKETING_FREQUENCY}.
        </li>
        <li>
          <strong className="text-ink">Cost:</strong> message and data rates may apply. Ask your wireless carrier about
          your plan.
        </li>
        <li>
          <strong className="text-ink">Stopping texts:</strong> reply STOP (or STOPALL, UNSUBSCRIBE, CANCEL, END or QUIT)
          to any text to stop all texts from us. You&apos;ll receive one text confirming you&apos;re unsubscribed, and
          no more after that. To sign up again, reply START.
        </li>
        <li>
          <strong className="text-ink">Help:</strong> reply HELP to any text{contactText() && `, or ${contactText()}`}.
        </li>
        <li>Carriers are not liable for delayed or undelivered messages.</li>
        <li>
          Our texts don&apos;t include medical advice or details of your treatment. For medical questions, contact your
          provider. In an emergency, call 911.
        </li>
        <li>
          <strong className="text-ink">Privacy:</strong> see our{" "}
          <TrackedLink href={PRIVACY_PATH} from="terms" to="privacy" className={link}>
            Privacy Policy
          </TrackedLink>
          .
        </li>
      </UL>

      <H2>Using this website</H2>
      <P>
        Sign-in areas of this site are for authorized staff and partners only. Don&apos;t try to reach accounts or
        information that aren&apos;t yours.
      </P>
      <P>
        We may update these terms by posting a new version on this page with a new effective date. If you keep using
        this site or our texts after a change, you accept the updated terms.
      </P>

      <H2>Contact us</H2>
      <P>
        You can <ContactOptions page="terms" className={link} />.
      </P>
    </PublicShell>
  );
}
