/**
 * The flows' anomaly checks for Lisa's queue.
 *
 *   - unanswered_text: a patient (or lead) texted Premier Wellness and nobody
 *     answered within a business day (clinic time; weekends don't count).
 *     Keyword replies (STOP, START, HELP, YES) are answered automatically and
 *     don't count. An answer is a text a person sent them, or anything a
 *     person did on their lead (a call, a mark) after the text arrived.
 *     One item per phone: their latest unanswered text in the last 14 days.
 *     Never shows what they wrote.
 */
import { prisma } from "../prisma";
import { decryptField } from "../encryption";
import { formatPhone } from "../phone";
import { loadRules } from "../call-center/access";
import { DEFAULT_RULES } from "../call-center/rules";
import { classifyReply } from "../texting/messages";
import { oneBusinessDayAfter, shortDate } from "../flows/rules";
import type { AnomalyCheck, AnomalyItem } from "./types";

const LOOK_BACK_MS = 14 * 86_400_000;

async function unansweredTexts(now: Date): Promise<AnomalyItem[]> {
  const inbound = await prisma.smsMessage.findMany({
    where: { direction: "in", createdAt: { gte: new Date(now.getTime() - LOOK_BACK_MS), lte: now } },
    orderBy: { createdAt: "desc" },
    select: { id: true, phone: true, body: true, createdAt: true, clinicId: true, leadId: true, customerId: true },
    take: 1000,
  });
  const tzFor = new Map<string, string>();
  const tz = async (clinicId: string | null) => {
    if (!clinicId) return DEFAULT_RULES.timezone;
    if (!tzFor.has(clinicId)) tzFor.set(clinicId, (await loadRules(clinicId)).timezone);
    return tzFor.get(clinicId)!;
  };
  const seen = new Set<string>();
  const items: AnomalyItem[] = [];
  for (const m of inbound) {
    // Newest first: only each phone's latest text that needed a person.
    if (seen.has(m.phone)) continue;
    const words = decryptField(m.body) ?? "";
    if (classifyReply(words)) continue;
    seen.add(m.phone);
    const zone = await tz(m.clinicId);
    if (oneBusinessDayAfter(m.createdAt, zone) > now) continue;
    const [staffText, deskTouch] = await Promise.all([
      prisma.smsMessage.count({ where: { phone: m.phone, direction: "out", sentById: { not: null }, createdAt: { gt: m.createdAt } } }),
      m.leadId ? prisma.leadActivity.count({ where: { leadId: m.leadId, userId: { not: null }, at: { gt: m.createdAt } } }) : Promise.resolve(0),
    ]);
    if (staffText || deskTouch) continue;
    const who = m.customerId
      ? await prisma.customer.findUnique({ where: { id: m.customerId }, select: { firstName: true, lastName: true } })
      : m.leadId
        ? await prisma.lead.findUnique({ where: { id: m.leadId }, select: { firstName: true, lastName: true } })
        : null;
    const name = [who?.firstName, who?.lastName].filter(Boolean).join(" ") || formatPhone(m.phone);
    items.push({
      kind: "unanswered_text",
      clinicId: m.clinicId,
      customerId: m.customerId,
      title: `${name} texted and nobody answered`,
      detail: `They texted on ${shortDate(m.createdAt, zone)}. Nobody replied or called within a business day.`,
      since: m.createdAt,
      href: m.leadId && m.clinicId ? `/call-center/${m.clinicId}?open=${m.leadId}` : m.customerId ? `/clinic/customers/${m.customerId}` : "/admin/flows",
    });
  }
  return items;
}

export const flowChecks: AnomalyCheck[] = [
  { kind: "unanswered_text", label: "A patient texted and nobody answered within a business day", run: unansweredTexts },
];
