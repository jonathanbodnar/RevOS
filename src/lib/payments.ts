/**
 * Money, in RevOS terms: save a card, charge it, hold / capture / void,
 * refund. Backed by Fortis (src/lib/fortis.ts) since Dec 2026, when Premier's
 * billing moved off LunarPay. Routes use this, never fortis.ts directly.
 *
 * Errors come back as PaymentError with a `kind`:
 *   declined  Fortis processed it and didn't approve, or refused this one
 *             request (a bad card, a field it won't take). Nothing charged.
 *   config    Fortis refused our credentials / setup. Nothing charged, and
 *             every other request will fail the same way.
 *   unknown   No answer (timeout, network, 5xx). The card may or may not have
 *             been charged: check Fortis before trying again.
 */
import { randomBytes } from "crypto";
import {
  APPROVED,
  CAPTURED,
  FORTIS_ID,
  fortis,
  fortisConfigured,
  FortisError,
  PARTIAL_APPROVAL,
  STATUS_VOIDED,
  VOIDED,
  type FortisToken,
  type FortisTransaction,
} from "@/lib/fortis";

export type PaymentErrorKind = "declined" | "config" | "unknown";

export class PaymentError extends Error {
  status: number;
  kind: PaymentErrorKind;
  /** Fortis's id for a declined transaction, when it made one. */
  transactionId?: string;
  constructor(message: string, status: number, kind: PaymentErrorKind, transactionId?: string) {
    super(message);
    this.status = status;
    this.kind = kind;
    this.transactionId = transactionId;
  }
}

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
function fromFortis(e: unknown): PaymentError {
  if (e instanceof PaymentError) return e;
  if (e instanceof FortisError) {
    if (e.status === 0 || e.status >= 500) return new PaymentError(e.message, e.status || 504, "unknown");
    if ([401, 403, 406].includes(e.status) || (e.status === 503 && /configured/i.test(e.message))) {
      return new PaymentError(`Payments aren't set up right (${e.message}).`, 503, "config");
    }
    return new PaymentError(e.message, e.status === 404 ? 404 : 402, "declined");
  }
  return new PaymentError(e instanceof Error ? e.message : "Payment failed.", 500, "unknown");
}

function declineMessage(t: FortisTransaction): string {
  const why = (t.verbiage ?? "").trim();
  return why ? `Declined: ${why}` : `Declined (code ${t.reason_code_id ?? "unknown"}).`;
}

function asTxn(t: FortisTransaction, fallbackAmount: number, status: ProcessorTxn["status"]): ProcessorTxn {
  // A partial approval only took auth_amount.
  const amount = t.reason_code_id === PARTIAL_APPROVAL ? t.auth_amount : t.transaction_amount ?? t.auth_amount;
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
      "This charge was made through LunarPay and has no Fortis transaction on record. Handle it in the Fortis portal.",
      409,
      "declined",
    );
  }
  return charge.fortisTransactionId;
}

const clip = (s: string | undefined, n: number) => (s ? s.slice(0, n) : undefined);

/** transaction_api_id (≤ 64): "rev-" + our reference, or a random one. */
function apiId(reference?: string): string {
  return `rev-${reference ?? randomBytes(12).toString("hex")}`.slice(0, 64);
}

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

  /** A saved card, read back from Fortis (it must exist in our location). */
  async vaultedCard(accountVaultId: string): Promise<VaultSummary> {
    if (!FORTIS_ID.test(accountVaultId)) {
      throw new PaymentError("The card wasn't saved. Please enter it again.", 400, "declined");
    }
    try {
      const v = toVault(await fortis.getToken(accountVaultId));
      if (!v.active) throw new PaymentError("That card is no longer active. Enter it again.", 400, "declined");
      return v;
    } catch (e) {
      const err = fromFortis(e);
      if (err.status === 404) throw new PaymentError("The card wasn't saved. Please enter it again.", 400, "declined");
      throw err;
    }
  },

  /** Every saved card in our location (for linking cards saved through LunarPay). */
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
   * If Fortis refuses the stored-credential flags themselves (412), it's sent
   * once more without them (what LunarPay did for years), so a location that
   * won't take the flags still gets paid.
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
  }): Promise<{ data: ProcessorTxn }> {
    const base = {
      transaction_amount: Math.round(opts.amount),
      token_id: opts.accountVaultId,
      description: clip(opts.description, 64),
      transaction_api_id: apiId(opts.reference),
    };
    let t: FortisTransaction;
    try {
      try {
        t = await fortis.saleByToken({ ...base, ...FLAGS[opts.kind] });
      } catch (e) {
        if (!(e instanceof FortisError) || e.status !== 412) throw e;
        console.warn(`[payments] Fortis refused the stored-credential flags (412: ${e.message}); resending without them`);
        t = await fortis.saleByToken(base);
      }
    } catch (e) {
      throw fromFortis(e);
    }
    if (t.reason_code_id !== APPROVED && t.reason_code_id !== PARTIAL_APPROVAL) {
      throw new PaymentError(declineMessage(t), 402, "declined", t.id ? String(t.id) : undefined);
    }
    const pending = (t.status_code ?? t.status_id) === 102;
    return { data: asTxn(t, opts.amount, pending ? "pending" : "paid") };
  },

  /** Hold funds on a saved card (capture or void it within ~7 days). */
  async authHold(opts: { accountVaultId: string; amount: number; description: string }): Promise<{ data: ProcessorTxn }> {
    let t: FortisTransaction;
    try {
      t = await fortis.authOnlyByToken({
        transaction_amount: Math.round(opts.amount),
        token_id: opts.accountVaultId,
        description: clip(opts.description, 64),
        transaction_api_id: apiId(),
      });
    } catch (e) {
      throw fromFortis(e);
    }
    if (t.reason_code_id !== APPROVED) {
      throw new PaymentError(declineMessage(t), 402, "declined", t.id ? String(t.id) : undefined);
    }
    return { data: asTxn(t, opts.amount, "authorized") };
  },

  /** Settle a hold, for its full amount or less. */
  async capture(transactionId: string, amountCents?: number): Promise<{ data: ProcessorTxn }> {
    let t: FortisTransaction;
    try {
      const amount = amountCents ?? (await fortis.getTransaction(transactionId)).auth_amount ?? 0;
      t = await fortis.authComplete(transactionId, Math.round(amount));
    } catch (e) {
      throw fromFortis(e);
    }
    if (!CAPTURED.has(t.reason_code_id ?? -1)) throw new PaymentError(declineMessage(t), 402, "declined");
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
    if (!ok) throw new PaymentError(`Void failed: ${t.verbiage ?? t.reason_code_id}`, 402, "declined");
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
    try {
      const t = await fortis.refund(transactionId, Math.round(amountCents));
      return { data: { id: String(t.id ?? transactionId), refundedAmount: Math.round(amountCents), voided: false } };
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
  },

  /**
   * Look up a charge whose answer never came back (by the reference it was
   * sent with). Approved → the transaction; declined / not found → null.
   */
  async findCharge(reference: string): Promise<ProcessorTxn | null> {
    let t: FortisTransaction | null;
    try {
      t = await fortis.findByApiId(apiId(reference));
    } catch (e) {
      throw fromFortis(e);
    }
    if (!t || (t.reason_code_id !== APPROVED && t.reason_code_id !== PARTIAL_APPROVAL)) return null;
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
