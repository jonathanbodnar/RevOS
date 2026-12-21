/**
 * Saving the desk's texts (super admin, Texting page → Status texts): a
 * wording, a status's switch, or a reason list. Each is checked first and
 * recorded as one desk_texts.update audit row (what changed, never the words
 * of a patient's text).
 */
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import {
  DEFAULT_DESK_TEXTS,
  deskTextProblems,
  reasonListProblems,
  resolveDeskTexts,
  type DeskTextKey,
  type EditableReasonOutcome,
  type StatusTextOutcome,
} from "./desk-texts";

export type DeskTextsPatch =
  | { action: "template"; key: DeskTextKey; body: string | null }
  | { action: "status"; status: StatusTextOutcome; on: boolean }
  | { action: "reasons"; outcome: EditableReasonOutcome; reasons: string[] | null };

export async function saveDeskTexts(input: { patch: DeskTextsPatch; userId: string; role: string | null }) {
  const { patch } = input;
  const row = await prisma.callCenterSettings.findUnique({
    where: { id: "default" },
    select: { deskTemplatesJson: true, statusTextsJson: true, statusReasonsJson: true },
  });
  const cur = resolveDeskTexts(row);
  const data: Record<string, string | null> = {};
  let detail: Record<string, unknown>;

  if (patch.action === "template") {
    const body = patch.body?.trim() || null;
    const custom = { ...cur.custom };
    if (!body || body === DEFAULT_DESK_TEXTS[patch.key]) delete custom[patch.key];
    else {
      const problems = deskTextProblems(patch.key, body);
      if (problems.length) {
        await refused(input, { action: "template", key: patch.key, problems: problems.length });
        return { ok: false as const, problems, error: "That text needs changes before it can be saved." };
      }
      custom[patch.key] = body;
    }
    data.deskTemplatesJson = Object.keys(custom).length ? JSON.stringify(custom) : null;
    detail = { action: "template", key: patch.key, custom: !!custom[patch.key] };
  } else if (patch.action === "status") {
    data.statusTextsJson = JSON.stringify({ ...cur.statusOn, [patch.status]: patch.on });
    detail = { action: "status", status: patch.status, on: patch.on };
  } else {
    const list = patch.reasons?.map((r) => r.trim()).filter(Boolean) ?? null;
    if (list) {
      const problems = reasonListProblems(list);
      if (problems.length) {
        await refused(input, { action: "reasons", outcome: patch.outcome, problems: problems.length });
        return { ok: false as const, problems, error: problems.join(" ") };
      }
    }
    const saved: Record<string, string[]> = {};
    try {
      Object.assign(saved, JSON.parse(row?.statusReasonsJson ?? "{}"));
    } catch {
      // unreadable: start over
    }
    if (list) saved[patch.outcome] = list;
    else delete saved[patch.outcome];
    data.statusReasonsJson = Object.keys(saved).length ? JSON.stringify(saved) : null;
    detail = { action: "reasons", outcome: patch.outcome, count: list?.length ?? null };
  }

  await prisma.callCenterSettings.upsert({ where: { id: "default" }, create: { id: "default", ...data }, update: data });
  await logAudit({
    actorId: input.userId,
    actorRole: input.role,
    action: "desk_texts.update",
    targetType: "CallCenterSettings",
    targetId: "default",
    metadata: detail,
  });
  const after = await prisma.callCenterSettings.findUnique({
    where: { id: "default" },
    select: { deskTemplatesJson: true, statusTextsJson: true, statusReasonsJson: true },
  });
  return { ok: true as const, settings: resolveDeskTexts(after) };
}

async function refused(input: { userId: string; role: string | null }, metadata: Record<string, unknown>) {
  await logAudit({
    actorId: input.userId,
    actorRole: input.role,
    action: "desk_texts.update_refused",
    targetType: "CallCenterSettings",
    targetId: "default",
    metadata,
  });
}
