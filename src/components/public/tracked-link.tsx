"use client";

import { trackPublic, type PublicLinkTarget, type PublicPage } from "./track";

/**
 * A plain <a> that records the tap. Not next/link: its prefetch would render
 * the target page and count a view nobody saw.
 */
export function TrackedLink({
  href,
  from,
  to,
  className,
  newTab,
  children,
}: {
  href: string;
  from: PublicPage;
  to: PublicLinkTarget;
  className?: string;
  /** Open in a new tab, e.g. a policy linked from inside a half-filled form. */
  newTab?: boolean;
  children: React.ReactNode;
}) {
  return (
    <a
      href={href}
      className={className}
      {...(newTab ? { target: "_blank", rel: "noopener" } : {})}
      onClick={() => trackPublic({ action: "ui.public_page.link_open", from, to })}
    >
      {children}
    </a>
  );
}
