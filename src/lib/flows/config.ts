/**
 * Loading and saving each clinic's flow settings (server only).
 */
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { DEFAULT_REMINDER_TIMING, type ReminderTiming } from "../texting/schedule";
import { isFlowKey, parseTemplates, resolveFlowSettings, type FlowKey, type FlowSettings, type FlowSettingsPatch } from "./settings";
import { DEFAULT_TEMPLATES, TEMPLATE_KEYS, templateProblems, type TemplateKey } from "./templates";

/** The flows' wording saved for every clinic (Admin → Flows → Texts for every clinic). */
async function allClinicsTemplates(): Promise<string | null> {
  const row = await prisma.callCenterSettings.findUnique({ where: { id: "default" }, select: { flowTemplatesJson: true } });
  return row?.flowTemplatesJson ?? null;
}

export async function loadFlowSettings(clinicId: string | null | undefined): Promise<FlowSettings> {
  const [row, all] = await Promise.all([clinicId ? prisma.clinicFlowSettings.findUnique({ where: { clinicId } }) : null, allClinicsTemplates()]);
  return resolveFlowSettings(row, all);
}

/**
 * Save the wording every clinic without its own uses. Each is checked first
 * (templateProblems); null or the built-in default puts the default back.
 */
export async function saveAllClinicsTemplate(input: { key: TemplateKey; body: string | null; userId: string; role: string | null }) {
  const custom = parseTemplates(await allClinicsTemplates());
  const body = input.body?.trim() || null;
  if (!body || body === DEFAULT_TEMPLATES[input.key]) delete custom[input.key];
  else {
    const problems = templateProblems(input.key, body);
    if (problems.length) {
      await logAudit({
        actorId: input.userId,
        actorRole: input.role,
        action: "flow.templates.update_refused",
        targetType: "CallCenterSettings",
        targetId: "default",
        metadata: { key: input.key, problems: problems.length },
      });
      return { ok: false as const, problems };
    }
    custom[input.key] = body;
  }
  const flowTemplatesJson = Object.keys(custom).length ? JSON.stringify(custom) : null;
  await prisma.callCenterSettings.upsert({ where: { id: "default" }, create: { id: "default", flowTemplatesJson }, update: { flowTemplatesJson } });
  await logAudit({
    actorId: input.userId,
    actorRole: input.role,
    action: "flow.templates.update",
    targetType: "CallCenterSettings",
    targetId: "default",
    metadata: { key: input.key, custom: !!custom[input.key] },
  });
  return { ok: true as const, templates: { ...DEFAULT_TEMPLATES, ...custom }, custom };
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

/** Clinics where this flow is paused. */
export async function pausedClinicIds(flow: FlowKey): Promise<string[]> {
  const rows = await prisma.clinicFlowSettings.findMany({ select: { clinicId: true, pausedFlows: true } });
  return rows.filter((r) => (r.pausedFlows ?? []).includes(flow)).map((r) => r.clinicId);
}

/**
 * A filter that leaves out paused clinics' enrolments, so they wait without
 * filling a batch ahead of everyone else's (rows with no clinic stay in).
 */
export async function notPausedWhere(flow: FlowKey): Promise<{ OR?: ({ clinicId: null } | { clinicId: { notIn: string[] } })[] }> {
  const paused = await pausedClinicIds(flow);
  return paused.length ? { OR: [{ clinicId: null }, { clinicId: { notIn: paused } }] } : {};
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
 * templateProblems); a template equal to every clinic's wording is stored as
 * "default", so it follows later changes to that wording.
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
    const resolved = resolveFlowSettings(cur, await allClinicsTemplates());
    const custom = resolved.customTemplates;
    for (const k of TEMPLATE_KEYS) {
      if (!(k in patch.templates)) continue;
      const body = patch.templates[k]?.trim() ?? null;
      // The wording every clinic uses is "default" for this clinic too.
      if (!body || body === resolved.baseTemplates[k]) {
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
    "cardRequestLookbackDays",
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
