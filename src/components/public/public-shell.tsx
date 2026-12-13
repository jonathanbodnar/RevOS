import { BRAND, OPT_IN_PATH, PRIVACY_PATH, TERMS_PATH } from "@/lib/sms-program";
import { ContactOptions } from "./contact";
import { TrackedLink } from "./tracked-link";
import type { PublicPage } from "./track";

const footerLink = "text-ink-muted hover:text-ink underline-offset-4 hover:underline";

/** Header and footer for the public Premier Wellness pages (no sign-in). */
export function PublicShell({ page, children }: { page: PublicPage; children: React.ReactNode }) {
  return (
    <div className="min-h-screen flex flex-col bg-surface-base text-ink">
      <header className="border-b border-line bg-white">
        <div className="mx-auto max-w-2xl px-4 sm:px-6 py-4">
          <TrackedLink href="/" from={page} to="home" className="text-base font-semibold tracking-tight text-ink">
            {BRAND}
          </TrackedLink>
        </div>
      </header>
      <main className="flex-1 mx-auto w-full max-w-2xl px-4 sm:px-6 py-8 sm:py-12">{children}</main>
      <footer className="border-t border-line bg-white">
        <div className="mx-auto max-w-2xl px-4 sm:px-6 py-6 text-sm space-y-3">
          <nav className="flex flex-wrap gap-x-5 gap-y-2" aria-label="Policies">
            <TrackedLink href={OPT_IN_PATH} from={page} to="text_reminders" className={footerLink}>
              Text messages
            </TrackedLink>
            <TrackedLink href={PRIVACY_PATH} from={page} to="privacy" className={footerLink}>
              Privacy Policy
            </TrackedLink>
            <TrackedLink href={TERMS_PATH} from={page} to="terms" className={footerLink}>
              Terms
            </TrackedLink>
          </nav>
          <p className="text-ink-subtle">
            Questions? You can <ContactOptions page={page} className={footerLink} />.
          </p>
          <p className="text-xs text-ink-subtle">© {new Date().getFullYear()} {BRAND}</p>
        </div>
      </footer>
    </div>
  );
}
