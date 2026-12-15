"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import { trackEvent } from "@/components/track";

/** Switch into the clinic (same flow as the patient search), then open the patient. */
export function OpenPatient({ customerId, clinicId }: { customerId: string; clinicId: string }) {
  const router = useRouter();
  const { update, status } = useSession();
  const [failed, setFailed] = useState(false);
  const started = useRef(false);

  useEffect(() => {
    // update() does nothing until the session has loaded.
    if (status !== "authenticated" || started.current) return;
    started.current = true;
    (async () => {
      const res = await fetch("/api/admin/impersonate/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clinicId }),
      }).catch(() => null);
      const updated = res?.ok ? await update({ impersonatingClinicId: clinicId }).catch(() => null) : null;
      if (!updated) {
        setFailed(true);
        trackEvent("ui.open_patient.error", { target: customerId, detail: `impersonate ${res?.status ?? "network"}` });
        return;
      }
      router.replace(`/clinic/customers/${customerId}`);
      router.refresh();
    })();
  }, [status, clinicId, customerId, router, update]);

  return (
    <div className="card-pad text-sm text-slate-600">
      {failed ? "Couldn't open this patient's clinic. Try again from Patients." : "Opening the patient…"}
    </div>
  );
}
