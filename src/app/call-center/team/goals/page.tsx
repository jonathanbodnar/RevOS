import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { accessibleClinics, loadRules, requireCallDirectorPage } from "@/lib/call-center/access";
import { addMonths, formatMonth, isMonth, monthOf, workDaysInMonth } from "@/lib/call-center/team";
import { loadCallerGoals, TEAM_TIMEZONE } from "@/lib/call-center/team-server";
import { dayInTz } from "@/lib/call-center/time";
import { GoalsClient } from "./goals-client";

export const dynamic = "force-dynamic";

/** Directors set each clinic's monthly goals and each caller's daily goals. */
export default async function GoalsPage({ searchParams }: { searchParams: Promise<{ month?: string }> }) {
  const session = await requireCallDirectorPage();
  const { month: m } = await searchParams;
  const thisMonth = monthOf(dayInTz(new Date(), TEAM_TIMEZONE));
  const month = isMonth(m) ? m : thisMonth;
  const clinics = await accessibleClinics(session);
  const [goals, callerGoals, rules] = await Promise.all([
    prisma.callGoal.findMany({ where: { month, clinicId: { in: clinics.map((c) => c.id) } } }),
    loadCallerGoals(),
    Promise.all(clinics.map((c) => loadRules(c.id))),
  ]);
  const byId = new Map(goals.map((g) => [g.clinicId, g]));

  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    action: "ui.call_center_goals.view",
    targetType: "CallGoal",
    targetId: month,
    metadata: { month, clinics: clinics.length, withGoal: goals.length },
  });

  return (
    <div className="space-y-5 max-w-3xl">
      <div className="flex flex-wrap items-center gap-3">
        <Link className="btn-ghost !py-1.5" href="/call-center/team">
          ← Team report
        </Link>
        <div className="flex flex-wrap items-center gap-1 ml-auto">
          {[addMonths(thisMonth, -1), thisMonth, addMonths(thisMonth, 1)].map((x) => (
            <Link key={x} href={`/call-center/team/goals?month=${x}`} className={x === month ? "nav-link-active !py-1.5" : "nav-link !py-1.5"}>
              {formatMonth(x)}
            </Link>
          ))}
        </div>
      </div>
      <GoalsClient
        month={month}
        monthLabel={formatMonth(month)}
        clinics={clinics.map((c, i) => ({
          clinicId: c.id,
          name: c.name,
          workDays: workDaysInMonth(month, rules[i].workDays).length,
          booked: byId.get(c.id)?.booked ?? null,
          showed: byId.get(c.id)?.showed ?? null,
        }))}
        callerGoals={callerGoals}
      />
    </div>
  );
}
