import type { Metadata } from "next";
import { ContactOptions } from "@/components/public/contact";
import { H2, LegalTitle, P, UL } from "@/components/public/legal";
import { PublicShell } from "@/components/public/public-shell";
import { TrackedLink } from "@/components/public/tracked-link";
import { logPublicView } from "@/lib/public-view";
import { BRAND, OPT_IN_PATH, TERMS_PATH } from "@/lib/sms-program";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: `Privacy Policy · ${BRAND}`,
  description: `How ${BRAND} collects, uses and protects your information, including text messages.`,
};

const link = "font-medium text-ink underline underline-offset-2";

export default async function PrivacyPage() {
  await logPublicView("ui.privacy.view");
  return (
    <PublicShell page="privacy">
      <LegalTitle>Privacy Policy</LegalTitle>
      <P>
        This policy explains how {BRAND} (&ldquo;we&rdquo;, &ldquo;us&rdquo;) collects, uses and protects information
        through this website and our appointment text messages.
      </P>

      <H2>Information we collect</H2>
      <UL>
        <li>
          <strong className="text-ink">Information you give us:</strong> your name, mobile number and text message
          choices (appointment texts, offers or both) when you sign up on our{" "}
          <TrackedLink href={OPT_IN_PATH} from="privacy" to="text_reminders" className={link}>
            text sign-up page
          </TrackedLink>{" "}
          or tell our scheduling team you want texts, and any messages you send us.
        </li>
        <li>
          <strong className="text-ink">Information collected automatically:</strong> your IP address, browser type and
          the pages you visit, which we use to keep this site secure and working.
        </li>
        <li>
          <strong className="text-ink">Patient and billing information:</strong> if you are a patient, we handle
          appointment and billing information to schedule your visits and process your payments. Health information is
          protected under HIPAA and described in your clinic&apos;s Notice of Privacy Practices. This policy doesn&apos;t
          reduce those protections.
        </li>
      </UL>

      <H2>How we use information</H2>
      <UL>
        <li>To send the appointment texts, and the offers by text, that you signed up for</li>
        <li>To answer your questions and requests</li>
        <li>To keep a record of your text message consent and opt-out choices</li>
        <li>To run, secure and improve our services</li>
        <li>To meet our legal obligations</li>
      </UL>

      <H2 id="text-messaging">Text messaging</H2>
      <P>
        We use your mobile number only to send the texts you agreed to receive: appointment texts and, if you signed
        up for them, offers. No mobile information will
        be shared with third parties or affiliates for marketing or promotional purposes. Information sharing with
        subcontractors that support our services, such as our messaging provider, is permitted only to deliver these
        messages. All of the above categories exclude text messaging originator opt-in data and consent; this
        information will not be shared with any third parties.
      </P>
      <P>
        You can opt out at any time by replying STOP to any text. Our{" "}
        <TrackedLink href={TERMS_PATH} from="privacy" to="terms" className={link}>
          Terms
        </TrackedLink>{" "}
        explain the text program in full.
      </P>

      <H2>How we share information</H2>
      <P>We do not sell or rent your personal information. We share it only:</P>
      <UL>
        <li>
          with service providers that host our systems, deliver our messages or process payments for us, under
          contracts that require them to protect it and use it only for us;
        </li>
        <li>with the clinic where you receive care, to schedule and manage your appointments;</li>
        <li>when the law requires it, or to protect the rights and safety of our patients, our staff or the public.</li>
      </UL>
      <P>Text messaging opt-in data and consent are never shared, as described above.</P>

      <H2>Your choices</H2>
      <UL>
        <li>Reply STOP to any text to stop receiving texts from us. Reply START to sign up again.</li>
        <li>Contact us to see, correct or update the information we hold about you.</li>
      </UL>

      <H2>How we protect information</H2>
      <P>
        We use administrative, technical and physical safeguards, including encryption and access controls, to protect
        your information.
      </P>

      <H2>How long we keep information</H2>
      <P>
        We keep your information as long as we need it to provide our services and meet legal requirements. We keep
        records of text message consent and opt-outs as long as the law requires, so we can show what you agreed to.
      </P>

      <H2>Children</H2>
      <P>
        Our website and texts are not meant for children under 13, and we don&apos;t knowingly collect their
        information.
      </P>

      <H2>Changes to this policy</H2>
      <P>We&apos;ll post any changes on this page and update the effective date above.</P>

      <H2>Contact us</H2>
      <P>
        You can <ContactOptions page="privacy" className={link} />.
      </P>
    </PublicShell>
  );
}
