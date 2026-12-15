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
import { prisma } from "../prisma";
import type { Day } from "../call-center/time";
import { PayoutError } from "./errors";
import { addMonthsToDay, dayOf, dayToDate } from "./rules";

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

export type AutomationsChange =
  | { action: "started"; periodId: string }
  | { action: "updated"; periodId: string }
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
    const startOn = input.startOn ?? input.today;
    if (!open) {
      const p = await tx.clinicAutomationsPeriod.create({
        data: { clinicId: input.clinicId, startOn: dayToDate(startOn), monthlyCents: input.monthlyCents, createdById: input.actorId },
      });
      return { action: "started", periodId: p.id } as const;
    }
    const openStart = dayOf(open.startOn);
    if (openStart > input.today) {
      // Not started: change it freely.
      if (openStart === startOn && open.monthlyCents === input.monthlyCents) return { action: "unchanged" } as const;
      await tx.clinicAutomationsPeriod.update({ where: { id: open.id }, data: { startOn: dayToDate(startOn), monthlyCents: input.monthlyCents } });
      return { action: "updated", periodId: open.id } as const;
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
