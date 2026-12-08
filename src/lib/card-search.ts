import type { Prisma } from "@prisma/client";
import { prisma } from "./prisma";

/**
 * Card last-four search. Staff look patients up by the card on a statement
 * ("the charge on the card ending 9492"), so a search that is just four
 * digits, optionally with card words around it ("x9492", "•••• 9492",
 * "card ending 9492"), also matches saved cards. Only the last four digits
 * are ever stored (PaymentMethod.lastDigits), never a full card number.
 */
export function cardLastFour(q: string): string | null {
  const words = q.toLowerCase().replace(/\b(card|cards|ending|ends|end|in|with|last|four)\b/g, " ");
  if (/[a-wyz]/.test(words)) return null; // a name or email, not a card
  const digits = words.replace(/\D+/g, "");
  return digits.length === 4 ? digits : null;
}

export type CardMatch = { last4: string; exp: string | null; removed: boolean };

/**
 * Customers with a saved card (current or removed) ending in `last4`, at most
 * `take`, each with the card that matched. `customerWhere` narrows the
 * customers (a clinic's patients, or a provider's assigned ones).
 */
export async function customersByCard(
  last4: string,
  opts: { customerWhere?: Prisma.CustomerWhereInput; take?: number } = {},
): Promise<Map<string, CardMatch>> {
  const cards = await prisma.paymentMethod.findMany({
    where: {
      lastDigits: last4,
      ...(opts.customerWhere ? { customer: opts.customerWhere } : {}),
    },
    orderBy: [{ isActive: "desc" }, { createdAt: "desc" }],
    select: { customerId: true, lastDigits: true, expMonth: true, expYear: true, isActive: true },
    take: opts.take ?? 40,
  });
  const out = new Map<string, CardMatch>();
  for (const c of cards) {
    if (out.has(c.customerId)) continue;
    const exp = c.expMonth && c.expYear ? `${c.expMonth.padStart(2, "0")}/${c.expYear.slice(-2)}` : null;
    out.set(c.customerId, { last4: c.lastDigits ?? last4, exp, removed: !c.isActive });
  }
  return out;
}

/** "Card •••• 9492, exp 04/28 (removed)" for a results table. */
export function cardMatchLabel(m: CardMatch): string {
  return `Card •••• ${m.last4}${m.exp ? `, exp ${m.exp}` : ""}${m.removed ? " (removed)" : ""}`;
}
