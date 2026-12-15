import { headers } from "next/headers";
import { loadRules, requireCallCenterClinicPage } from "@/lib/call-center/access";
import { logCallCenterView } from "@/lib/call-center/views";
import { bookingSettingsView } from "@/lib/crm/integrations";
import { recentBookings } from "@/lib/schedule/bookings-server";
import { currentFeed } from "@/lib/schedule/feeds-server";
import { loadFeedUser, mayHaveClinicFeed } from "@/lib/schedule/access";
import { BookingsClient } from "@/components/schedule/bookings-client";
import { CalendarLinkCard } from "@/components/schedule/calendar-link-card";

export const dynamic = "force-dynamic";

/** Bookings: the consults booked on the desk and whether each reached the clinic's CRM. */
export default async function CallCenterBookingsPage({ params }: { params: Promise<{ clinicId: string }> }) {
  const { clinicId } = await params;
  const { session, clinic } = await requireCallCenterClinicPage(clinicId);
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host");
  const origin = host ? `${h.get("x-forwarded-proto") ?? "https"}://${host}` : null;
  const feedUser = await loadFeedUser(session.user.id);
  const mayLink = !!feedUser && (await mayHaveClinicFeed(feedUser, clinic.id));
  const [bookings, settings, rules, feed] = await Promise.all([
    recentBookings(clinic.id),
    bookingSettingsView(clinic.id),
    loadRules(clinic.id),
    mayLink ? currentFeed({ kind: "clinic", userId: session.user.id, clinicId: clinic.id }, origin) : Promise.resolve(null),
  ]);
  await logCallCenterView(session, "ui.call_center_bookings.view", clinic.id, {
    bookings: bookings.length,
    notInCrm: bookings.filter((b) => !b.cancelledAt && ["pending", "sending", "failed", "unknown", "to_enter"].includes(b.crmStatus)).length,
    crm: settings.provider,
    sending: settings.enabled,
  });
  return (
    <div className="space-y-8 max-w-6xl">
      <div>
        <h2 className="text-xl font-semibold text-ink">Bookings</h2>
        <p className="text-sm text-ink-muted mt-0.5">
          Every consult booked on the desk for {clinic.name}, and whether it&apos;s in the clinic&apos;s CRM.
        </p>
      </div>
      <BookingsClient
        clinicId={clinic.id}
        tz={rules.timezone}
        bookings={bookings}
        settings={settings}
        isSuper={session.user.originalRole === "SUPER_ADMIN"}
      />
      {mayLink && (
        <div className="max-w-2xl">
          <CalendarLinkCard
            kind="clinic"
            clinicId={clinic.id}
            initial={feed}
            title={`${clinic.name}'s consults in your Google Calendar`}
            description="Your own private link to this clinic's booked consults (first name and last initial) and who's working each day. It stops working if you lose access to the clinic. Don't share it; anyone else who needs one makes their own."
          />
        </div>
      )}
    </div>
  );
}
