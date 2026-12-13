import { SiteFooter, SiteHeader } from "./site-chrome";
import type { PublicPage } from "./track";

/** The public Premier Wellness pages (no sign-in): the site header and footer around one column. */
export function PublicShell({ page, children }: { page: PublicPage; children: React.ReactNode }) {
  return (
    <div className="min-h-screen flex flex-col bg-surface-base text-ink">
      <SiteHeader page={page} />
      <main className="flex-1 mx-auto w-full max-w-2xl px-4 sm:px-6 py-8 sm:py-12">{children}</main>
      <SiteFooter page={page} />
    </div>
  );
}
