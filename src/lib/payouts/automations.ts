/**
 * The "RevOS Automations" tier: a per-clinic switch with a monthly fee
 * (default $300) and a start date. For each month it's on, the fee is taken
 * out of what RevOS owes the clinic (rules.ts automationsLine). It's not a
 * card charge and no feature depends on it.
 *
 * History is kept as periods so past months stay right when it's switched
 * off or the fee changes: one open period at a time. Once a period has
 * started, its start day is fixed (fees already taken are keyed by day); a new
 * fee starts at the next monthly fee day.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import type { Day } from "../call-center/time";
import { PayoutError } from "./errors";
import { addMonthsToDay, automationsFeeDays, dayOf, dayToDate } from "./rules";

export const DEFAULT_AUTOMATIONS_CENTS = 30_000;

export type AutomationsState = {
  enabled: boolean;
  monthlyCents: number;
  startOn: Day | null;
  /** The open period has taken at least one fee: its start day is fixed. */
  started: boolean;
  periods: { id: string; startOn: Day; endOn: Day | null; monthlyCents: number }[];
};

export async function automationsState(clinicId: string, today: Day): Promise<AutomationsState> {
  const periods = await prisma.clinicAutomationsPeriod.findMany({ where: { clinicId }, orderBy: { startOn: "asc" } });
  const open = periods.find((p) => p.endOn === null) ?? null;
  return {
    enabled: !!open,
    monthlyCents: open?.monthlyCents ?? DEFAULT_AUTOMATIONS_CENTS,
    startOn: open ? dayOf(open.startOn) : null,
    started: !!open && dayOf(open.startOn) <= today,
    periods: periods.map((p) => ({ id: p.id, startOn: dayOf(p.startOn), endOn: p.endOn ? dayOf(p.endOn) : null, monthlyCents: p.monthlyCents })),
  };
}

/** The first monthly fee day of a period that's after `today`. */
export function nextFeeDay(startOn: Day, today: Day): Day {
  for (let n = 0; n < 600; n++) {
    const d = addMonthsToDay(startOn, n);
    if (d > today) return d;
  }
  return addMonthsToDay(startOn, 600);
}

/**
 * Where a new period may start, so no month's fee is taken twice: never
 * before the last period ended, never on a day a settled payout run already
 * covers, and when the last period already took this month's fee, from its
 * next monthly date (turned off Dec 15 after the Dec 10 fee and on again
 * Dec 20 → Jan 10).
 */
async function allowedStart(tx: Prisma.TransactionClient, clinicId: string, requested: Day, exceptPeriodId: string | null): Promise<Day> {
  const [last, settled] = await Promise.all([
    tx.clinicAutomationsPeriod.findFirst({
      where: { clinicId, ...(exceptPeriodId ? { id: { not: exceptPeriodId } } : {}) },
      orderBy: { startOn: "desc" },
    }),
    tx.payoutRun.findFirst({ where: { clinicId, status: { in: ["paid", "invoiced", "closed"] } }, orderBy: { periodEnd: "desc" }, select: { periodEnd: true } }),
  ]);
  if (last?.endOn && requested < dayOf(last.endOn)) {
    throw new PayoutError(`The last Automations period ran until ${dayOf(last.endOn)}. Start on or after that day.`);
  }
  if (settled && requested <= dayOf(settled.periodEnd)) {
    throw new PayoutError(`A settled payout run already covers through ${dayOf(settled.periodEnd)}. Start after that day.`);
  }
  if (last) {
    const fees = automationsFeeDays(last, last.endOn ? dayOf(last.endOn) : requested);
    const lastFee = fees[fees.length - 1];
    if (lastFee) {
      const next = addMonthsToDay(lastFee, 1);
      if (requested < next) return next;
    }
  }
  return requested;
}

export type AutomationsChange =
  | { action: "started"; periodId: string; startOn: Day }
  | { action: "updated"; periodId: string; startOn: Day }
  | { action: "fee_changed"; periodId: string; from: Day }
  | { action: "stopped"; periodId: string; endOn: Day }
  | { action: "cancelled"; periodId: string }
  | { action: "unchanged" };

export async function setAutomations(input: {
  clinicId: string;
  enabled: boolean;
  monthlyCents: number;
  startOn: Day | null;
  actorId: string;
  today: Day;
}): Promise<AutomationsChange> {
  if (input.enabled && (!Number.isInteger(input.monthlyCents) || input.monthlyCents <= 0)) throw new PayoutError("Enter a monthly fee above $0.");
  return prisma.$transaction(async (tx) => {
    // One change per clinic at a time (held until the transaction ends), so
    // two saves at once can't both see no open period and both open one.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`automations:${input.clinicId}`}))`;
    const open = await tx.clinicAutomationsPeriod.findFirst({ where: { clinicId: input.clinicId, endOn: null } });
    if (!input.enabled) {
      if (!open) return { action: "unchanged" } as const;
      // Not started yet: it never happened. Otherwise it ends today (no fee today).
      if (dayOf(open.startOn) > input.today) {
        await tx.clinicAutomationsPeriod.delete({ where: { id: open.id } });
        return { action: "cancelled", periodId: open.id } as const;
      }
      await tx.clinicAutomationsPeriod.update({ where: { id: open.id }, data: { endOn: dayToDate(input.today), endedById: input.actorId } });
      return { action: "stopped", periodId: open.id, endOn: input.today } as const;
    }
    const requested = input.startOn ?? input.today;
    if (!open) {
      const startOn = await allowedStart(tx, input.clinicId, requested, null);
      const p = await tx.clinicAutomationsPeriod.create({
        data: { clinicId: input.clinicId, startOn: dayToDate(startOn), monthlyCents: input.monthlyCents, createdById: input.actorId },
      });
      return { action: "started", periodId: p.id, startOn } as const;
    }
    const openStart = dayOf(open.startOn);
    if (openStart > input.today) {
      // Not started: change it, within the same rules as a new start.
      const startOn = await allowedStart(tx, input.clinicId, requested, open.id);
      if (openStart === startOn && open.monthlyCents === input.monthlyCents) return { action: "unchanged" } as const;
      await tx.clinicAutomationsPeriod.update({ where: { id: open.id }, data: { startOn: dayToDate(startOn), monthlyCents: input.monthlyCents } });
      return { action: "updated", periodId: open.id, startOn } as const;
    }
    if (open.monthlyCents === input.monthlyCents) return { action: "unchanged" } as const;
    // Started: the new fee applies from the next monthly fee day.
    const from = nextFeeDay(openStart, input.today);
    await tx.clinicAutomationsPeriod.update({ where: { id: open.id }, data: { endOn: dayToDate(from), endedById: input.actorId } });
    const p = await tx.clinicAutomationsPeriod.create({
      data: { clinicId: input.clinicId, startOn: dayToDate(from), monthlyCents: input.monthlyCents, createdById: input.actorId },
    });
    return { action: "fee_changed", periodId: p.id, from } as const;
  });
}
