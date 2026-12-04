import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { accessibleClinics, requireCallDirectorApi } from "@/lib/call-center/access";
import { bad, readJson } from "@/lib/call-center/route-helpers";
import { isMonth } from "@/lib/call-center/team";
import { loadCallerGoals } from "@/lib/call-center/team-server";

export const dynamic = "force-dynamic";

/** A month's goals for the director's clinics, and each caller's daily goals. */
export async function GET(req: Request) {
  const r = await requireCallDirectorApi();
  if ("error" in r) return r.error;
  const month = new URL(req.url).searchParams.get("month");
  if (!isMonth(month)) return bad("Pick a month (YYYY-MM).");
  const clinics = await accessibleClinics(r.session);
  const [goals, callerGoals] = await Promise.all([
    prisma.callGoal.findMany({ where: { month, clinicId: { in: clinics.map((c) => c.id) } } }),
    loadCallerGoals(),
  ]);
  const byId = new Map(goals.map((g) => [g.clinicId, g]));
  return NextResponse.json({
    data: {
      month,
      clinics: clinics.map((c) => ({ clinicId: c.id, name: c.name, booked: byId.get(c.id)?.booked ?? null, showed: byId.get(c.id)?.showed ?? null })),
      callerGoals,
    },
  });
}

const Goal = z.number().int().min(0).max(100_000).nullable();
const Body = z.object({
  month: z.string().refine(isMonth),
  clinics: z
    .array(z.object({ clinicId: z.string().min(1).max(40), booked: Goal, showed: Goal }))
    .max(200),
  callerGoals: z.object({ dials: Goal, booked: Goal }).optional(),
});

/** Save a month's goals (a clinic with both blank has no goal). */
export async function PUT(req: Request) {
  const r = await requireCallDirectorApi();
  if ("error" in r) return r.error;
  const failed = (reason: string) =>
    logAudit({
      actorId: r.session.user.id,
      actorRole: r.session.user.originalRole,
      action: "call_center.goals.update_failed",
      targetType: "CallGoal",
      metadata: { reason },
    });
  const parsed = Body.safeParse(await readJson(req));
  if (!parsed.success) {
    await failed("invalid");
    return bad("Goals must be whole numbers.");
  }
  const { month, callerGoals } = parsed.data;
  const allowed = new Set((await accessibleClinics(r.session)).map((c) => c.id));
  const rows = parsed.data.clinics;
  if (rows.some((c) => !allowed.has(c.clinicId))) {
    await failed("clinic_not_allowed");
    return NextResponse.json({ error: "Clinic not found" }, { status: 404 });
  }
  await prisma.$transaction([
    ...rows.map((c) =>
      c.booked === null && c.showed === null
        ? prisma.callGoal.deleteMany({ where: { clinicId: c.clinicId, month } })
        : prisma.callGoal.upsert({
            where: { clinicId_month: { clinicId: c.clinicId, month } },
            create: { clinicId: c.clinicId, month, booked: c.booked, showed: c.showed, updatedById: r.session.user.id },
            update: { booked: c.booked, showed: c.showed, updatedById: r.session.user.id },
          }),
    ),
    ...(callerGoals
      ? [
          prisma.callCenterSettings.upsert({
            where: { id: "default" },
            create: { id: "default", repDailyDials: callerGoals.dials, repDailyBooked: callerGoals.booked },
            update: { repDailyDials: callerGoals.dials, repDailyBooked: callerGoals.booked },
          }),
        ]
      : []),
  ]);
  await logAudit({
    actorId: r.session.user.id,
    actorRole: r.session.user.originalRole,
    action: "call_center.goals.update",
    targetType: "CallGoal",
    targetId: month,
    metadata: { month, clinics: rows, callerGoals: callerGoals ?? null },
  });
  return NextResponse.json({ data: { month, saved: rows.length } });
}
