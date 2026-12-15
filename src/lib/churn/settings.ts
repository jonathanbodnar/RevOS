/**
 * Settings for the churn work and the anomaly checks: one ChurnSettings row
 * (id "default"), edited on Admin → Anomalies. With no row yet, the defaults
 * below apply (the same as the column defaults).
 */
import { prisma } from "../prisma";

export type ChurnConfig = {
  autoInactive: boolean;
  failedUnresolvedDays: number;
  pushNoCardDays: number;
  rmrToleranceDays: number;
  cancelOpenDays: number;
  cardNoPlanDays: number;
  lookbackDays: number;
};

export const CHURN_DEFAULTS: ChurnConfig = {
  autoInactive: true,
  failedUnresolvedDays: 7,
  pushNoCardDays: 3,
  rmrToleranceDays: 5,
  cancelOpenDays: 3,
  cardNoPlanDays: 7,
  lookbackDays: 120,
};

/** The number settings, with labels and limits for the settings form and its route. */
export const CHURN_NUMBER_SETTINGS = [
  { key: "failedUnresolvedDays", label: "Failed payment with no follow-up after (days)", min: 1, max: 90 },
  { key: "pushNoCardDays", label: "Sold with no card after (days)", min: 1, max: 60 },
  { key: "rmrToleranceDays", label: "First monthly payment may be off by (days)", min: 0, max: 30 },
  { key: "cancelOpenDays", label: "Cancel request undecided after (days)", min: 1, max: 30 },
  { key: "cardNoPlanDays", label: "Card on file with no plan after (days)", min: 1, max: 90 },
  { key: "lookbackDays", label: "Checks look back (days)", min: 30, max: 730 },
] as const satisfies readonly { key: keyof ChurnConfig; label: string; min: number; max: number }[];

export async function loadChurnSettings(): Promise<ChurnConfig> {
  const row = await prisma.churnSettings.findUnique({ where: { id: "default" } });
  if (!row) return { ...CHURN_DEFAULTS };
  return {
    autoInactive: row.autoInactive,
    failedUnresolvedDays: row.failedUnresolvedDays,
    pushNoCardDays: row.pushNoCardDays,
    rmrToleranceDays: row.rmrToleranceDays,
    cancelOpenDays: row.cancelOpenDays,
    cardNoPlanDays: row.cardNoPlanDays,
    lookbackDays: row.lookbackDays,
  };
}
