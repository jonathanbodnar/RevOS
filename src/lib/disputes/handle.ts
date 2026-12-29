import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { encryptField } from "../encryption";

export const DISPUTE_NOTE_MAX = 1000;

export class DisputeError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/**
 * "Mark handled" on Admin → Disputes: who dealt with it and what they did
 * (the note is stored encrypted). Marking it again replaces the note. It
 * changes nothing at Fortis or on the charge.
 */
export async function markDisputeHandled(id: string, note: string, actor: { id: string; role: string }, now = new Date()): Promise<void> {
  const d = await prisma.dispute.findUnique({ where: { id }, select: { id: true, clinicId: true, caseNumber: true, status: true, handledAt: true } });
  if (!d) throw new DisputeError("That dispute isn't there any more.", 404);
  const trimmed = note.trim().slice(0, DISPUTE_NOTE_MAX);
  await prisma.dispute.update({ where: { id }, data: { handledAt: now, handledById: actor.id, notes: trimmed ? encryptField(trimmed) : null } });
  await logAudit({
    actorId: actor.id,
    actorRole: actor.role,
    clinicId: d.clinicId,
    action: "dispute.handled",
    targetType: "Dispute",
    targetId: d.id,
    // The note may name the patient: its length only.
    metadata: { caseNumber: d.caseNumber, status: d.status, again: !!d.handledAt, noteLength: trimmed.length },
  });
}
