import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireSuperAdminApi } from "@/lib/api-guard";
import { logAudit } from "@/lib/audit";
import { CHURN_NUMBER_SETTINGS, type ChurnConfig } from "@/lib/churn/settings";

export const dynamic = "force-dynamic";

const days = (key: keyof ChurnConfig) => {
  const s = CHURN_NUMBER_SETTINGS.find((x) => x.key === key)!;
  return z.number().int().min(s.min).max(s.max).optional();
};

const Body = z.strictObject({
  autoInactive: z.boolean().optional(),
  failedUnresolvedDays: days("failedUnresolvedDays"),
  pushNoCardDays: days("pushNoCardDays"),
  rmrToleranceDays: days("rmrToleranceDays"),
  cancelOpenDays: days("cancelOpenDays"),
  cardNoPlanDays: days("cardNoPlanDays"),
  lookbackDays: days("lookbackDays"),
});

/** Change the churn and anomaly-check settings (Admin → Anomalies → Settings). */
export async function PATCH(req: Request) {
  const guard = await requireSuperAdminApi();
  if ("error" in guard) return guard.error;
  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  const data = Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== undefined)) as Partial<ChurnConfig>;
  if (!Object.keys(data).length) return NextResponse.json({ error: "Nothing to change" }, { status: 400 });
  const { session } = guard;
  await prisma.churnSettings.upsert({
    where: { id: "default" },
    create: { id: "default", ...data, updatedById: session.user.id },
    update: { ...data, updatedById: session.user.id },
  });
  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    action: "churn_settings.update",
    targetType: "ChurnSettings",
    targetId: "default",
    metadata: data,
  });
  return NextResponse.json({ ok: true });
}
