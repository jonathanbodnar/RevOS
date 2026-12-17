/**
 * What's left of the Dec 2026 move to RevOS billing + Fortis, for
 * Admin → Fortis billing (super admins):
 *
 *  - Status (read-only): subscriptions and plans by processor and status, and
 *    how many saved cards are linked to a Fortis token. RevOS bills only
 *    processor "fortis" rows; any other active row is billed by nobody.
 *  - Link cards: cards saved before Dec 2026 already live at Fortis as tokens
 *    (account vaults) in Premier's location, but some rows only carry the old
 *    processor's id. Match each to its token and save the token id. Nothing
 *    is charged; safe to run again.
 */
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { payments, type VaultSummary } from "@/lib/payments";

// ── Status ───────────────────────────────────────────────────────────────────

export async function migrationStatus() {
  const [subs, schedules, activeCards, linkedCards, unlinkedBilling] = await Promise.all([
    prisma.subscription.groupBy({ by: ["processor", "status"], _count: { _all: true } }),
    prisma.paymentSchedule.groupBy({ by: ["processor", "status"], _count: { _all: true } }),
    prisma.paymentMethod.count({ where: { isActive: true } }),
    prisma.paymentMethod.count({ where: { isActive: true, fortisAccountVaultId: { not: null } } }),
    prisma.subscription.count({
      where: { status: "active", paymentMethod: { fortisAccountVaultId: null } },
    }),
  ]);
  return {
    subscriptions: subs.map((r) => ({ processor: r.processor, status: r.status, count: r._count._all })),
    schedules: schedules.map((r) => ({ processor: r.processor, status: r.status, count: r._count._all })),
    cards: { active: activeCards, linked: linkedCards },
    activeSubscriptionsWithUnlinkedCard: unlinkedBilling,
  };
}

// ── 1. Link cards ────────────────────────────────────────────────────────────

const norm = (s: string | null | undefined) =>
  String(s ?? "").toLowerCase().replace(/[^a-z]/g, "");

/** "MMYY" from a card row's month and year ("4", "2027" → "0427"). */
function expKey(month: string | null, year: string | null): string | null {
  if (!month || !year) return null;
  const m = month.replace(/\D/g, "").padStart(2, "0").slice(-2);
  const y = year.replace(/\D/g, "").slice(-2);
  return m.length === 2 && y.length === 2 ? `${m}${y}` : null;
}

export type LinkResult = {
  scanned: number;
  vaults: number;
  linked: { paymentMethodId: string; accountVaultId: string; how: string }[];
  ambiguous: { paymentMethodId: string; candidates: number }[];
  notFound: string[];
};

/**
 * Match unlinked active cards to Fortis vaults: the same last four and expiry,
 * and the same holder name or the same email on the vault's contact. Only a
 * single, unclaimed match is linked; anything else is reported, never guessed.
 */
export async function linkCardsToFortis(opts: { dryRun: boolean }): Promise<LinkResult> {
  const cards = await prisma.paymentMethod.findMany({
    where: { isActive: true, fortisAccountVaultId: null, sourceType: "cc" },
    include: { customer: { select: { email: true, firstName: true, lastName: true } } },
  });
  const claimed = new Set(
    (
      await prisma.paymentMethod.findMany({
        where: { fortisAccountVaultId: { not: null } },
        select: { fortisAccountVaultId: true },
      })
    ).map((r) => r.fortisAccountVaultId!),
  );

  const vaults: VaultSummary[] = [];
  for await (const v of payments.listVaults()) {
    if (v.active && !claimed.has(v.accountVaultId)) vaults.push(v);
  }
  const byLast4Exp = new Map<string, VaultSummary[]>();
  for (const v of vaults) {
    const k = `${v.lastDigits}|${expKey(v.expMonth, v.expYear)}`;
    byLast4Exp.set(k, [...(byLast4Exp.get(k) ?? []), v]);
  }

  const result: LinkResult = { scanned: cards.length, vaults: vaults.length, linked: [], ambiguous: [], notFound: [] };
  const used = new Set<string>();
  for (const card of cards) {
    const exp = expKey(card.expMonth, card.expYear);
    if (!card.lastDigits || !exp) {
      result.notFound.push(card.id);
      continue;
    }
    const pool = (byLast4Exp.get(`${card.lastDigits}|${exp}`) ?? []).filter((v) => !used.has(v.accountVaultId));
    const holder = norm(card.nameHolder) || norm(`${card.customer.firstName ?? ""}${card.customer.lastName ?? ""}`);
    const email = (card.customer.email ?? "").toLowerCase();
    const byEmail = email ? pool.filter((v) => v.contactEmail && v.contactEmail.toLowerCase() === email) : [];
    const byName = holder ? pool.filter((v) => norm(v.nameHolder) === holder) : [];
    let pick: VaultSummary | null = null;
    let how = "";
    if (byEmail.length === 1) {
      pick = byEmail[0];
      how = "last4+exp+email";
    } else if (byName.length === 1) {
      pick = byName[0];
      how = "last4+exp+name";
    } else if (pool.length === 1 && !byEmail.length && !byName.length) {
      // One vault with this card number and expiry, but neither the name nor
      // the email confirms it: report, don't guess.
      result.ambiguous.push({ paymentMethodId: card.id, candidates: 1 });
      continue;
    }
    if (!pick) {
      if (pool.length) result.ambiguous.push({ paymentMethodId: card.id, candidates: pool.length });
      else result.notFound.push(card.id);
      continue;
    }
    used.add(pick.accountVaultId);
    result.linked.push({ paymentMethodId: card.id, accountVaultId: pick.accountVaultId, how });
    if (!opts.dryRun) {
      await prisma.paymentMethod.update({
        where: { id: card.id },
        data: { fortisAccountVaultId: pick.accountVaultId },
      });
    }
  }

  await logAudit({
    actorId: null,
    actorRole: "SYSTEM",
    clinicId: null,
    action: opts.dryRun ? "fortis_move.link_cards.dry_run" : "fortis_move.link_cards",
    targetType: "PaymentMethod",
    targetId: "ALL",
    metadata: {
      scanned: result.scanned,
      vaults: result.vaults,
      linked: result.linked.length,
      ambiguous: result.ambiguous.length,
      notFound: result.notFound.length,
    },
  });
  return result;
}
