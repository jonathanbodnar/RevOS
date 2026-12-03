/**
 * What a submitted flash report tells the call center about a booked lead,
 * so callers see what happened at the consult:
 *
 *  - Sold or Not sold → the lead showed (Sold also links the RevOS patient).
 *  - NQ → not qualified (never called again).
 *  - Push → rebook, on the list from the next work day.
 *
 * Pure: built on the desk's own applyStage / applyMark (outcomes.ts) and
 * returns the lead patch plus the LeadActivity outcome (kind "flash"). The
 * server writes them (flash/server.ts). Isomorphic.
 */
import { applyMark, applyStage, type LeadPatch } from "../call-center/outcomes";
import { nextWorkDay, type Day } from "../call-center/time";
import type { FlashStatus } from "./report";

/** LeadActivity.outcome per flash result (labels in OUTCOME_LABEL, stages.ts). */
export const FLASH_OUTCOME: Record<FlashStatus, string> = {
  sold: "flash_sold",
  not_sold: "flash_not_sold",
  nq: "flash_nq",
  push: "flash_push",
};

/** Flash outcomes that mean the person came in (counted as shows). */
export const FLASH_SHOW_OUTCOMES = new Set([FLASH_OUTCOME.sold, FLASH_OUTCOME.not_sold]);

export type SyncLead = { stage: string; apptAt: Date | null; customerId: string | null };

export type FlashLeadUpdate = {
  /** Field changes for the lead (null = leave it as it is, history only). */
  patch: (LeadPatch & { customerId?: string }) | null;
  outcome: string;
  /** Why the lead was left alone, for the submit's telemetry. */
  skipped?: "do_not_call" | "rebooked_later";
};

export function flashLeadUpdate(input: {
  status: FlashStatus;
  lead: SyncLead;
  /** The RevOS patient the consult matched, if any. */
  customerId: string | null;
  /** The report's clinic-local day. */
  day: Day;
  /** Start of the day after the report's day (the instant), for "booked later". */
  dayEnd: Date;
  workDays: number[];
}): FlashLeadUpdate {
  const { status, lead, day } = input;
  const outcome = FLASH_OUTCOME[status];
  // Someone asked never to be called again: keep that, record the consult only.
  if (lead.stage === "dnc") return { patch: null, outcome, skipped: "do_not_call" };

  switch (status) {
    case "sold":
    case "not_sold": {
      const patch: LeadPatch & { customerId?: string } = applyStage("showed", day);
      if (status === "sold" && input.customerId && !lead.customerId) patch.customerId = input.customerId;
      return { patch, outcome };
    }
    case "nq":
      return { patch: applyStage("dnq", day), outcome };
    case "push": {
      // The desk already booked them again for a later day: don't undo that.
      if (lead.stage === "booked" && lead.apptAt && lead.apptAt.getTime() >= input.dayEnd.getTime()) {
        return { patch: null, outcome, skipped: "rebooked_later" };
      }
      // Same as the clinic saying "cancelled", but the rebook calls start the next work day.
      return { patch: applyMark("cancelled", nextWorkDay(day, input.workDays)).patch, outcome };
    }
  }
}
