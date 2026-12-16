"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import { CLINIC_ROLE_LABEL as ROLE_LABEL, type ClinicStaffRole } from "@/lib/roles";
import { Icon } from "./icon";
import { trackEvent } from "./track";

type SwitcherClinic = {
  id: string;
  name: string;
  role: ClinicStaffRole;
  home: boolean;
};

/**
 * The clinic switcher for clinic staff (admins, providers, front desk) who
 * work at more than one clinic (src/lib/clinic-membership.ts). Picking a clinic calls NextAuth
 * `update({ clinicId })`; the server checks the membership and sets the
 * active clinic and the role there, so the session it hands back is the only
 * proof the switch happened.
 */
export function ClinicSwitcher({
  clinics,
  activeClinicId,
}: {
  clinics: SwitcherClinic[];
  activeClinicId: string;
}) {
  const { update } = useSession();
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const active = clinics.find((c) => c.id === activeClinicId);

  // The layout re-renders with the new clinic once the switch lands.
  useEffect(() => setBusy(null), [activeClinicId]);

  // A click outside or Escape closes the list without switching.
  useEffect(() => {
    if (!open) return;
    const dismiss = () => {
      setOpen(false);
      trackEvent("ui.clinic_switcher.dismiss", { target: activeClinicId });
    };
    const onDown = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) dismiss();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismiss();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, activeClinicId]);

  function toggle() {
    if (open) {
      setOpen(false);
      trackEvent("ui.clinic_switcher.dismiss", { target: activeClinicId });
      return;
    }
    setError(null);
    setOpen(true);
    trackEvent("ui.clinic_switcher.open", {
      target: activeClinicId,
      detail: `${clinics.length} clinics`,
    });
  }

  async function choose(clinicId: string) {
    if (clinicId === activeClinicId) {
      setOpen(false);
      trackEvent("ui.clinic_switcher.dismiss", { target: activeClinicId });
      return;
    }
    setBusy(clinicId);
    setError(null);
    const next = await update({ clinicId }).catch(() => null);
    if (next?.user?.effectiveClinicId !== clinicId) {
      setBusy(null);
      setError("Couldn't switch clinics. Refresh the page and try again.");
      trackEvent("ui.clinic_switcher.error", {
        target: clinicId,
        detail: next ? "refused by the server" : "no session",
      });
      return;
    }
    setOpen(false);
    // Whatever page was open belongs to the old clinic: start at the overview.
    startTransition(() => {
      router.push("/clinic");
      router.refresh();
    });
  }

  return (
    <div ref={box} className="relative w-full mt-1">
      <button
        type="button"
        onClick={toggle}
        aria-haspopup="listbox"
        aria-expanded={open}
        className="w-full flex items-center justify-between gap-2 rounded-lg border border-line bg-white px-3 py-2 text-left hover:bg-surface-alt transition-colors"
      >
        <span className="min-w-0">
          <span className="block text-[13px] font-semibold text-ink truncate">
            {active?.name ?? "Clinic"}
          </span>
          <span className="block text-[11px] text-ink-subtle">
            {active ? ROLE_LABEL[active.role] : ""} · Switch clinic
          </span>
        </span>
        <Icon
          name="chevron-right"
          className={`h-4 w-4 shrink-0 text-ink-subtle transition-transform ${open ? "-rotate-90" : "rotate-90"}`}
        />
      </button>
      {open && (
        <div
          role="listbox"
          aria-label="Your clinics"
          className="absolute left-0 right-0 z-20 mt-1 max-h-72 overflow-y-auto rounded-lg border border-line bg-white p-1 shadow-lg space-y-0.5"
        >
          {clinics.map((c) => {
            const current = c.id === activeClinicId;
            return (
              <button
                key={c.id}
                type="button"
                role="option"
                aria-selected={current}
                disabled={busy !== null}
                onClick={() => choose(c.id)}
                className={`${current ? "nav-link-active" : "nav-link"} w-full !py-1.5 text-left disabled:opacity-60`}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{c.name}</span>
                  <span className="block text-[11px] opacity-70">
                    {ROLE_LABEL[c.role]}
                    {c.home ? " · Home clinic" : ""}
                  </span>
                </span>
                {busy === c.id && <span className="text-[11px] shrink-0">Switching…</span>}
              </button>
            );
          })}
        </div>
      )}
      {error && <p className="mt-1 text-[11px] text-red-600 text-left">{error}</p>}
    </div>
  );
}
