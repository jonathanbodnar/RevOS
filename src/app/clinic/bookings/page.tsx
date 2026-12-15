import { headers } from "next/headers";
import { requireClinicAdminContext } from "@/lib/session";
import { logPageView } from "@/lib/page-view";
import { loadRules } from "@/lib/call-center/access";
import { bookingsToEnter } from "@/lib/schedule/bookings-server";
import { currentFeed } from "@/lib/schedule/feeds-server";
import { loadFeedUser, mayHaveClinicFeed } from "@/lib/schedule/access";
import { ClinicBookings } from "@/components/schedule/clinic-bookings";
import { CalendarLinkCard } from "@/components/schedule/calendar-link-card";

export const dynamic = "force-dynamic";

/**
 * Bookings to enter: consults the RevOS call center booked for this clinic
 * that aren't in its CRM yet (or that moved or were cancelled after they
 * were), for clinic admins.
 */
export default async function ClinicBookingsPage() {
  const { session, clinicId } = await requireClinicAdminContext();
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host");
  const origin = host ? `${h.get("x-forwarded-proto") ?? "https"}://${host}` : null;
  const feedUser = await loadFeedUser(session.user.id);
  const isClinicAdmin = !!feedUser && (await mayHaveClinicFeed(feedUser, clinicId));
  const [rows, rules, feed] = await Promise.all([
    bookingsToEnter(clinicId),
    loadRules(clinicId),
    isClinicAdmin ? currentFeed({ kind: "clinic", userId: session.user.id, clinicId }, origin) : Promise.resolve(null),
  ]);
  await logPageView(session, "ui.clinic_bookings.view", { targetType: "Clinic", targetId: clinicId, clinicId }, {
    toEnter: rows.filter((r) => r.action === "enter").length,
    toCheck: rows.filter((r) => r.action === "check").length,
    toUpdate: rows.filter((r) => r.action === "update").length,
    toCancel: rows.filter((r) => r.action === "cancel").length,
  });
  return (
    <div className="space-y-8 max-w-5xl">
      <div>
        <h2 className="text-xl font-semibold text-ink">Bookings to enter</h2>
        <p className="text-sm text-ink-muted mt-0.5">
          Consults the RevOS call center booked that your CRM doesn&apos;t have yet, or that moved or were cancelled. Put each one in
          your CRM, then tap the button so it comes off this list.
        </p>
      </div>
      <ClinicBookings initial={rows} tz={rules.timezone} />
      {isClinicAdmin && (
        <div className="max-w-2xl">
          <CalendarLinkCard
            kind="clinic"
            clinicId={clinicId}
            initial={feed}
            title="Your consults in Google Calendar"
            description="Your own private link to the consults the RevOS call center booked here (first name and last initial) and who from the RevOS team is here each day. It stops working if you leave the clinic. Don't share it; each admin makes their own."
          />
        </div>
      )}
    </div>
  );
}
