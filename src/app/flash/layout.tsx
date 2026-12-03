import Image from "next/image";
import Link from "next/link";
import { requireFlashPage } from "@/lib/flash/access";
import { FlashSignOut } from "./sign-out";

export const dynamic = "force-dynamic";

/**
 * The implementor's whole app: one page, sized for an iPad (either way up)
 * and usable on a phone. No sidebar; implementors reach nothing else.
 */
export default async function FlashLayout({ children }: { children: React.ReactNode }) {
  const { session } = await requireFlashPage();
  const isSuper = session.user.originalRole === "SUPER_ADMIN";
  return (
    <div className="min-h-screen bg-surface-base">
      <header className="sticky top-0 z-30 border-b border-line bg-white/95 backdrop-blur">
        <div className="mx-auto flex h-14 max-w-4xl items-center justify-between gap-2 px-4 sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <Image src="/logogrey.png" alt="RevOS" width={84} height={28} className="h-7 w-auto" priority />
            <span className="hidden truncate text-sm font-medium text-ink sm:inline">Daily flash report</span>
          </div>
          <nav className="flex shrink-0 items-center gap-1">
            {isSuper && (
              <Link href="/admin/flash-reports" className="btn-ghost !px-3 min-h-11">
                Admin
              </Link>
            )}
            <Link href="/account/security" className="btn-ghost !px-3 min-h-11">
              Account
            </Link>
            <FlashSignOut />
          </nav>
        </div>
      </header>
      <main className="mx-auto max-w-4xl px-4 pb-40 pt-5 sm:px-6">{children}</main>
    </div>
  );
}
