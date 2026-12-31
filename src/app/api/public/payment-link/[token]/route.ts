import { NextResponse } from "next/server";
import { BLOCKED_CARD_MESSAGE } from "@/lib/disputes/blocked";
import { logChargeRefused } from "@/lib/disputes/refused";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { upsertVaultedCard } from "@/lib/payment-method-dedupe";
import { payments, PaymentError, UNCONFIRMED_MESSAGE, type ChargeKind } from "@/lib/payments";
import { isUniqueViolation } from "@/lib/charge-record";
import { logAudit } from "@/lib/audit";
import { assignDefaultProvider } from "@/lib/default-provider";
import { requireStringParams } from "@/lib/route-params";
import { calcFee } from "@/lib/fees";
import { resolveOrCreateImplementorByName } from "@/lib/implementor";
import { recordFailedCharge } from "@/lib/failed-charge";
import { recordProcessorCharge } from "@/lib/charge-record";
import { formatMoneyCents } from "@/lib/format";
import { addFrequency, createScheduleRecord, createSubscriptionRecord, parseDay } from "@/lib/billing";
import {
  MASTER_SUBSCRIPTION_CENTS,
  MASTER_SUBSCRIPTION_OPTIONS_CENTS,
  MASTER_SUBSCRIPTION_FREQUENCY,
  MASTER_SUBSCRIPTION_DEFAULT_DAYS,
} from "@/lib/master-link";
import { usMobile } from "@/lib/phone";
import { clientIp } from "@/lib/rate-limit";
import { ACCOUNT_DISCLOSURE, ACCOUNT_DISCLOSURE_VERSION } from "@/lib/sms-program";
import { accountOptInText, recordAccountConsent } from "@/lib/texting/consent";
import { paymentTexts } from "@/lib/flows/billing-texts";
import { afterResponse, safely } from "@/lib/flows/send";

/**
 * Public submit endpoint for a hosted payment link (reusable links, the Master
 * Link, invoices and one-time subscription links).
 *
 * The page tokenizes the card with Fortis Elements (no charge) and sends us
 * the account vault id. We:
 *   1) find or create the patient (by email; a link made for one patient is
 *      always that patient),
 *   2) read the vault back from Fortis and save the card,
 *   3) charge what's due today through Fortis (setup fee, first payment, down
 *      payment, or the whole one-time amount),
 *   4) save any subscription / installment plan, which RevOS's billing cron
 *      charges from then on.
 *
 * The amount always comes from the link, never the browser. A reusable link
 * stays open; a one-time link (invoice, single-patient subscription) closes
 * once it's paid.
 *
 * Never twice: before anything is charged, the submission takes a lock: a
 * one-time link goes open → processing (a second tab or a retried request
 * gets "already being paid"); a reusable link records one lock per saved card
 * (the vault Fortis made for this card entry), so the same submission can't
 * charge twice. A charge Fortis didn't answer is never reported as a decline
 * and keeps the lock: the payer is told not to pay again.
 */

/** The payer's own input was wrong: nothing was charged; the lock is released. */
class BadInput extends Error {}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** A real "YYYY-MM-DD", no earlier than today and no more than a year out. */
function validDay(day: string | undefined): boolean {
  if (day === undefined) return true;
  if (!DAY_RE.test(day)) return false;
  const d = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== day) return false;
  const today = new Date().toISOString().slice(0, 10);
  const limit = new Date(Date.now() + 366 * 86_400_000).toISOString().slice(0, 10);
  return day >= today && day <= limit;
}
const Body = z.object({
  // The Fortis account vault id from the tokenization intention.
  tokenizeId: z.string().min(1).max(64),
  paymentMethod: z.enum(["cc", "ach"]).optional(),
  // Card metadata Fortis returns alongside tokenize_success (Fortis's own
  // record wins; these are only a fallback for the name).
  lastFour: z.string().optional(),
  expMonth: z.string().optional(),
  expYear: z.string().optional(),
  email: z.string().email(),
  firstName: z.string().min(1),
  lastName: z.string().min(1),
  phone: z.string().optional(),
  // For global links (clinicId = null on the session), the pay page passes the
  // clinic that shared the link so transactions are attributed correctly.
  clinicId: z.string().optional(),
  // Sales attribution from the ?implementor=<name> tag on the link URL.
  implementor: z.string().optional(),
  // The optional "text me about my plan" box (ACCOUNT_DISCLOSURE) and the
  // version of its wording the page showed.
  accountTexts: z.boolean().optional(),
  accountDisclosureVersion: z.string().max(20).optional(),
  // Master (configurable) link: amounts/schedule chosen by the payer at
  // checkout. Only used when sess.mode === "master".
  master: z
    .object({
      downPaymentCents: z.number().int().min(0), // 0 allowed (subscription-only)
      split: z.boolean(),
      firstPaymentCents: z.number().int().min(50).optional(), // amount due today when split
      // Optional "YYYY-MM-DD": when set, the (first) down payment is scheduled
      // for that date instead of charged immediately at checkout.
      firstPaymentDate: z.string().optional(),
      secondPaymentDate: z.string().optional(), // "YYYY-MM-DD", required if split
      // Care credit = financed by the clinic externally: logged, NOT charged.
      firstIsCareCredit: z.boolean().optional(),
      secondIsCareCredit: z.boolean().optional(),
      subscription: z.boolean(),
      subscriptionDate: z.string().optional(), // "YYYY-MM-DD"; defaults to +30 days
      // Which monthly amount (pre-fee): only the master link's options.
      // Missing = $250, for pages loaded before the $350 option.
      subscriptionCents: z
        .union([z.literal(MASTER_SUBSCRIPTION_OPTIONS_CENTS[0]), z.literal(MASTER_SUBSCRIPTION_OPTIONS_CENTS[1])])
        .optional(),
    })
    .optional(),
});

type Frequency = "weekly" | "monthly" | "quarterly" | "yearly";

type LinkMeta = {
  frequency?: Frequency;
  setupFeeCents?: number;
  subscriptionAmountCents?: number;
  startAfterDays?: number;
  startsToday?: boolean;
  trial?: boolean;
  startOn?: string;
  // installments (all modes)
  installments?: boolean;
  scheduleType?: "frequency" | "dates";
  totalCents?: number;
  count?: number;
  perPaymentCents?: number[]; // array — one amount per payment
  remainingCount?: number;
  installFirstToday?: boolean;
  // custom-dates installments
  scheduledDates?: string[];
  daysDelays?: number[];
  firstIsToday?: boolean;
  // optional concurrent subscription
  subAmountCents?: number;
  subFrequency?: Frequency;
  subFirstChargeDate?: string | null; // "YYYY-MM-DD"; null = start immediately
  subStartAfterDays?: number;
  // one-time links
  invoice?: boolean; // the exact amount, no processing fee
  singleUse?: boolean;
  expiresAt?: string;
  firstChargeOn?: string; // subscription link with a later first charge
};

export async function POST(
  req: Request,
  ctx: { params: Promise<{ token: string }> },
) {
  const params = await requireStringParams(ctx.params, ["token"] as const);
  if (!params.ok) return params.response;
  const { token } = params.value;

  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  }

  const sess = await prisma.checkoutSession.findUnique({
    where: { token },
    include: { clinic: true },
  });
  const meta = (sess?.metadataJson ? safeJson(sess.metadataJson) : {}) as LinkMeta;
  if (
    !sess ||
    !["payment", "subscription", "combined", "installments", "master"].includes(sess.mode) ||
    sess.status !== "open" ||
    (meta.expiresAt && new Date(meta.expiresAt).getTime() < Date.now())
  ) {
    return NextResponse.json(
      { error: "Link expired or invalid" },
      { status: 404 },
    );
  }

  const {
    tokenizeId,
    email,
    firstName,
    lastName,
    phone,
    clinicId: bodyClinicId,
    implementor: implementorName,
    master: masterCfg,
  } = parsed.data;
  // For global links (sess.clinicId = null) use the clinic passed by the pay
  // page so transactions are attributed to the clinic that shared the link.
  const resolvedClinicId = sess.clinicId ?? bodyClinicId ?? null;
  // A one-time link closes once it's paid.
  const singleUse = !!meta.singleUse || !!meta.invoice || !!sess.customerId;

  if (masterCfg && ![masterCfg.firstPaymentDate, masterCfg.secondPaymentDate, masterCfg.subscriptionDate].every(validDay)) {
    return NextResponse.json(
      { error: "Pick dates from today up to a year out." },
      { status: 400 },
    );
  }

  // ── The lock (see the header) ─────────────────────────────────────────────
  let lockId: string | null = null;
  if (singleUse) {
    const took = await prisma.checkoutSession.updateMany({
      where: { id: sess.id, status: "open" },
      data: { status: "processing" },
    });
    if (took.count !== 1) {
      return NextResponse.json(
        { error: "This payment is already being processed. Don't pay again: refresh in a minute to see if it went through." },
        { status: 409 },
      );
    }
  } else {
    try {
      const lock = await prisma.billingAttempt.create({
        data: { kind: "checkout", targetId: sess.id, periodKey: tokenizeId, attempt: 1, amountCents: 0, status: "locked" },
      });
      lockId = lock.id;
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      return NextResponse.json(
        { error: "This card was already submitted. Don't pay again: check with the clinic that it went through." },
        { status: 409 },
      );
    }
  }
  /** Finish the lock: "charged" keeps it (and closes a one-time link), "released" frees it, "unconfirmed" keeps it for a person. */
  const finishLock = async (how: "charged" | "released" | "unconfirmed", customerId?: string) => {
    if (singleUse) {
      if (how === "unconfirmed") return; // stays "processing" until someone checks
      await prisma.checkoutSession.update({
        where: { id: sess.id },
        data:
          how === "charged"
            ? { status: "completed", completedAt: new Date(), ...(customerId ? { customerId } : {}) }
            : { status: "open" },
      });
    } else if (lockId) {
      if (how === "released") await prisma.billingAttempt.delete({ where: { id: lockId } }).catch(() => {});
      else await prisma.billingAttempt.update({ where: { id: lockId }, data: { status: how } }).catch(() => {});
    }
  };

  // Track which stage we're in so the error log tells us exactly where the
  // failure happened.
  let stage = "start";
  // Set as soon as the card has been charged. A failure in any later step
  // must not reach the payer as a plain "try again" — every retry charges the
  // card again.
  let charged: { amountCents: number; customerId: string; fortisTransactionId: string } | null = null;
  try {
    stage = "customer";
    // Resolve the ?implementor= tag to an implementor id (creating it if new).
    const implementorId = await resolveOrCreateImplementorByName(implementorName);

    // A link made for one patient is that patient. Otherwise the same email is
    // the same person: this clinic's record first, then any (so a returning
    // patient who once paid elsewhere keeps one record, like before).
    const existingCustomer = sess.customerId
      ? await prisma.customer.findUnique({ where: { id: sess.customerId } })
      : (resolvedClinicId
          ? await prisma.customer.findFirst({
              where: { clinicId: resolvedClinicId, email: { equals: email, mode: "insensitive" } },
              orderBy: { createdAt: "asc" },
            })
          : null) ??
        (await prisma.customer.findFirst({
          where: { email: { equals: email, mode: "insensitive" } },
          orderBy: { createdAt: "asc" },
        }));

    const customer = existingCustomer
      ? await prisma.customer.update({
          where: { id: existingCustomer.id },
          data: sess.customerId
            ? {
                // A patient's own link: fill blanks only.
                email: existingCustomer.email ?? email,
                firstName: existingCustomer.firstName ?? firstName,
                lastName: existingCustomer.lastName ?? lastName,
                phone: existingCustomer.phone ?? phone ?? null,
              }
            : {
                // Fill blanks only: a payer typing a name never rewrites an
                // existing patient's details.
                firstName: existingCustomer.firstName || firstName,
                lastName: existingCustomer.lastName || lastName,
                phone: existingCustomer.phone || phone || null,
                // Attribute to this clinic only if not already attributed, so a
                // returning customer is never silently moved between clinics.
                ...(existingCustomer.clinicId ? {} : { clinicId: resolvedClinicId }),
                // Set the implementor only if the tag is present and the customer
                // isn't already attributed to one.
                ...(implementorId && !existingCustomer.implementorId
                  ? { implementorId }
                  : {}),
              },
        })
      : await prisma.customer.create({
          data: {
            clinicId: resolvedClinicId,
            email,
            firstName,
            lastName,
            phone: phone ?? null,
            ...(implementorId ? { implementorId } : {}),
          },
        });

    // A new patient, or a returning one who had no clinic until now.
    if (!existingCustomer?.clinicId) {
      await assignDefaultProvider(customer.id, customer.clinicId);
    }

    await logAudit({
      actorId: null,
      actorRole: "CUSTOMER",
      clinicId: resolvedClinicId,
      action: existingCustomer
        ? "customer.reuse.payment_link"
        : "customer.create.payment_link",
      targetType: "Customer",
      targetId: customer.id,
      metadata: { email, paymentLinkId: sess.id, returning: !!existingCustomer },
    });

    // ─── SAVE THE CARD ──────────────────────────────────────────────────────
    // Read the vault back from Fortis: it must exist in our location, and its
    // last four / expiry come from Fortis, not the browser.
    stage = "saveCard";
    const vault = await payments.vaultedCard(tokenizeId, { fresh: true });
    const existingCount = await prisma.paymentMethod.count({
      where: { customerId: customer.id, isActive: true },
    });
    const setDefault = existingCount === 0;
    // A patient who already saved this card (e.g. via the update-card link)
    // and then types it again here should update that row, not gain a second
    // one — Fortis makes a new vault each time, so nothing else catches it.
    const upserted = await upsertVaultedCard({
      customerId: customer.id,
      setDefault,
      card: {
        fortisAccountVaultId: vault.accountVaultId,
        sourceType: vault.sourceType,
        lastDigits: vault.lastDigits,
        nameHolder: vault.nameHolder ?? `${firstName} ${lastName}`.trim(),
        expMonth: vault.expMonth,
        expYear: vault.expYear,
      },
    });
    const pm = await prisma.paymentMethod.findUniqueOrThrow({
      where: { id: upserted.id },
    });
    // The same card as one the bank has a dispute on: never charged or put on a plan (docs/disputes.md).
    if (pm.blockedAt) {
      await logChargeRefused({ where: "pay_link", paymentMethodId: pm.id });
      throw new BadInput(BLOCKED_CARD_MESSAGE);
    }
    const accountVaultId = vault.accountVaultId;

    const clinicLabel = sess.clinic?.name ?? "RevOS";
    const description = sess.description
      ? `[${clinicLabel}] ${sess.description}`
      : `[${clinicLabel}]`;

    /** Charge today through Fortis and record it (or the decline). */
    const chargeNow = async (
      amountCents: number,
      kind: ChargeKind,
      failDescription: string | null,
    ) => {
      let res: Awaited<ReturnType<typeof payments.charge>>;
      try {
        res = await payments.charge({ accountVaultId, amount: amountCents, description, kind });
      } catch (e) {
        // Only a real decline is a failed payment (and alert). Unconfirmed or
        // refused charges aren't the patient's decline.
        if (e instanceof PaymentError && e.kind === "declined") {
          await recordFailedCharge({
            clinicId: resolvedClinicId,
            customerId: customer.id,
            paymentMethodId: pm.id,
            amountCents,
            reason: e.message,
            paymentLinkId: sess.id,
            paymentMethodType: pm.sourceType,
            description: failDescription,
          });
        }
        throw e;
      }
      charged = {
        amountCents: (charged?.amountCents ?? 0) + res.data.amount,
        customerId: customer.id,
        fortisTransactionId: res.data.id,
      };
      await recordProcessorCharge({
        clinicId: resolvedClinicId,
        customerId: customer.id,
        paymentMethodId: pm.id,
        paymentLinkId: sess.id,
        fortisTransactionId: res.data.id,
        amountCents: res.data.amount,
        status: res.data.status,
        paymentMethodType: res.data.paymentMethod,
        description: sess.description ?? null,
      });
      return res;
    };

    const closeIfSingleUse = () => finishLock("charged", customer.id);

    // Account texts, once everything is saved: the page's box is recorded now
    // (database only), and the opt-in confirmation and the welcome or receipt
    // go after the response, so the payer never waits on texting. Never throws.
    const flowTexts = async () => {
      const textPhone = phone ? usMobile(phone) : null;
      const consent =
        parsed.data.accountTexts === true && textPhone && parsed.data.accountDisclosureVersion === ACCOUNT_DISCLOSURE_VERSION
          ? await safely("pay page text consent", () =>
              recordAccountConsent({
                phone: textPhone,
                source: "web:/pay",
                clinicId: resolvedClinicId,
                customerId: customer.id,
                disclosure: ACCOUNT_DISCLOSURE,
                disclosureVersion: ACCOUNT_DISCLOSURE_VERSION,
                ip: clientIp(req),
                userAgent: req.headers.get("user-agent"),
              }),
            )
          : null;
      const paid = { fortisTransactionId: charged?.fortisTransactionId ?? null, amountCents: charged?.amountCents ?? 0 };
      await afterResponse("pay page texts", async () => {
        if (consent?.changed && textPhone) await accountOptInText({ phone: textPhone, clinicId: resolvedClinicId, customerId: customer.id });
        await paymentTexts({ customerId: customer.id, clinicId: resolvedClinicId, source: "pay_link", ...paid });
      });
    };

    // ─── MASTER (configurable) FLOW ───────────────────────────────────────
    // The payer chose the amounts at checkout. Charge the down payment now
    // (full, or first half when split), schedule the second half if split,
    // and start the $250 or $350/mo subscription if enabled. Processing fee is
    // applied to every payment.
    if (sess.mode === "master") {
      if (!masterCfg) {
        throw new BadInput("Missing payment configuration. Please try again.");
      }
      const subscriptionBaseCents = masterCfg.subscriptionCents ?? MASTER_SUBSCRIPTION_CENTS;

      const downCents = masterCfg.downPaymentCents;
      // Down payment of $0 is allowed only when a subscription is enabled
      // (start a subscription with no money down). Split is meaningless at $0.
      const isSplit = masterCfg.split && downCents > 0;

      if (downCents === 0 && !masterCfg.subscription) {
        throw new BadInput("Enter a down payment or enable the subscription.");
      }

      // Amount due today: payer-specified when split (defaults to half), else
      // the full down payment.
      const firstBase = isSplit
        ? masterCfg.firstPaymentCents ?? Math.floor(downCents / 2)
        : downCents;
      const secondBase = isSplit ? downCents - firstBase : 0;

      if (isSplit && (firstBase < 50 || secondBase < 50 || firstBase > downCents)) {
        throw new BadInput("Each split payment must be at least $0.50 and the first payment can't exceed the total.");
      }
      if (isSplit && !masterCfg.secondPaymentDate) {
        throw new BadInput("A date for the second payment is required.");
      }

      // When the payer chose to schedule the first/down payment for later, we
      // defer it instead of charging at checkout.
      const todayStr = todayDay();
      const deferFirst =
        !!masterCfg.firstPaymentDate && masterCfg.firstPaymentDate >= todayStr;
      if (masterCfg.firstPaymentDate && masterCfg.firstPaymentDate < todayStr) {
        throw new BadInput("The first payment date can't be in the past.");
      }

      // Care-credit flags: such payments are financed by the clinic externally
      // and are LOGGED, never charged through Fortis.
      const firstIsCareCredit = !!masterCfg.firstIsCareCredit && firstBase >= 1;
      const secondIsCareCredit =
        isSplit && !!masterCfg.secondIsCareCredit && secondBase >= 1;

      // Collect every payment that should be scheduled (vs charged today) so we
      // can save them as one payment plan.
      const scheduledPayments: { amount: number; date: string }[] = [];
      const careCreditLogs: { amountCents: number }[] = [];
      const recurringFollows = masterCfg.subscription || isSplit || deferFirst;

      // 1) First/down payment: care credit (log only), charge today, or schedule.
      if (firstIsCareCredit) {
        careCreditLogs.push({ amountCents: firstBase });
      } else if (firstBase >= 50) {
        if (deferFirst && masterCfg.firstPaymentDate) {
          scheduledPayments.push({
            amount: calcFee(firstBase).totalCents,
            date: masterCfg.firstPaymentDate,
          });
        } else {
          stage = "charge.master.downPayment";
          await chargeNow(
            calcFee(firstBase).totalCents,
            recurringFollows ? "first" : "customer_once",
            sess.description ?? "Down payment",
          );
        }
      }

      // 2) Second half: care credit (log only) or scheduled on the chosen date.
      if (secondIsCareCredit) {
        careCreditLogs.push({ amountCents: secondBase });
      } else if (isSplit && secondBase >= 50 && masterCfg.secondPaymentDate) {
        scheduledPayments.push({
          amount: calcFee(secondBase).totalCents,
          date: masterCfg.secondPaymentDate,
        });
      }

      // Log any care-credit payments (no Fortis charge — clinic financed it).
      for (const log of careCreditLogs) {
        await prisma.careCredit.create({
          data: {
            clinicId: resolvedClinicId,
            customerId: customer.id,
            amountCents: log.amountCents,
            collectedOn: new Date(),
            source: "master_link",
            note: "Care credit (master link)",
          },
        });
      }

      // Save any deferred payments as one plan (the billing cron charges them).
      if (scheduledPayments.length > 0) {
        stage = "schedule.master";
        await createScheduleRecord({
          clinicId: resolvedClinicId,
          customerId: customer.id,
          paymentMethodId: pm.id,
          description: sess.description ?? null,
          payments: scheduledPayments,
        });
      }

      // 3) $250 or $350/mo subscription, first charged on the chosen date (default +30d).
      if (masterCfg.subscription) {
        const subDay =
          masterCfg.subscriptionDate && masterCfg.subscriptionDate >= todayStr
            ? masterCfg.subscriptionDate
            : addDaysDay(todayStr, MASTER_SUBSCRIPTION_DEFAULT_DAYS);
        stage = "subscription.master";
        await createSubscriptionRecord({
          clinicId: resolvedClinicId,
          customerId: customer.id,
          paymentMethodId: pm.id,
          paymentLinkId: sess.id,
          amountCents: calcFee(subscriptionBaseCents).totalCents,
          frequency: MASTER_SUBSCRIPTION_FREQUENCY,
          firstChargeOn: parseDay(subDay),
          description: sess.description ?? null,
        });
      }

      await logAudit({
        actorId: null,
        actorRole: "CUSTOMER",
        clinicId: resolvedClinicId,
        action: "master.complete.payment_link",
        targetType: "CheckoutSession",
        targetId: sess.id,
        metadata: {
          downPaymentCents: downCents,
          split: masterCfg.split,
          subscription: masterCfg.subscription,
          subscriptionCents: masterCfg.subscription ? subscriptionBaseCents : null,
          careCreditCents: careCreditLogs.reduce((s, l) => s + l.amountCents, 0),
          customerId: customer.id,
        },
      });

      await closeIfSingleUse();
      await flowTexts();
      return NextResponse.json({ ok: true });
    }

    // ─── DAY-OF CHARGE (one-time amount, setup fee, or first payment) ───────
    const laterFirstCharge =
      sess.mode === "subscription" && meta.firstChargeOn && meta.firstChargeOn > todayDay()
        ? meta.firstChargeOn
        : null;
    if (!meta.trial && !laterFirstCharge && sess.amountCents > 0) {
      // An invoice is the exact amount; everything else adds the processing fee.
      const chargeTotal = meta.invoice ? sess.amountCents : calcFee(sess.amountCents).totalCents;
      stage = "charge.dayOf";
      await chargeNow(chargeTotal, sess.mode === "payment" ? "customer_once" : "first", sess.description ?? null);
    }

    if (sess.mode === "installments" && meta.installments) {
      const perPaymentCentsArr = Array.isArray(meta.perPaymentCents)
        ? meta.perPaymentCents
        : Array(meta.count ?? 1).fill(meta.perPaymentCents ?? 0);

      const scheduleType = meta.scheduleType ?? "frequency";

      let planPayments: { amount: number; date: string }[] = [];

      if (scheduleType === "dates") {
        if (meta.daysDelays) {
          const delays = meta.daysDelays;
          const today = new Date();
          const dates: string[] = [today.toISOString().slice(0, 10)];

          let currentDate = today;
          for (const delay of delays) {
            const nextDate = new Date(currentDate);
            nextDate.setDate(nextDate.getDate() + delay);
            dates.push(nextDate.toISOString().slice(0, 10));
            currentDate = nextDate;
          }

          planPayments = dates.slice(1).map((date, i) => {
            const base = perPaymentCentsArr[1 + i] ?? perPaymentCentsArr[0];
            return { amount: calcFee(base).totalCents, date };
          });
        } else {
          const dates = meta.scheduledDates ?? [];
          const firstIsToday = meta.firstIsToday ?? false;
          const startIdx = firstIsToday ? 1 : 0;
          planPayments = dates.slice(startIdx).map((date, i) => {
            const base = perPaymentCentsArr[startIdx + i] ?? perPaymentCentsArr[0];
            return { amount: calcFee(base).totalCents, date };
          });
        }
      } else {
        const frequency: Frequency = (meta.frequency as Frequency) || "monthly";
        const remainingCount = meta.remainingCount ?? 0;
        let nextDate = addFrequency(parseDay(todayDay()), frequency);
        for (let i = 0; i < remainingCount; i++) {
          const base = perPaymentCentsArr[i + 1] ?? perPaymentCentsArr[0];
          planPayments.push({
            amount: calcFee(base).totalCents,
            date: nextDate.toISOString().slice(0, 10),
          });
          nextDate = addFrequency(nextDate, frequency);
        }
      }

      if (planPayments.length > 0) {
        stage = "schedule.installments";
        await createScheduleRecord({
          clinicId: resolvedClinicId,
          customerId: customer.id,
          paymentMethodId: pm.id,
          description: sess.description ?? null,
          payments: planPayments,
        });
      }

      if (meta.subAmountCents && meta.subFrequency && meta.subAmountCents >= 50) {
        // First charge: N days out, or the chosen date, or (no date) one
        // cycle from today.
        let firstChargeOn: Date;
        if (meta.subStartAfterDays !== undefined && Number(meta.subStartAfterDays) > 0) {
          firstChargeOn = parseDay(addDaysDay(todayDay(), Number(meta.subStartAfterDays)));
        } else if (meta.subStartAfterDays === undefined && meta.subFirstChargeDate) {
          firstChargeOn = parseDay(meta.subFirstChargeDate);
        } else {
          firstChargeOn = addFrequency(parseDay(todayDay()), meta.subFrequency);
        }

        stage = "subscription.concurrent";
        await createSubscriptionRecord({
          clinicId: resolvedClinicId,
          customerId: customer.id,
          paymentMethodId: pm.id,
          paymentLinkId: sess.id,
          amountCents: calcFee(meta.subAmountCents).totalCents,
          frequency: meta.subFrequency,
          firstChargeOn,
          description: sess.description ?? null,
        });
      }

      await logAudit({
        actorId: null,
        actorRole: "CUSTOMER",
        clinicId: resolvedClinicId,
        action: "installments.complete.payment_link",
        targetType: "CheckoutSession",
        targetId: sess.id,
        metadata: { totalCents: meta.totalCents, count: meta.count, customerId: customer.id },
      });

      await closeIfSingleUse();
      await flowTexts();
      return NextResponse.json({ ok: true });
    }

    if (sess.mode === "subscription" || sess.mode === "combined") {
      const frequency: Frequency = (meta.frequency as Frequency) || "monthly";

      const subAmountCents =
        sess.mode === "combined"
          ? meta.subscriptionAmountCents ?? 0
          : meta.trial
          ? meta.subscriptionAmountCents ?? sess.amountCents
          : sess.amountCents;

      // First charge by the billing cron. The day-of charge (or the trial)
      // covers the first cycle, so it's one cycle from today unless the link
      // starts later.
      let firstChargeOn: Date;
      if (laterFirstCharge) {
        firstChargeOn = parseDay(laterFirstCharge);
      } else if (sess.mode === "combined" && resolveStartAfterDays(meta) > 0) {
        firstChargeOn = parseDay(addDaysDay(todayDay(), resolveStartAfterDays(meta)));
      } else {
        firstChargeOn = addFrequency(parseDay(todayDay()), frequency);
      }

      if (subAmountCents >= 50) {
        stage = "subscription";
        await createSubscriptionRecord({
          clinicId: resolvedClinicId,
          customerId: customer.id,
          paymentMethodId: pm.id,
          paymentLinkId: sess.id,
          amountCents: calcFee(subAmountCents).totalCents,
          frequency,
          firstChargeOn,
          description: sess.description ?? null,
        });
      }
    }

    await logAudit({
      actorId: null,
      actorRole: "CUSTOMER",
      clinicId: resolvedClinicId,
      action:
        meta.trial
          ? "trial_subscription.complete.payment_link"
          : sess.mode === "payment"
          ? "charge.complete.payment_link"
          : sess.mode === "subscription"
          ? "subscription.complete.payment_link"
          : "combined.complete.payment_link",
      targetType: "CheckoutSession",
      targetId: sess.id,
      metadata: {
        amountCents: sess.amountCents,
        customerId: customer.id,
        invoice: !!meta.invoice,
      },
    });

    await closeIfSingleUse();
    await flowTexts();
    return NextResponse.json({ ok: true });
  } catch (e) {
    const status = e instanceof PaymentError ? e.status : 500;
    const displayMsg = e instanceof Error ? e.message : "Payment failed";
    const paidSoFar = charged as { amountCents: number } | null;

    if (e instanceof BadInput) {
      await finishLock("released");
      // The pay page records why (a code only): a card with a dispute on it is its own reason.
      return NextResponse.json({ error: e.message, ...(e.message === BLOCKED_CARD_MESSAGE ? { code: "card_disputed" } : {}) }, { status: 400 });
    }

    // The card may have been charged: keep the lock, never say "try again".
    if (e instanceof PaymentError && e.kind === "unknown") {
      await finishLock("unconfirmed");
      await logAudit({
        actorId: null,
        actorRole: "CUSTOMER",
        clinicId: resolvedClinicId,
        action: "payment_link.unconfirmed",
        targetType: "CheckoutSession",
        targetId: sess.id,
        metadata: { stage, reference: e.reference ?? null, fortisTransactionId: e.transactionId ?? null, chargedBefore: paidSoFar?.amountCents ?? 0 },
      });
      return NextResponse.json(
        {
          error: "We couldn't confirm your payment. Please don't pay again: the clinic will confirm it and reach out.",
          charged: true,
          stage,
          unconfirmed: true,
          detail: UNCONFIRMED_MESSAGE,
        },
        { status: 502 },
      );
    }
    await finishLock(paidSoFar ? "charged" : "released");

    console.error(
      `[payment-link/public] FAILED at stage="${stage}" token=${token}`,
      { error: displayMsg, sessMode: sess.mode, sessAmountCents: sess.amountCents },
    );

    const paid = charged as { amountCents: number; customerId: string; fortisTransactionId: string } | null;
    if (paid) {
      // Money moved but the rest didn't save: tell the payer not to retry, and
      // leave a trail so the team can finish the setup by hand.
      await logAudit({
        actorId: null,
        actorRole: "CUSTOMER",
        clinicId: resolvedClinicId,
        action: "payment_link.incomplete",
        targetType: "Customer",
        targetId: paid.customerId,
        metadata: {
          stage,
          paymentLinkId: sess.id,
          chargedCents: paid.amountCents,
          fortisTransactionId: paid.fortisTransactionId,
          master: masterCfg,
        },
      });
      return NextResponse.json(
        {
          error: `Your payment of ${formatMoneyCents(paid.amountCents)} went through, but the rest of your plan couldn't be set up. Please don't pay again — let the clinic know so they can finish it. (stage: ${stage})`,
          charged: true,
          stage,
        },
        { status },
      );
    }

    return NextResponse.json(
      { error: `${displayMsg} (stage: ${stage})`, stage },
      { status },
    );
  }
}

/** Today in UTC, "YYYY-MM-DD". */
function todayDay(): string {
  return new Date().toISOString().slice(0, 10);
}

function addDaysDay(day: string, days: number): string {
  const d = parseDay(day);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Backwards-compat: links created before the relative-start change stored an
 * absolute `startOn` calendar date. For those, treat startAfterDays as the
 * delta between today and that stored date (clamped to non-negative).
 */
function resolveStartAfterDays(meta: {
  startAfterDays?: number;
  startsToday?: boolean;
  startOn?: string;
}): number {
  if (typeof meta.startAfterDays === "number") return Math.max(0, meta.startAfterDays);
  if (meta.startsToday) return 0;
  if (meta.startOn) {
    const target = parseDay(meta.startOn);
    const today = parseDay(todayDay());
    const days = Math.round((target.getTime() - today.getTime()) / (24 * 60 * 60 * 1000));
    return Math.max(0, days);
  }
  return 0;
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}
