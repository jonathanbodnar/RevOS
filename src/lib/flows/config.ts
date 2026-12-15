/**
 * Loading and saving each clinic's flow settings (server only).
 */
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { DEFAULT_REMINDER_TIMING, type ReminderTiming } from "../texting/schedule";
import { isFlowKey, resolveFlowSettings, type FlowKey, type FlowSettings, type FlowSettingsPatch } from "./settings";
import { DEFAULT_TEMPLATES, TEMPLATE_KEYS, templateProblems, type TemplateKey } from "./templates";

export async function loadFlowSettings(clinicId: string | null | undefined): Promise<FlowSettings> {
  if (!clinicId) return resolveFlowSettings(null);
  const row = await prisma.clinicFlowSettings.findUnique({ where: { clinicId } });
  return resolveFlowSettings(row);
}

/** Settings per clinic for one run (each clinic read once). */
export function flowSettingsCache() {
  const cache = new Map<string, Promise<FlowSettings>>();
  return (clinicId: string | null | undefined): Promise<FlowSettings> => {
    const key = clinicId ?? "";
    let hit = cache.get(key);
    if (!hit) {
      hit = loadFlowSettings(clinicId);
      cache.set(key, hit);
    }
    return hit;
  };
}

/** The appointment reminder timing a clinic uses. */
export function reminderTiming(s: FlowSettings): ReminderTiming {
  return {
    daysBefore: s.reminderDaysBefore ?? DEFAULT_REMINDER_TIMING.daysBefore,
    minute: s.reminderMinute ?? DEFAULT_REMINDER_TIMING.minute,
    dayOfMinute: s.dayOfMinute ?? DEFAULT_REMINDER_TIMING.dayOfMinute,
  };
}

/** Pause or resume one flow at one clinic. */
export async function setFlowPaused(input: { clinicId: string; flow: FlowKey; paused: boolean; userId: string; role: string | null }) {
  const cur = await prisma.clinicFlowSettings.findUnique({ where: { clinicId: input.clinicId } });
  const now = new Set((cur?.pausedFlows ?? []).filter(isFlowKey));
  if (input.paused) now.add(input.flow);
  else now.delete(input.flow);
  const pausedFlows = [...now];
  await prisma.clinicFlowSettings.upsert({
    where: { clinicId: input.clinicId },
    create: { clinicId: input.clinicId, pausedFlows, updatedById: input.userId },
    update: { pausedFlows, updatedById: input.userId },
  });
  await logAudit({
    actorId: input.userId,
    actorRole: input.role,
    clinicId: input.clinicId,
    action: input.paused ? "flow.pause" : "flow.resume",
    targetType: "Clinic",
    targetId: input.clinicId,
    metadata: { flow: input.flow },
  });
  return pausedFlows;
}

/**
 * Save a clinic's settings. Templates are checked first (each must pass
 * templateProblems); a template equal to the default is stored as "default".
 * Returns the problems by template when any fail; nothing is saved then.
 */
export async function saveFlowSettings(input: {
  clinicId: string;
  patch: FlowSettingsPatch;
  userId: string;
  role: string | null;
}): Promise<{ ok: true; changed: string[] } | { ok: false; problems: Partial<Record<TemplateKey, string[]>>; error: string }> {
  const { patch } = input;
  const cur = await prisma.clinicFlowSettings.findUnique({ where: { clinicId: input.clinicId } });
  const data: Record<string, unknown> = {};
  const changed: string[] = [];

  if (patch.templates) {
    const problems: Partial<Record<TemplateKey, string[]>> = {};
    const custom = resolveFlowSettings(cur).customTemplates;
    for (const k of TEMPLATE_KEYS) {
      if (!(k in patch.templates)) continue;
      const body = patch.templates[k]?.trim() ?? null;
      if (!body || body === DEFAULT_TEMPLATES[k]) {
        if (custom[k] !== undefined) changed.push(`template:${k}`);
        delete custom[k];
        continue;
      }
      const p = templateProblems(k, body);
      if (p.length) problems[k] = p;
      else if (custom[k] !== body) {
        custom[k] = body;
        changed.push(`template:${k}`);
      }
    }
    if (Object.keys(problems).length) return { ok: false, problems, error: "Some texts need changes before they can be saved." };
    data.templatesJson = Object.keys(custom).length ? JSON.stringify(custom) : null;
  }
  for (const k of [
    "preChargeDays",
    "lateCancelHours",
    "noShowFeeCents",
    "winBackDays",
    "winBackSecondDays",
    "reminderDaysBefore",
    "reminderMinute",
    "dayOfMinute",
  ] as const) {
    if (patch[k] === undefined) continue;
    if ((cur?.[k] ?? null) !== patch[k]) changed.push(k);
    data[k] = patch[k];
  }
  if (patch.cardRequestDays !== undefined) {
    const days = [...patch.cardRequestDays];
    if (JSON.stringify(cur?.cardRequestDays ?? []) !== JSON.stringify(days)) changed.push("cardRequestDays");
    data.cardRequestDays = days;
  }
  if (patch.callScript !== undefined) {
    const script = patch.callScript?.trim() || null;
    if ((cur?.callScript ?? null) !== script) changed.push("callScript");
    data.callScript = script;
  }
  if (!changed.length) return { ok: true, changed };
  await prisma.clinicFlowSettings.upsert({
    where: { clinicId: input.clinicId },
    create: { clinicId: input.clinicId, ...data, updatedById: input.userId },
    update: { ...data, updatedById: input.userId },
  });
  await logAudit({
    actorId: input.userId,
    actorRole: input.role,
    clinicId: input.clinicId,
    action: "flow.settings.update",
    targetType: "Clinic",
    targetId: input.clinicId,
    metadata: { changed },
  });
  return { ok: true, changed };
}
