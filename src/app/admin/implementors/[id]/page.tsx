import Link from "next/link";
import { notFound } from "next/navigation";
import { requireSuperAdmin } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import { logPageView } from "@/lib/page-view";
import { addDays, dayInTz, dow } from "@/lib/call-center/time";
import { SCHEDULE_TIMEZONE } from "@/lib/schedule/team";
import { implementorAssignments, loadImplementorPlan } from "@/lib/implementors/assignments";
import { flashLinkFor } from "@/lib/implementors/flash-link";
import { ImplementorCalendar } from "./calendar-client";

export const dynamic = "force-dynamic";

/** Admin → Implementors → one implementor: their usual clinic, work days, and calendar. */
export default async function ImplementorPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ month?: string }> }) {
  const session = await requireSuperAdmin();
  const { id } = await params;
  const sp = await searchParams;
  const plan = await loadImplementorPlan(id);
  if (!plan) notFound();
  const today = dayInTz(new Date(), SCHEDULE_TIMEZONE);
  const month = typeof sp.month === "string" && /^\d{4}-\d{2}$/.test(sp.month) ? sp.month : today.slice(0, 7);
  const first = `${month}-01`;
  const last = addDays(`${month === "9999-12" ? month : nextMonth(month)}-01`, -1);
  // Whole weeks, Monday first.
  const from = addDays(first, -((dow(first) + 6) % 7));
  const to = addDays(last, (7 - dow(last)) % 7);
  const [days, clinics, imp] = await Promise.all([
    implementorAssignments(id, from, to),
    prisma.clinic.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    prisma.implementor.findUnique({ where: { id }, select: { flashLinkEnc: true, users: { where: { role: "IMPLEMENTOR" }, select: { email: true, isActive: true } } } }),
  ]);
  await logPageView(session, "ui.admin_implementor.view", { targetType: "Implementor", targetId: id }, { month, scheduledDays: days.filter((d) => d.source === "schedule").length });

  const logins = (imp?.users ?? []).filter((u) => u.isActive && !u.email.endsWith("@revosportal.invalid")).map((u) => u.email);
  return (
    <div className="space-y-5">
      <div>
        <Link href="/admin/implementors" className="text-sm text-indigo-700 underline">
          ← Implementors
        </Link>
        <h1 className="mt-2 text-xl font-semibold text-slate-900">{plan.name}</h1>
        <p className="text-sm text-slate-500">
          {logins.length ? `Signs in as ${logins.join(", ")}.` : "No login yet: add one in Admin → Users (role Implementor) for their dashboard."}{" "}
          {flashLinkFor(imp ?? { flashLinkEnc: null }) ? "Their flash link is on." : "No flash link yet (Implementors page)."}
        </p>
      </div>
      <ImplementorCalendar
        implementorId={id}
        month={month}
        today={today}
        clinics={clinics}
        defaultClinicId={plan.defaultClinicId}
        workDays={plan.workDays}
        days={days.map((d) => ({ day: d.day, clinicId: d.clinicId, clinicName: d.clinicName, source: d.source, hours: d.hours, inMonth: d.day.startsWith(month) }))}
      />
    </div>
  );
}

function nextMonth(m: string): string {
  const [y, mo] = m.split("-").map(Number);
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`;
}
