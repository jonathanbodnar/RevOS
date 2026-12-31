"use client";

import Link from "next/link";
import { trackEvent } from "@/components/track";

/** The dispute banner's link to Admin → Disputes (super admins), recording the tap. */
export function DisputesLink({ open }: { open: number }) {
  return (
    <Link href="/admin/disputes" className="underline" onClick={() => trackEvent("ui.patient.dispute_banner.open_disputes", { detail: `open=${open}` })}>
      Admin → Disputes
    </Link>
  );
}
