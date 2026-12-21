/**
 * The automated flows, their defaults, and each clinic's overrides
 * (ClinicFlowSettings: every field null or empty = the default here).
 * Isomorphic: the settings page and the flows read the same rules.
 */
import { z } from "zod";
import { DEFAULT_TEMPLATES, TEMPLATE_KEYS, type TemplateKey } from "./templates";

export const FLOW_KEYS = ["welcome", "receipt", "precharge", "failed_card", "card_request", "noshow_fee", "winback"] as const;
export type FlowKey = (typeof FLOW_KEYS)[number];

export function isFlowKey(v: unknown): v is FlowKey {
  return typeof v === "string" && (FLOW_KEYS as readonly string[]).includes(v);
}

export const FLOW_LABEL: Record<FlowKey, string> = {
  welcome: "Welcome text at the sale",
  receipt: "Receipts",
  precharge: "Reminder before each renewal",
  failed_card: "Card declined text",
  card_request: "Card requests (Push)",
  noshow_fee: "No-show and late-cancel fees",
  winback: "Win-back",
};

export const FLOW_HELP: Record<FlowKey, string> = {
  welcome: "Once per patient, at their first payment or plan: Premier Wellness introduces itself as the clinic's billing partner.",
  receipt: "After each payment RevOS takes (renewals, installments, charges and pay links).",
  precharge: "A few days before each renewal RevOS bills, with the amount and the card.",
  failed_card: "After a renewal or a plan installment is declined, with a link to update the card. A renewal's next retry uses the new card; a plan's later installments do.",
  card_request: "A sold patient with no card on file gets a link to add one, on a schedule, until a card arrives.",
  noshow_fee: "A no-show or late cancel on the desk creates a fee. Nothing is charged until a super admin approves it.",
  winback: "After a patient's last plan ends: back on the call desk, plus an offer text if they agreed to offers.",
};

export const FLOW_DEFAULTS = {
  preChargeDays: 3,
  cardRequestDays: [0, 2, 5, 10],
  cardRequestLookbackDays: 60,
  lateCancelHours: 24,
  noShowFeeCents: 10000,
  winBackDays: 30,
  winBackSecondDays: 30,
  reminderDaysBefore: 2,
  reminderMinute: 10 * 60,
  dayOfMinute: 8 * 60,
};

export type FlowSettingsRow = {
  pausedFlows: string[];
  templatesJson: string | null;
  preChargeDays: number | null;
  cardRequestDays: number[];
  cardRequestLookbackDays: number | null;
  lateCancelHours: number | null;
  noShowFeeCents: number | null;
  winBackDays: number | null;
  winBackSecondDays: number | null;
  reminderDaysBefore: number | null;
  reminderMinute: number | null;
  dayOfMinute: number | null;
  callScript: string | null;
};

export type FlowSettings = typeof FLOW_DEFAULTS & {
  paused: FlowKey[];
  /** Every template, the clinic's own where it has one. */
  templates: Record<TemplateKey, string>;
  /** Only the templates the clinic changed. */
  customTemplates: Partial<Record<TemplateKey, string>>;
  /** What a clinic without its own wording sends: every clinic's wording (Admin → Flows), else the built-in one. */
  baseTemplates: Record<TemplateKey, string>;
  callScript: string | null;
};

export function parseTemplates(json: string | null | undefined): Partial<Record<TemplateKey, string>> {
  if (!json) return {};
  try {
    const raw = JSON.parse(json) as Record<string, unknown>;
    const out: Partial<Record<TemplateKey, string>> = {};
    for (const k of TEMPLATE_KEYS) if (typeof raw?.[k] === "string" && (raw[k] as string).trim()) out[k] = (raw[k] as string).trim();
    return out;
  } catch {
    return {};
  }
}

/**
 * A clinic's settings with the defaults filled in. Templates: the clinic's
 * own, else the wording saved for every clinic (`allClinicsJson`,
 * CallCenterSettings.flowTemplatesJson), else the built-in default.
 */
export function resolveFlowSettings(row: Partial<FlowSettingsRow> | null | undefined, allClinicsJson?: string | null): FlowSettings {
  const custom = parseTemplates(row?.templatesJson);
  const baseTemplates = { ...DEFAULT_TEMPLATES, ...parseTemplates(allClinicsJson) };
  const days = (row?.cardRequestDays ?? []).filter((d) => Number.isInteger(d) && d >= 0);
  return {
    preChargeDays: row?.preChargeDays ?? FLOW_DEFAULTS.preChargeDays,
    cardRequestDays: days.length ? [...days].sort((a, b) => a - b) : FLOW_DEFAULTS.cardRequestDays,
    cardRequestLookbackDays: row?.cardRequestLookbackDays ?? FLOW_DEFAULTS.cardRequestLookbackDays,
    lateCancelHours: row?.lateCancelHours ?? FLOW_DEFAULTS.lateCancelHours,
    noShowFeeCents: row?.noShowFeeCents ?? FLOW_DEFAULTS.noShowFeeCents,
    winBackDays: row?.winBackDays ?? FLOW_DEFAULTS.winBackDays,
    winBackSecondDays: row?.winBackSecondDays ?? FLOW_DEFAULTS.winBackSecondDays,
    reminderDaysBefore: row?.reminderDaysBefore ?? FLOW_DEFAULTS.reminderDaysBefore,
    reminderMinute: row?.reminderMinute ?? FLOW_DEFAULTS.reminderMinute,
    dayOfMinute: row?.dayOfMinute ?? FLOW_DEFAULTS.dayOfMinute,
    paused: (row?.pausedFlows ?? []).filter(isFlowKey),
    templates: { ...baseTemplates, ...custom },
    customTemplates: custom,
    baseTemplates,
    callScript: row?.callScript?.trim() || null,
  };
}

export function isPaused(s: Pick<FlowSettings, "paused">, flow: FlowKey): boolean {
  return s.paused.includes(flow);
}

const Minute = z.number().int().min(8 * 60).max(19 * 60);

/** What the settings page saves. null = back to the default; a missing field = unchanged. */
export const FlowSettingsInput = z
  .object({
    // Any of the templates (zod 4: a plain record with enum keys needs all of them).
    templates: z.partialRecord(z.enum(TEMPLATE_KEYS), z.string().max(600).nullable()).optional(),
    preChargeDays: z.number().int().min(1).max(14).nullable().optional(),
    cardRequestDays: z.array(z.number().int().min(0).max(60)).max(8).optional(),
    cardRequestLookbackDays: z.number().int().min(1).max(365).nullable().optional(),
    lateCancelHours: z.number().int().min(1).max(168).nullable().optional(),
    noShowFeeCents: z.number().int().min(100).max(50000).nullable().optional(),
    winBackDays: z.number().int().min(7).max(365).nullable().optional(),
    winBackSecondDays: z.number().int().min(7).max(365).nullable().optional(),
    reminderDaysBefore: z.number().int().min(2).max(7).nullable().optional(),
    reminderMinute: Minute.nullable().optional(),
    dayOfMinute: Minute.nullable().optional(),
    callScript: z.string().max(4000).nullable().optional(),
  })
  .strict();
export type FlowSettingsPatch = z.infer<typeof FlowSettingsInput>;

/** Card request days: each later than the one before. */
export function cardDaysProblem(days: number[]): string | null {
  for (let i = 1; i < days.length; i++) if (days[i] <= days[i - 1]) return "Card request days must go up, like 0, 2, 5, 10.";
  return null;
}
