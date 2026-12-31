/**
 * Money, in RevOS terms: save a card, charge it, hold / capture / void,
 * refund. Backed by Fortis (src/lib/fortis.ts) since Dec 2026, when Premier's
 * billing moved off its old processor. Routes use this, never fortis.ts directly.
 *
 * Errors come back as PaymentError with a `kind`:
 *   declined  Fortis processed it and the card was declined. Nothing charged;
 *             it goes to collections (failed Charge row + alert).
 *   rejected  Fortis refused this one request before processing (412 / 4xx:
 *             a field it won't take, a card it can't find). Nothing charged,
 *             and it isn't the patient's decline: no alert, nothing advanced.
 *   config    Fortis refused our credentials / setup, or is throttling us
 *             (401 / 403 / 406 / 429). Nothing charged, and every other
 *             request would fail the same way: stop.
 *   unknown   No answer (timeout, network, 5xx) or a result we can't read.
 *             The card may or may not have been charged: `charge` already
 *             looked it up once by its reference; check Fortis before anyone
 *             tries again. Never record it as a decline.
 */
import { randomBytes } from "crypto";
import { prisma } from "@/lib/prisma";
import { BLOCKED_CARD_MESSAGE } from "@/lib/disputes/blocked";
import { logChargeRefused } from "@/lib/disputes/refused";
import {
  APPROVED,
  CAPTURED,
  FORTIS_ID,
  fortis,
  fortisConfig,
  fortisConfigured,
  FortisError,
  PARTIAL_APPROVAL,
  STATUS_VOIDED,
  VOIDED,
  type FortisToken,
  type FortisTransaction,
} from "@/lib/fortis";

export type PaymentErrorKind = "declined" | "rejected" | "config" | "unknown";

export class PaymentError extends Error {
  status: number;
  kind: PaymentErrorKind;
  /** Fortis's id for a declined transaction, when it made one. */
  transactionId?: string;
  /** The reference the charge was sent with (look it up in Fortis by this). */
  reference?: string;
  constructor(message: string, status: number, kind: PaymentErrorKind, transactionId?: string, reference?: string) {
    super(message);
    this.status = status;
    this.kind = kind;
    this.transactionId = transactionId;
    this.reference = reference;
  }
}

/** What staff / payers are told when a charge's outcome is unknown. */
export const UNCONFIRMED_MESSAGE =
  "We couldn't confirm whether the card was charged. Don't try again: check the payment in Fortis first.";

/**
 * Who started a charge and why, for the card networks' stored-credential
 * rules (Fortis initiation_type; Mastercard AN 5524 codes). Renewals without
 * these flags get declined as generic "DECLINED" by issuers.
 */
export type ChargeKind =
  /** Patient on the page, paying once (the card is kept on file). */
  | "customer_once"
  /** Patient on the page, first payment of a subscription that renews. */
  | "first"
  /** Patient on the page, first payment of an installment plan. */
  | "first_installment"
  /** Staff charging a card on file, patient not present. */
  | "one_off"
  /** A subscription renewal (billing cron). */
  | "renewal"
  /** A scheduled installment (billing cron). */
  | "installment";

/**
 * Fortis's rules for these flags (checked against production, Dec 15 2026):
 * recurring_flag "yes" needs installment_counter (this payment's number in
 * the series); "installment" needs installment_counter and installment_total.
 * Without them Fortis refuses the sale (422 "Installment Counter cannot be
 * blank"). See `series` on charge().
 */
const FLAGS: Record<ChargeKind, { recurring_flag: "yes" | "no" | "installment"; initiation_type: string }> = {
  customer_once: { recurring_flag: "no", initiation_type: "C101" },
  first: { recurring_flag: "yes", initiation_type: "C103" },
  first_installment: { recurring_flag: "installment", initiation_type: "C104" },
  one_off: { recurring_flag: "no", initiation_type: "M101" },
  renewal: { recurring_flag: "yes", initiation_type: "M103" },
  installment: { recurring_flag: "installment", initiation_type: "M104" },
};

export type ProcessorTxn = {
  /** Fortis transaction id. */
  id: string;
  /** Cents. */
  amount: number;
  status: "paid" | "pending" | "authorized";
  paymentMethod: "cc" | "ach";
};

export type VaultSummary = {
  accountVaultId: string;
  sourceType: "cc" | "ach";
  lastDigits: string | null;
  expMonth: string | null;
  expYear: string | null;
  nameHolder: string | null;
  contactEmail: string | null;
  active: boolean;
};

function toVault(t: FortisToken): VaultSummary {
  const exp = (t.exp_date ?? "").replace(/\D/g, "");
  return {
    accountVaultId: String(t.id),
    sourceType: t.payment_method === "ach" ? "ach" : "cc",
    lastDigits: t.last_four ?? null,
    expMonth: exp.length === 4 ? exp.slice(0, 2) : null,
    expYear: exp.length === 4 ? `20${exp.slice(2)}` : null,
    nameHolder: t.account_holder_name ?? null,
    contactEmail: t.contact?.email ?? null,
    active: t.active === undefined || t.active === null ? true : !!t.active,
  };
}

/** Fortis's error → PaymentError, keeping what's safe to show staff. */
function fromFortis(e: unknown, reference?: string): PaymentError {
  if (e instanceof PaymentError) return e;
  if (e instanceof FortisError) {
    if (e.status === 503 && /configured/i.test(e.message)) {
      return new PaymentError(`Payments aren't set up right (${e.message}).`, 503, "config");
    }
    if (e.status === 0 || e.status >= 500) return new PaymentError(e.message, e.status || 504, "unknown", undefined, reference);
    if ([401, 403, 406, 429].includes(e.status)) {
      return new PaymentError(`Payments aren't set up right (${e.status}: ${e.message}).`, 503, "config");
    }
    return new PaymentError(e.message, e.status === 404 ? 404 : 400, "rejected");
  }
  return new PaymentError(e instanceof Error ? e.message : "Payment failed.", 500, "unknown", undefined, reference);
}

type SaleVerdict = "approved" | "partial" | "declined" | "unknown";

/**
 * Read a processed sale / auth: status_code 101/102 with reason 1000 is
 * approved, 301 or a 15xx–17xx reason is a decline, 1201 is a partial
 * approval. Anything else (including 1801 "duplicate", which means an earlier
 * identical charge went through) is unknown: never a decline.
 */
function verdict(t: FortisTransaction): SaleVerdict {
  const sc = t.status_code ?? t.status_id;
  const rc = t.reason_code_id;
  if (rc === PARTIAL_APPROVAL) return "partial";
  if ((sc === 101 || sc === 102) && rc === APPROVED) return "approved";
  if (sc === 301) return rc === 1801 ? "unknown" : "declined";
  if (rc != null && rc >= 1500 && rc < 1800) return "declined";
  return "unknown";
}

function declineMessage(t: FortisTransaction): string {
  const why = (t.verbiage ?? "").trim();
  return why ? `Declined: ${why}` : `Declined (code ${t.reason_code_id ?? "unknown"}).`;
}

function asTxn(t: FortisTransaction, fallbackAmount: number, status: ProcessorTxn["status"]): ProcessorTxn {
  const amount = t.transaction_amount ?? t.auth_amount;
  return {
    id: String(t.id),
    amount: Math.round(amount ?? fallbackAmount),
    status,
    paymentMethod: t.payment_method === "ach" ? "ach" : "cc",
  };
}

/** The Fortis transaction behind a Charge row (rows from before Fortis may not have one). */
export function fortisTransactionOf(charge: { fortisTransactionId: string | null }): string {
  if (!charge.fortisTransactionId) {
    throw new PaymentError(
      "This charge is from before Dec 2026 and has no Fortis transaction on record. Handle it in the Fortis portal.",
      409,
      "rejected",
    );
  }
  return charge.fortisTransactionId;
}

const clip = (s: string | undefined, n: number) => (s ? s.slice(0, n) : undefined);

const clamp999 = (n: number) => Math.min(999, Math.max(1, Math.round(n)));

/** installment_counter / installment_total for the kinds whose recurring_flag needs them. */
function seriesFields(kind: ChargeKind, series?: { number: number; total?: number }): { installment_counter?: number; installment_total?: number } {
  const flag = FLAGS[kind].recurring_flag;
  if (flag === "no") return {};
  const number = clamp999(series?.number ?? (kind === "renewal" ? 2 : 1));
  if (flag === "yes") return { installment_counter: number };
  const total = clamp999(Math.max(series?.total ?? number, number));
  return { installment_counter: number, installment_total: total };
}

/** transaction_api_id (≤ 64): "rev-" + our reference. */
function apiId(reference: string): string {
  return `rev-${reference}`.slice(0, 64);
}

const newReference = () => randomBytes(12).toString("hex");

/** How long to wait before looking up a charge that got no answer. */
const LOOKUP_DELAY_MS = process.env.NODE_ENV === "test" ? 0 : 2000;

/**
 * An answered sale / auth → the transaction, or the right error. A partial
 * approval is voided (best effort) and reported as a decline; if the void
 * fails it's unknown, so nobody charges again on top of it.
 */
function settle(t: FortisTransaction, amount: number, reference: string): ProcessorTxn {
  const v = verdict(t);
  if (v === "approved") return asTxn(t, amount, (t.status_code ?? t.status_id) === 102 ? "pending" : "paid");
  if (v === "declined") throw new PaymentError(declineMessage(t), 402, "declined", t.id ? String(t.id) : undefined, reference);
  if (v === "partial") {
    void fortis.void(String(t.id)).catch((e) => console.error(`[payments] couldn't void partial approval ${t.id}`, e));
    throw new PaymentError(
      `Only part of the amount was approved, so the charge was cancelled. Fortis transaction ${t.id}: confirm it shows voided.`,
      402,
      "unknown",
      String(t.id),
      reference,
    );
  }
  throw new PaymentError(`Fortis answered with an unexpected result (code ${t.reason_code_id ?? "?"}). ${UNCONFIRMED_MESSAGE}`, 502, "unknown", t.id ? String(t.id) : undefined, reference);
}

/** Fortis tokens made for a public page must be fresh (the payer just typed the card). */
const PUBLIC_TOKEN_MAX_AGE_S = 3 * 60 * 60;

export const payments = {
  configured: fortisConfigured,

  /** A Fortis Elements client token that saves a card without charging it. */
  async cardFormToken(): Promise<string> {
    try {
      return await fortis.tokenizationIntention();
    } catch (e) {
      throw fromFortis(e);
    }
  },

  /**
   * A card the browser just saved, read back from Fortis: it must be an
   * active card in our location (cards only: ACH needs its own endpoint),
   * and for public pages it must have been made in the last few hours.
   */
  async vaultedCard(accountVaultId: string, opts: { fresh?: boolean } = {}): Promise<VaultSummary> {
    const notSaved = () => new PaymentError("The card wasn't saved. Please enter it again.", 400, "rejected");
    if (!FORTIS_ID.test(accountVaultId)) throw notSaved();
    let t: FortisToken;
    try {
      t = await fortis.getToken(accountVaultId);
    } catch (e) {
      const err = fromFortis(e);
      if (err.status === 404) throw notSaved();
      throw err;
    }
    const v = toVault(t);
    const location = fortisConfig().locationId;
    if (t.location_id && location && t.location_id !== location) throw notSaved();
    if (opts.fresh && t.created_ts && Date.now() / 1000 - t.created_ts > PUBLIC_TOKEN_MAX_AGE_S) throw notSaved();
    if (!v.active) throw new PaymentError("That card is no longer active. Enter it again.", 400, "rejected");
    if (v.sourceType !== "cc") throw new PaymentError("Only cards are accepted here. Please enter a card.", 400, "rejected");
    return v;
  },

  /** Every saved card in our location (for linking cards saved before Dec 2026). */
  async *listVaults(): AsyncGenerator<VaultSummary> {
    for (let page = 1; page < 1000; page++) {
      let r: Awaited<ReturnType<typeof fortis.listTokens>>;
      try {
        r = await fortis.listTokens(page);
      } catch (e) {
        throw fromFortis(e);
      }
      for (const t of r.list) yield toVault(t);
      if (!r.more || r.list.length === 0) return;
    }
  },

  /**
   * Charge a saved card. Approved → the transaction; anything else throws.
   *
   * - If Fortis refuses the flagged request (412 or 422: validation, nothing
   *   processed), it's sent once more without the flags (what the old processor did
   *   for years), so a field Fortis wants and we didn't send never stops a
   *   payment.
   * - No answer: it's looked up once by its reference; found approved →
   *   success, else PaymentError "unknown" carrying the reference.
   * - A partial approval is voided and reported as a decline (the shortfall
   *   would otherwise never be collected).
   */
  async charge(opts: {
    accountVaultId: string;
    /** Cents, fee included. */
    amount: number;
    description: string;
    kind: ChargeKind;
    /**
     * Our own reference (a billing attempt id), sent as transaction_api_id so
     * an unanswered charge can be looked up in Fortis. One is made up when
     * not given.
     */
    reference?: string;
    /**
     * Where this payment sits in its series: `number` (1 = the first
     * payment) and, for an installment plan, `total`. Defaults: 1 for a
     * first payment, 2 for a renewal; installments default to 1 of 1.
     */
    series?: { number: number; total?: number };
  }): Promise<{ data: ProcessorTxn; reference: string }> {
    const reference = opts.reference ?? newReference();
    // A card with a dispute is never charged, whoever asks (src/lib/disputes/billing-hold.ts).
    if (await payments.vaultBlocked(opts.accountVaultId)) {
      await payments.refusedBlocked("payments.charge", { accountVaultId: opts.accountVaultId });
      throw new PaymentError(BLOCKED_CARD_MESSAGE, 409, "rejected", undefined, reference);
    }
    const base = {
      transaction_amount: Math.round(opts.amount),
      token_id: opts.accountVaultId,
      description: clip(opts.description, 64),
      transaction_api_id: apiId(reference),
    };
    let t: FortisTransaction;
    try {
      try {
        t = await fortis.saleByToken({ ...base, ...FLAGS[opts.kind], ...seriesFields(opts.kind, opts.series) });
      } catch (e) {
        if (!(e instanceof FortisError) || (e.status !== 412 && e.status !== 422)) throw e;
        console.warn(`[payments] Fortis refused the flagged sale (${e.status}: ${e.message}); resending without the flags`);
        t = await fortis.saleByToken(base);
      }
    } catch (e) {
      const err = fromFortis(e, reference);
      if (err.kind !== "unknown") throw err;
      // No answer: did it go through? One look, a moment later.
      await new Promise((r) => setTimeout(r, LOOKUP_DELAY_MS));
      const found = await payments.findCharge(reference).catch(() => null);
      if (found) return { data: found, reference };
      throw err;
    }
    return { data: settle(t, opts.amount, reference), reference };
  },

  /** Whether a card row with this Fortis vault is blocked (the bank has a dispute on it). */
  async vaultBlocked(accountVaultId: string): Promise<boolean> {
    return (await prisma.paymentMethod.count({ where: { fortisAccountVaultId: accountVaultId, blockedAt: { not: null } } })) > 0;
  },

  /**
   * Whether the card a Fortis transaction (a hold) was made on is blocked:
   * the charge's card row, or another row of the same card (its linked twin:
   * same patient, last 4 and expiry).
   */
  async transactionCardBlocked(transactionId: string): Promise<string | null> {
    const ch = await prisma.charge.findFirst({
      where: { fortisTransactionId: transactionId },
      select: { customerId: true, paymentMethod: { select: { id: true, blockedAt: true, lastDigits: true, expMonth: true, expYear: true } } },
    });
    const pm = ch?.paymentMethod;
    if (!pm) return null;
    if (pm.blockedAt) return pm.id;
    if (!pm.lastDigits) return null;
    const twin = await prisma.paymentMethod.findFirst({ where: { customerId: ch.customerId, lastDigits: pm.lastDigits, expMonth: pm.expMonth, expYear: pm.expYear, blockedAt: { not: null } }, select: { id: true } });
    return twin ? pm.id : null;
  },

  /** Records a refused charge on a blocked card (`dispute.charge_refused`): by its Fortis vault, or its row. */
  async refusedBlocked(where: string, card: { accountVaultId?: string; paymentMethodId?: string }): Promise<void> {
    await logChargeRefused({ where, ...card });
  },

  /** Hold funds on a saved card (capture or void it within ~7 days). */
  async authHold(opts: { accountVaultId: string; amount: number; description: string }): Promise<{ data: ProcessorTxn }> {
    const reference = newReference();
    if (await payments.vaultBlocked(opts.accountVaultId)) {
      await payments.refusedBlocked("payments.auth_hold", { accountVaultId: opts.accountVaultId });
      throw new PaymentError(BLOCKED_CARD_MESSAGE, 409, "rejected", undefined, reference);
    }
    let t: FortisTransaction;
    try {
      t = await fortis.authOnlyByToken({
        transaction_amount: Math.round(opts.amount),
        token_id: opts.accountVaultId,
        description: clip(opts.description, 64),
        transaction_api_id: apiId(reference),
      });
    } catch (e) {
      throw fromFortis(e, reference);
    }
    const txn = settle(t, opts.amount, reference);
    return { data: { ...txn, status: "authorized" } };
  },

  /** Settle a hold, for its full amount or less. Never on a card the bank has a dispute on. */
  async capture(transactionId: string, amountCents?: number): Promise<{ data: ProcessorTxn }> {
    const blockedCard = await payments.transactionCardBlocked(transactionId);
    if (blockedCard) {
      await payments.refusedBlocked("payments.capture", { paymentMethodId: blockedCard });
      throw new PaymentError(BLOCKED_CARD_MESSAGE, 409, "rejected");
    }
    let t: FortisTransaction;
    try {
      const amount = amountCents ?? (await fortis.getTransaction(transactionId)).auth_amount ?? 0;
      t = await fortis.authComplete(transactionId, Math.round(amount));
    } catch (e) {
      throw fromFortis(e);
    }
    if (!CAPTURED.has(t.reason_code_id ?? -1)) {
      if ((t.status_code ?? t.status_id) === 301) throw new PaymentError(declineMessage(t), 402, "declined");
      throw new PaymentError(`Capture result unclear (code ${t.reason_code_id}). ${UNCONFIRMED_MESSAGE}`, 502, "unknown");
    }
    return { data: asTxn(t, amountCents ?? 0, "paid") };
  },

  /** Release a hold, or cancel an unsettled charge. */
  async void(transactionId: string): Promise<void> {
    let t: FortisTransaction;
    try {
      t = await fortis.void(transactionId);
    } catch (e) {
      throw fromFortis(e);
    }
    const ok = VOIDED.has(t.reason_code_id ?? -1) || (t.status_code ?? t.status_id) === STATUS_VOIDED;
    if (!ok) throw new PaymentError(`Void failed: ${t.verbiage ?? t.reason_code_id}`, 400, "rejected");
  },

  /**
   * Refund part or all of a charge. A charge that hasn't settled yet can't be
   * refunded at Fortis; for the full amount it's voided instead.
   */
  async refund(
    transactionId: string,
    amountCents: number,
    opts: { fullRemaining?: boolean } = {},
  ): Promise<{ data: { id: string; refundedAmount: number; voided: boolean } }> {
    let t: FortisTransaction;
    try {
      t = await fortis.refund(transactionId, Math.round(amountCents));
    } catch (e) {
      if (opts.fullRemaining && e instanceof FortisError && e.status >= 400 && e.status < 500) {
        try {
          await payments.void(transactionId);
          return { data: { id: transactionId, refundedAmount: Math.round(amountCents), voided: true } };
        } catch {
          // fall through to the refund's own error
        }
      }
      throw fromFortis(e);
    }
    // A refund comes back as its own transaction: status 111, reason 1000.
    if ((t.status_code ?? t.status_id) !== 111 && t.reason_code_id !== APPROVED) {
      throw new PaymentError(`Refund not confirmed (code ${t.reason_code_id ?? "?"}): check it in Fortis.`, 502, "unknown");
    }
    return { data: { id: String(t.id ?? transactionId), refundedAmount: Math.round(amountCents), voided: false } };
  },

  /**
   * Look up a charge whose answer never came back (by the reference it was
   * sent with). Approved → the transaction; declined / not found → null; a
   * partial approval or an unreadable result → "unknown" (a person decides).
   */
  async findCharge(reference: string): Promise<ProcessorTxn | null> {
    let t: FortisTransaction | null;
    try {
      t = await fortis.findByApiId(apiId(reference));
    } catch (e) {
      throw fromFortis(e);
    }
    if (!t) return null;
    const v = verdict(t);
    if (v === "declined") return null;
    if (v !== "approved") throw new PaymentError(`Found charge ${t.id} but its result is unclear (code ${t.reason_code_id}).`, 502, "unknown", String(t.id), reference);
    return asTxn(t, 0, (t.status_code ?? t.status_id) === 102 ? "pending" : "paid");
  },

  /** Delete a saved card at Fortis so it can't be charged again. */
  async deleteCard(accountVaultId: string): Promise<void> {
    try {
      await fortis.deleteToken(accountVaultId);
    } catch (e) {
      throw fromFortis(e);
    }
  },
};
