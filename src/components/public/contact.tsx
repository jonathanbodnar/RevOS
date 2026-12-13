import { SUPPORT_EMAIL, SUPPORT_PHONE } from "@/lib/sms-program";
import { TrackedLink } from "./tracked-link";
import type { PublicPage } from "./track";

/**
 * How to reach Premier Wellness, for "You can … ." sentences: "call (…) or
 * email …", or the HELP keyword while no support phone or email is set.
 */
export function ContactOptions({ page, className }: { page: PublicPage; className: string }) {
  const phone = SUPPORT_PHONE && (
    <>
      call{" "}
      <TrackedLink
        href={`tel:+1${SUPPORT_PHONE.replace(/\D/g, "")}`}
        from={page}
        to="phone"
        className={`${className} whitespace-nowrap`}
      >
        {SUPPORT_PHONE}
      </TrackedLink>
    </>
  );
  const email = SUPPORT_EMAIL && (
    <>
      email{" "}
      <TrackedLink href={`mailto:${SUPPORT_EMAIL}`} from={page} to="email" className={className}>
        {SUPPORT_EMAIL}
      </TrackedLink>
    </>
  );
  if (phone && email) {
    return (
      <>
        {phone} or {email}
      </>
    );
  }
  return phone || email || <>reply HELP to any text from us</>;
}

/** The same options as plain text, for the HELP line in the Terms. */
export function contactText(): string {
  const parts = [SUPPORT_PHONE && `call ${SUPPORT_PHONE}`, SUPPORT_EMAIL && `email ${SUPPORT_EMAIL}`].filter(Boolean);
  return parts.join(" or ");
}
