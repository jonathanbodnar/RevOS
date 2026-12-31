/**
 * The recurring-billing authorization: the box a patient ticks before RevOS
 * saves anything it will charge later (a subscription, a payment plan, a
 * payment scheduled for a later day). Banks ask for exactly this in a
 * "cancelled recurring payment" dispute, and RevOS had none of it before
 * Dec 2026 (JB, Dec 29 2026).
 *
 * The page shows the wording built here from the plan it is about to save;
 * the server rebuilds it from what it will really save and refuses the
 * checkout unless the page sent this version and the SHA-256 of the same
 * text. Each authorization is kept word for word (src/lib/recurring-auth-server.ts).
 *
 * Shared by the pay pages (browser) and their routes (server): nothing here
 * touches the database. Change the wording in `recurringAuthText` and give it
 * a new RECURRING_AUTH_VERSION; old records keep the text they showed.
 */
import { calcFee, FEE_LABEL } from "./fees";
import { BRAND, SUPPORT_EMAIL, SUPPORT_PHONE } from "./sms-program";
import {
  MASTER_SUBSCRIPTION_CENTS,
  MASTER_SUBSCRIPTION_DEFAULT_DAYS,
  MASTER_SUBSCRIPTION_FREQUENCY,
} from "./master-link";

export const RECURRING_AUTH_VERSION = "2026-12-31";

/** How the charges appear on the card statement: Premier's Fortis location name. */
export const STATEMENT_NAME = "Premier Wellness Partner";

/** One payment charged on a later day ("YYYY-MM-DD"), processing fee included. */
export type LaterPayment = { amountCents: number; date: string };
/** A subscription RevOS bills from `firstChargeOn` ("YYYY-MM-DD"; null when it has no date yet), fee included. */
export type LaterSubscription = { amountCents: number; frequency: string; firstChargeOn: string | null };
/** Everything a checkout (or a saved card) leaves RevOS to charge later. */
export type LaterCharges = { payments: LaterPayment[]; subscriptions: LaterSubscription[] };

export const NO_LATER_CHARGES: LaterCharges = { payments: [], subscriptions: [] };
export const hasLaterCharges = (t: LaterCharges) => t.payments.length > 0 || t.subscriptions.length > 0;

/** What the plan is, for telemetry and the record. */
export type RecurringPlanKind = "subscription" | "installments" | "scheduled" | "mixed";
export function planKind(t: LaterCharges): RecurringPlanKind {
  if (t.subscriptions.length && t.payments.length) return "mixed";
  if (t.subscriptions.length) return "subscription";
  return t.payments.length > 1 ? "installments" : "scheduled";
}

/** Where the box is: a checkout, or a new card for the patient's current plan. */
export type RecurringAuthContext = "checkout" | "card_update";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** "2027-01-30" → "January 30, 2027" (the same in every browser and on the server). */
export function longDay(day: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return day;
  return `${MONTHS[Number(m[2]) - 1] ?? m[2]} ${Number(m[3])}, ${m[1]}`;
}
/** 26014 → "$260.14", 155889 → "$1,558.89". */
export function money(cents: number): string {
  const [whole, part] = (Math.max(0, cents) / 100).toFixed(2).split(".");
  return `$${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${part}`;
}
const EVERY: Record<string, string> = { weekly: "every week", monthly: "every month", quarterly: "every 3 months", yearly: "every year" };
const every = (frequency: string) => EVERY[frequency] ?? `every ${frequency}`;

/** "a, b and c". */
function list(parts: string[]): string {
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/**
 * The wording the patient agrees to, from the plan (deterministic: the page
 * and the server must build the same string). It names who charges and how
 * the statement shows it, each amount with the fee, when, how long, and how
 * to cancel.
 */
export function recurringAuthText(
  terms: LaterCharges,
  opts: { clinicName?: string | null; context?: RecurringAuthContext } = {},
): string {
  const clinic = opts.clinicName?.trim();
  const who = clinic ? `${BRAND}, the billing partner for ${clinic},` : BRAND;
  const lead =
    opts.context === "card_update"
      ? `I authorize ${who} to charge this card for my current plan:`
      : `I authorize ${who} to charge this card later, as follows:`;

  const items: string[] = [];
  const payments = [...terms.payments].sort((a, b) => a.date.localeCompare(b.date));
  if (payments.length === 1) {
    items.push(`one payment of ${money(payments[0].amountCents)} on ${longDay(payments[0].date)}`);
  } else if (payments.length > 1) {
    const each = payments.map((p) => `${money(p.amountCents)} on ${longDay(p.date)}`);
    items.push(`${payments.length} scheduled payments, the last on ${longDay(payments[payments.length - 1].date)}: ${list(each)}`);
  }
  for (const s of terms.subscriptions) {
    const when = s.firstChargeOn
      ? opts.context === "card_update"
        ? `, next due ${longDay(s.firstChargeOn)},`
        : ` starting ${longDay(s.firstChargeOn)}`
      : "";
    items.push(`${money(s.amountCents)} ${every(s.frequency)}${when} until I cancel`);
  }

  const contact = [SUPPORT_PHONE, SUPPORT_EMAIL].filter(Boolean).join(" or ");
  const how = contact ? `contacting ${BRAND} at ${contact}, or through my clinic` : `contacting ${BRAND} or my clinic`;
  const cancel = terms.subscriptions.length
    ? `I can cancel the recurring payments at any time by ${how}; cancelling stops payments that haven't been charged yet.`
    : `To change or stop a scheduled payment, I'll reach ${BRAND} before its date by ${how}.`;

  return [
    `${lead} ${items.join("; and ")}.`,
    `Each amount includes the ${FEE_LABEL} processing fee.`,
    `Charges appear on my card statement as ${STATEMENT_NAME}.`,
    cancel,
  ].join(" ");
}

/** SHA-256 of the text, hex: what the page sends to say which wording it showed. */
export async function recurringAuthDigest(text: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("This browser can't confirm the payment terms. Please use an up-to-date browser.");
  const buf = await subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** What the pay page sends with a checkout that charges later. */
export type RecurringAuthClaim = { version: string; digest: string };

// ── The master link ─────────────────────────────────────────────────────────

/** The master link's choices, as the page sends them (api/public/payment-link). */
export type MasterChoice = {
  downPaymentCents: number;
  split: boolean;
  firstPaymentCents?: number;
  firstPaymentDate?: string;
  secondPaymentDate?: string;
  firstIsCareCredit?: boolean;
  secondIsCareCredit?: boolean;
  subscription: boolean;
  subscriptionDate?: string;
  subscriptionCents?: number;
};

const addDaysDay = (day: string, days: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

/**
 * What a master-link checkout leaves to charge later: a down payment
 * scheduled for a later day, the split's second payment, and the monthly
 * subscription. `today` is the UTC day ("YYYY-MM-DD"). The route saves
 * exactly these (src/app/api/public/payment-link/[token]/route.ts).
 */
export function masterLaterCharges(m: MasterChoice, today: string): LaterCharges {
  const downCents = m.downPaymentCents;
  const isSplit = m.split && downCents > 0;
  const firstBase = isSplit ? m.firstPaymentCents ?? Math.floor(downCents / 2) : downCents;
  const secondBase = isSplit ? downCents - firstBase : 0;
  const deferFirst = !!m.firstPaymentDate && m.firstPaymentDate >= today;
  const firstIsCareCredit = !!m.firstIsCareCredit && firstBase >= 1;
  const secondIsCareCredit = isSplit && !!m.secondIsCareCredit && secondBase >= 1;

  const payments: LaterPayment[] = [];
  if (!firstIsCareCredit && firstBase >= 50 && deferFirst && m.firstPaymentDate) {
    payments.push({ amountCents: calcFee(firstBase).totalCents, date: m.firstPaymentDate });
  }
  if (!secondIsCareCredit && isSplit && secondBase >= 50 && m.secondPaymentDate) {
    payments.push({ amountCents: calcFee(secondBase).totalCents, date: m.secondPaymentDate });
  }
  const subscriptions: LaterSubscription[] = [];
  if (m.subscription) {
    const firstChargeOn =
      m.subscriptionDate && m.subscriptionDate >= today ? m.subscriptionDate : addDaysDay(today, MASTER_SUBSCRIPTION_DEFAULT_DAYS);
    subscriptions.push({
      amountCents: calcFee(m.subscriptionCents ?? MASTER_SUBSCRIPTION_CENTS).totalCents,
      frequency: MASTER_SUBSCRIPTION_FREQUENCY,
      firstChargeOn,
    });
  }
  return { payments, subscriptions };
}
