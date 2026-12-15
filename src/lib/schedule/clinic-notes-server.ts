/**
 * Clinic notes in RevOS (Lisa's request): the visit notes providers write in
 * the clinic's CRM, read into the patient's Notes tab, read-only and marked
 * with where they came from. Zenoti and Mindbody notes are pulled through the
 * clinic's connection ("Get notes from Zenoti"); Aesthetic Record has no API,
 * so its notes come from an export file (the clinic_notes sheet importer).
 * The text is encrypted at rest like RevOS's own notes.
 */
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { decryptField, encryptField, isDecryptFailure } from "../encryption";
import { normalizePhone } from "../phone";
import { adapterFor } from "../crm";
import { connectedCrm } from "../crm/integrations";
import { CrmError, type CrmProvider } from "../crm/types";

/** Notes pulled per patient per pull. */
export const NOTES_PER_PULL = 100;

export const NOTE_SOURCE_LABEL: Record<string, string> = {
  zenoti: "Zenoti",
  mindbody: "Mindbody",
  aesthetic_record: "Aesthetic Record export",
};

export type ClinicNoteView = {
  id: string;
  source: string;
  sourceLabel: string;
  author: string | null;
  notedAt: string;
  /** Null when it can't be decrypted. */
  body: string | null;
};

export async function loadClinicNotes(customerId: string, clinicId: string): Promise<ClinicNoteView[]> {
  const rows = await prisma.crmNote.findMany({
    where: { customerId, clinicId },
    orderBy: { notedAt: "desc" },
    take: 300,
  });
  return rows.map((r) => {
    const body = decryptField(r.body);
    return {
      id: r.id,
      source: r.source,
      sourceLabel: NOTE_SOURCE_LABEL[r.source] ?? r.source,
      author: r.author,
      notedAt: r.notedAt.toISOString(),
      body: body === null || isDecryptFailure(body) ? null : body,
    };
  });
}

/** Can this clinic's CRM give RevOS visit notes? (For the button on the Notes tab.) */
export async function notesSourceFor(clinicId: string): Promise<{ provider: CrmProvider; label: string } | null> {
  const crm = await connectedCrm(clinicId);
  if (!crm) return null;
  const adapter = adapterFor(crm.provider);
  if (!adapter.fetchNotes || adapter.unavailableReason()) return null;
  return { provider: crm.provider, label: adapter.label };
}

export type PullResult = { ok: true; found: number; added: number; notes: ClinicNoteView[] } | { ok: false; status: number; error: string };

/** Pull one patient's notes from the clinic's CRM. Notes already in RevOS are skipped. */
export async function pullClinicNotes(clinicId: string, customerId: string, actor: { id: string; role: string }): Promise<PullResult> {
  const crm = await connectedCrm(clinicId);
  const adapter = crm ? adapterFor(crm.provider) : null;
  if (!crm || !adapter?.fetchNotes) {
    return { ok: false, status: 409, error: "This clinic's CRM isn't connected for notes. Aesthetic Record notes come from an export file." };
  }
  const customer = await prisma.customer.findFirst({
    where: { id: customerId, clinicId },
    select: { id: true, phone: true, email: true, firstName: true, lastName: true },
  });
  if (!customer) return { ok: false, status: 404, error: "Patient not found" };
  // The CRM's own id, when the patient's lead came from this CRM.
  const lead = await prisma.lead.findFirst({
    where: { clinicId, customerId, source: crm.provider, externalId: { not: null } },
    select: { externalId: true },
  });
  const phone = normalizePhone(customer.phone);
  try {
    const records = await adapter.fetchNotes(
      crm.credentials,
      {
        externalId: lead?.externalId ?? null,
        phone: phone && phone.length === 10 ? phone : null,
        email: customer.email,
        firstName: customer.firstName,
        lastName: customer.lastName,
      },
      { limit: NOTES_PER_PULL },
    );
    const existing = records.length
      ? await prisma.crmNote.findMany({
          where: { clinicId, source: crm.provider, externalId: { in: records.map((r) => r.externalId) } },
          select: { externalId: true },
        })
      : [];
    const have = new Set(existing.map((e) => e.externalId));
    const fresh = records.filter((r) => !have.has(r.externalId));
    if (fresh.length) {
      await prisma.crmNote.createMany({
        data: fresh.map((r) => ({
          clinicId,
          customerId,
          source: crm.provider,
          externalId: r.externalId.slice(0, 120),
          notedAt: r.notedAt,
          author: r.author,
          body: encryptField(r.body) ?? "",
        })),
        skipDuplicates: true,
      });
    }
    await logAudit({
      actorId: actor.id,
      actorRole: actor.role,
      clinicId,
      action: "crm.notes.pull",
      targetType: "Customer",
      targetId: customerId,
      metadata: { provider: crm.provider, found: records.length, added: fresh.length },
    });
    return { ok: true, found: records.length, added: fresh.length, notes: await loadClinicNotes(customerId, clinicId) };
  } catch (e) {
    const message = e instanceof CrmError ? e.message : "Couldn't read notes from the CRM. Try again later.";
    if (!(e instanceof CrmError)) console.error("[clinic-notes] pull failed", crm.provider, e);
    await logAudit({
      actorId: actor.id,
      actorRole: actor.role,
      clinicId,
      action: "crm.notes.pull_failed",
      targetType: "Customer",
      targetId: customerId,
      metadata: { provider: crm.provider, kind: e instanceof CrmError ? e.kind : "unexpected" },
    });
    return { ok: false, status: e instanceof CrmError && e.kind === "not_found" ? 404 : 502, error: message };
  }
}
