import type { PaymentMethod } from "@prisma/client";
import { prisma } from "@/lib/prisma";

/**
 * The Fortis-linked card to charge for a saved card row.
 *
 * Cards saved through LunarPay were linked to their Fortis tokens (the same
 * stored cards, in Premier's own Fortis account) when RevOS moved to Fortis,
 * so nobody ever re-enters a card. The few rows left unlinked are duplicates
 * of a card already linked on the same patient (same last 4 and expiry):
 * such a row uses that linked twin. Null only when no linked card matches.
 */
export async function linkedCard(pm: PaymentMethod): Promise<(PaymentMethod & { fortisAccountVaultId: string }) | null> {
  if (pm.fortisAccountVaultId) return pm as PaymentMethod & { fortisAccountVaultId: string };
  if (!pm.lastDigits) return null;
  const twin = await prisma.paymentMethod.findFirst({
    where: {
      customerId: pm.customerId,
      isActive: true,
      fortisAccountVaultId: { not: null },
      lastDigits: pm.lastDigits,
      expMonth: pm.expMonth,
      expYear: pm.expYear,
    },
    orderBy: { createdAt: "desc" },
  });
  return twin as (PaymentMethod & { fortisAccountVaultId: string }) | null;
}

/** When no linked card matches: never ask anyone to re-enter a card. */
export const UNLINKED_CARD_MESSAGE =
  "This card isn't connected to Fortis yet. RevOS support will connect it; the patient doesn't need to give it again.";

type CardKey = { fortisAccountVaultId: string | null; lastDigits: string | null; expMonth: string | null; expYear: string | null };

/**
 * A patient's cards as people should see them: one row per card. A row left
 * unlinked when RevOS moved to Fortis that duplicates a linked card (same
 * last 4 and expiry, saved twice through LunarPay) is left out; charging it
 * would use the linked one anyway (linkedCard).
 */
export function withoutLinkedDuplicates<T extends CardKey>(cards: T[]): T[] {
  const key = (c: CardKey) => `${c.lastDigits}|${c.expMonth}|${c.expYear}`;
  const linked = new Set(cards.filter((c) => c.fortisAccountVaultId && c.lastDigits).map(key));
  return cards.filter((c) => !!c.fortisAccountVaultId || !c.lastDigits || !linked.has(key(c)));
}
