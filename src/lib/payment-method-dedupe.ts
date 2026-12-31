/**
 * De-duplicating vaulted cards.
 *
 * Fortis mints a NEW account vault every time a card is tokenized, even for
 * the identical card on the identical customer, so our `@unique` on
 * fortisAccountVaultId never catches a re-add on its own. So a
 * patient who saves a card via the update-card link and then types the same
 * card again at checkout silently ends up with two rows for one piece of
 * plastic, and their "default" card and the card backing their subscription can
 * drift apart.
 *
 * Scope, honestly stated: this collapses re-adds of the same card on the same
 * profile. It does NOT address duplicates created by merging two profiles —
 * at vault time those cards belonged to two different Customer rows, so no
 * per-customer lookup could have caught them.
 */
import { prisma } from "./prisma";
import { z } from "zod";

// Validate at the shared boundary: callers include public checkout/save-card
// routes, and TypeScript alone cannot reject runtime query-operator objects.
const VaultedCardInput = z.object({
  customerId: z.string().min(1),
  setDefault: z.boolean(),
  card: z.object({
    fortisAccountVaultId: z.string().min(1).max(64),
    sourceType: z.string().min(1),
    lastDigits: z.string().nullable(),
    nameHolder: z.string().nullable(),
    expMonth: z.string().nullable(),
    expYear: z.string().nullable(),
  }),
});

export type VaultedCard = {
  fortisAccountVaultId: string;
  sourceType: string;
  lastDigits: string | null;
  nameHolder: string | null;
  expMonth: string | null;
  expYear: string | null;
};

/**
 * Record a freshly vaulted card, reusing the existing row when it is the same
 * card. Same card = same customer + same last four + same type. Expiry is
 * deliberately NOT part of the identity: a renewed card keeps its number and
 * only moves the expiry, and that should update the row rather than add one.
 */
export async function upsertVaultedCard(opts: {
  customerId: string;
  card: VaultedCard;
  setDefault: boolean;
}): Promise<{ id: string; deduped: boolean }> {
  const { customerId, card } = VaultedCardInput.parse(opts);
  let { setDefault } = VaultedCardInput.parse(opts);

  // Same vault => the very same card entry (a retry).
  const byVault = await prisma.paymentMethod.findUnique({
    where: { fortisAccountVaultId: card.fortisAccountVaultId },
  });
  if (byVault && byVault.customerId !== customerId) {
    throw new Error("Payment method belongs to a different customer.");
  }

  const sameCard =
    byVault ??
    (card.lastDigits
      ? await prisma.paymentMethod.findFirst({
          where: {
            customerId: { equals: customerId },
            lastDigits: card.lastDigits,
            sourceType: card.sourceType,
            isActive: true,
          },
          orderBy: { createdAt: "desc" },
        })
      : null);
  // A card the bank has a dispute on stays blocked however it comes back: any
  // row of this patient with the same last four and type that's blocked,
  // active or removed, carries its block onto the row saved now
  // (src/lib/disputes/billing-hold.ts).
  const found = card.lastDigits
    ? await prisma.paymentMethod.findFirst({
        where: { customerId: { equals: customerId }, lastDigits: card.lastDigits, sourceType: card.sourceType, blockedAt: { not: null } },
        orderBy: { blockedAt: "desc" },
      })
    : null;
  const blockedTwin = found?.blockedAt ? found : null;
  // Two active rows of the same card: the blocked one wins.
  const existing = !byVault && blockedTwin?.isActive ? blockedTwin : sameCard;
  const block =
    blockedTwin && !existing?.blockedAt
      ? { blockedAt: blockedTwin.blockedAt, blockedReason: blockedTwin.blockedReason, blockedDisputeId: blockedTwin.blockedDisputeId }
      : {};

  // A blocked card (a dispute with the bank) never becomes the default again.
  if (existing?.blockedAt || blockedTwin) setDefault = false;
  if (setDefault) {
    await prisma.paymentMethod.updateMany({
      where: { customerId: { equals: customerId }, isDefault: true },
      data: { isDefault: false },
    });
  }

  if (existing) {
    const updated = await prisma.paymentMethod.update({
      where: { id: existing.id },
      data: {
        // Point at the newest vault: it's the one we know works (and it links
        // a card saved before the move to Fortis).
        fortisAccountVaultId: card.fortisAccountVaultId,
        nameHolder: card.nameHolder ?? existing.nameHolder,
        expMonth: card.expMonth ?? existing.expMonth,
        expYear: card.expYear ?? existing.expYear,
        isActive: true,
        ...block,
        ...(setDefault ? { isDefault: true } : {}),
      },
    });
    return { id: updated.id, deduped: true };
  }

  const created = await prisma.paymentMethod.create({
    data: {
      customerId,
      fortisAccountVaultId: card.fortisAccountVaultId,
      sourceType: card.sourceType,
      lastDigits: card.lastDigits,
      nameHolder: card.nameHolder,
      expMonth: card.expMonth,
      expYear: card.expYear,
      isDefault: setDefault,
      ...block,
    },
  });
  return { id: created.id, deduped: false };
}
