/**
 * A card the bank has a dispute on is blocked: RevOS never charges it again
 * until a super admin unblocks it (./billing-hold.ts). No imports, so the
 * payment client and the routes can share it.
 */
export const BLOCKED_CARD_MESSAGE = "This card has a dispute with the bank, so RevOS won't charge it. Use a different card.";

/** Whether a card row (or the linked twin charged in its place) is blocked. */
export const isBlockedCard = (...cards: ({ blockedAt?: Date | null } | null | undefined)[]) => cards.some((c) => !!c?.blockedAt);
