import { BRAND, OPT_IN_PATH, PRIVACY_PATH, TERMS_PATH } from "@/lib/sms-program";
import { ContactOptions } from "./contact";
import { PremierWellnessLogo } from "./logo";
import { TrackedLink } from "./tracked-link";
import type { PublicLinkTarget, PublicPage } from "./track";

/** The home page's sections, linked from the header on every public page. */
const SECTIONS: { id: string; label: string; to: PublicLinkTarget }[] = [
  { id: "services", label: "Services", to: "services" },
  { id: "how-it-works", label: "How it works", to: "how_it_works" },
  { id: "clinics", label: "For clinics", to: "clinics" },
  { id: "contact", label: "Contact", to: "contact" },
];

export const REVOS_SITE = "https://revosportal.com/";
export const REVOS_PLATFORM_URL = "https://revosplatform.com";

/** Header for every public page: logo, the home page's sections, sign-up and sign in. */
export function SiteHeader({ page }: { page: PublicPage }) {
  const base = page === "home" ? "" : "/";
  return (
    <header className="sticky top-0 z-30 border-b border-line bg-white/90 backdrop-blur">
      <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
        <TrackedLink href="/" from={page} to="home" className="rounded-lg">
          <PremierWellnessLogo />
        </TrackedLink>
        <nav className="hidden md:flex items-center gap-7 text-sm text-ink-muted" aria-label="Main">
          {SECTIONS.map((s) => (
            <TrackedLink key={s.id} href={`${base}#${s.id}`} from={page} to={s.to} className="hover:text-ink">
              {s.label}
            </TrackedLink>
          ))}
        </nav>
        <div className="flex items-center gap-2">
          <TrackedLink href={OPT_IN_PATH} from={page} to="text_reminders" className="btn-secondary hidden sm:inline-flex">
            Text reminders
          </TrackedLink>
          <TrackedLink href="/login" from={page} to="sign_in" className="btn-primary">
            Sign in
          </TrackedLink>
        </div>
      </div>
    </header>
  );
}

const footLink = "text-ink-muted hover:text-ink";

/** Footer for every public page. */
export function SiteFooter({ page }: { page: PublicPage }) {
  const base = page === "home" ? "" : "/";
  return (
    <footer className="border-t border-line bg-white">
      <div className="mx-auto grid max-w-6xl gap-10 px-4 sm:px-6 py-12 md:grid-cols-4">
        <div className="md:col-span-2">
          <PremierWellnessLogo />
          <p className="mt-4 max-w-sm text-sm leading-6 text-ink-muted">
            Scheduling, appointment reminders and billing for the wellness clinics we partner with. A RevOS service.
          </p>
        </div>
        <div>
          <h2 className="text-sm font-semibold text-ink">Patients</h2>
          <ul className="mt-3 space-y-2 text-sm">
            <li>
              <TrackedLink href={OPT_IN_PATH} from={page} to="text_reminders" className={footLink}>
                Text reminders
              </TrackedLink>
            </li>
            <li>
              <TrackedLink href={`${base}#contact`} from={page} to="contact" className={footLink}>
                Contact us
              </TrackedLink>
            </li>
            <li>
              <TrackedLink href={PRIVACY_PATH} from={page} to="privacy" className={footLink}>
                Privacy Policy
              </TrackedLink>
            </li>
            <li>
              <TrackedLink href={TERMS_PATH} from={page} to="terms" className={footLink}>
                Terms
              </TrackedLink>
            </li>
          </ul>
        </div>
        <div>
          <h2 className="text-sm font-semibold text-ink">Clinics and staff</h2>
          <ul className="mt-3 space-y-2 text-sm">
            <li>
              <TrackedLink href="/login" from={page} to="sign_in" className={footLink}>
                Staff sign in
              </TrackedLink>
            </li>
            <li>
              <TrackedLink href={REVOS_PLATFORM_URL} from={page} to="revos_platform" className={footLink}>
                RevOS platform
              </TrackedLink>
            </li>
          </ul>
        </div>
      </div>
      <div className="border-t border-line">
        <div className="mx-auto flex max-w-6xl flex-col gap-2 px-4 sm:px-6 py-5 text-xs text-ink-subtle sm:flex-row sm:items-center sm:justify-between">
          <p>
            © {new Date().getFullYear()} {BRAND}. All rights reserved.
          </p>
          <p>
            Questions? You can <ContactOptions page={page} className="text-ink-muted hover:text-ink" />.
          </p>
        </div>
      </div>
    </footer>
  );
}
