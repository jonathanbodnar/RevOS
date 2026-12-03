"use client";

import { signOut } from "next-auth/react";

export function FlashSignOut() {
  return (
    <button type="button" className="btn-ghost !px-3 min-h-11" onClick={() => signOut({ callbackUrl: "/login" })}>
      Sign out
    </button>
  );
}
