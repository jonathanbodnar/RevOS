import { NextResponse } from "next/server";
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
import { createScheduleRecord, createSubscriptionRecord, parseDay } from "@/lib/billing";
import { MASTER_SUBSCRIPTION_CENTS, MASTER_SUBSCRIPTION_OPTIONS_CENTS } from "@/lib/master-link";
import { hasLaterCharges, masterLaterCharges, NO_LATER_CHARGES, recurringAuthText, type LaterCharges } from "@/lib/recurring-auth";
import {
  checkRecurringAuth,
  linkLaterCharges,
  LinkScheduleError,
  logBadLinkSchedule,
  logRecurringAuthRefused,
  recordRecurringAuthorization,
  recurringAuthRefusal,
} from "@/lib/recurring-auth-server";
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
  // The recurring-billing box (src/lib/recurring-auth): the wording's version
  // and the SHA-256 of the text the page showed. Required whenever the
  // checkout saves anything RevOS charges later.
  recurringAuth: z.object({ version: z.string().max(20), digest: z.string().max(64) }).optional(),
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

  // ── The recurring-billing box ─────────────────────────────────────────────
  // Everything this checkout leaves RevOS to charge later (the route saves
  // exactly these below). If there's any, the payer must have ticked the box
  // with this wording: refused before anything is locked, saved or charged.
  let later: LaterCharges;
  try {
    later =
      sess.mode === "master"
        ? masterCfg
          ? masterLaterCharges(masterCfg, todayDay())
          : NO_LATER_CHARGES
        : linkLaterCharges(sess.mode, meta, sess.amountCents, new Date());
  } catch (e) {
    if (!(e instanceof LinkScheduleError)) throw e;
    // A date in the link's settings that doesn't work: nothing could be saved for it.
    await logBadLinkSchedule({ checkoutSessionId: sess.id, clinicId: resolvedClinicId, mode: sess.mode, ip: clientIp(req) });
    return NextResponse.json({ error: e.message, code: "link_schedule" }, { status: 400 });
  }
  let authorization: { text: string; digest: string } | null = null;
  if (hasLaterCharges(later)) {
    const clinicName =
      sess.clinic?.name ??
      (resolvedClinicId ? (await prisma.clinic.findUnique({ where: { id: resolvedClinicId }, select: { name: true } }))?.name : null) ??
      null;
    const text = recurringAuthText(later, { clinicName });
    const check = await checkRecurringAuth(parsed.data.recurringAuth, text);
    if (!check.ok) {
      await logRecurringAuthRefused({
        page: "pay",
        checkoutSessionId: sess.id,
        clinicId: resolvedClinicId,
        mode: sess.mode,
        reason: check.reason,
        versionSent: parsed.data.recurringAuth?.version,
        terms: later,
        ip: clientIp(req),
      });
      return NextResponse.json(await recurringAuthRefusal(check.reason, text, later), { status: 400 });
    }
    authorization = { text, digest: check.digest };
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

    // The box's record, once the card was accepted and the plan saved.
    const recordAuthorization = async (saved: { subscriptionIds: string[]; scheduleIds: string[] }) => {
      if (!authorization) return;
      await recordRecurringAuthorization({
        customerId: customer.id,
        clinicId: resolvedClinicId,
        checkoutSessionId: sess.id,
        context: "checkout",
        terms: later,
        text: authorization.text,
        digest: authorization.digest,
        ...saved,
        paymentMethodId: pm.id,
        ip: clientIp(req),
        userAgent: req.headers.get("user-agent"),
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

      // Every payment that's scheduled (vs charged today), saved as one
      // payment plan: the deferred down payment and the split's second half,
      // as the payer agreed to them (masterLaterCharges).
      const scheduledPayments = later.payments.map((p) => ({ amount: p.amountCents, date: p.date }));
      const careCreditLogs: { amountCents: number }[] = [];
      const recurringFollows = masterCfg.subscription || isSplit || deferFirst;

      // 1) First/down payment: care credit (log only), charge today, or
      //    (deferred) in the plan.
      if (firstIsCareCredit) {
        careCreditLogs.push({ amountCents: firstBase });
      } else if (firstBase >= 50 && !deferFirst) {
        stage = "charge.master.downPayment";
        await chargeNow(
          calcFee(firstBase).totalCents,
          recurringFollows ? "first" : "customer_once",
          sess.description ?? "Down payment",
        );
      }

      // 2) Second half: care credit (log only), else it's in the plan.
      if (secondIsCareCredit) {
        careCreditLogs.push({ amountCents: secondBase });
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
      const saved = { subscriptionIds: [] as string[], scheduleIds: [] as string[] };
      if (scheduledPayments.length > 0) {
        stage = "schedule.master";
        const plan = await createScheduleRecord({
          clinicId: resolvedClinicId,
          customerId: customer.id,
          paymentMethodId: pm.id,
          description: sess.description ?? null,
          payments: scheduledPayments,
        });
        saved.scheduleIds.push(plan.id);
      }

      // 3) $250 or $350/mo subscription, first charged on the chosen date (default +30d).
      for (const s of later.subscriptions) {
        stage = "subscription.master";
        const sub = await createSubscriptionRecord({
          clinicId: resolvedClinicId,
          customerId: customer.id,
          paymentMethodId: pm.id,
          paymentLinkId: sess.id,
          amountCents: s.amountCents,
          frequency: s.frequency,
          firstChargeOn: parseDay(s.firstChargeOn ?? todayStr),
          description: sess.description ?? null,
        });
        saved.subscriptionIds.push(sub.id);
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
      await recordAuthorization(saved);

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

    // Later installments and any subscription, as the payer agreed to them
    // (linkLaterCharges, the same plan the page showed).
    const saved = { subscriptionIds: [] as string[], scheduleIds: [] as string[] };
    if (sess.mode === "installments" && meta.installments) {
      if (later.payments.length > 0) {
        stage = "schedule.installments";
        const plan = await createScheduleRecord({
          clinicId: resolvedClinicId,
          customerId: customer.id,
          paymentMethodId: pm.id,
          description: sess.description ?? null,
          payments: later.payments.map((p) => ({ amount: p.amountCents, date: p.date })),
        });
        saved.scheduleIds.push(plan.id);
      }

      for (const s of later.subscriptions) {
        stage = "subscription.concurrent";
        const sub = await createSubscriptionRecord({
          clinicId: resolvedClinicId,
          customerId: customer.id,
          paymentMethodId: pm.id,
          paymentLinkId: sess.id,
          amountCents: s.amountCents,
          frequency: s.frequency,
          firstChargeOn: parseDay(s.firstChargeOn ?? todayDay()),
          description: sess.description ?? null,
        });
        saved.subscriptionIds.push(sub.id);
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
      await recordAuthorization(saved);

      await closeIfSingleUse();
      await flowTexts();
      return NextResponse.json({ ok: true });
    }

    if (sess.mode === "subscription" || sess.mode === "combined") {
      // First charge by the billing cron: one cycle from today (the day-of
      // charge or the trial covers the first), unless the link starts later.
      for (const s of later.subscriptions) {
        stage = "subscription";
        const sub = await createSubscriptionRecord({
          clinicId: resolvedClinicId,
          customerId: customer.id,
          paymentMethodId: pm.id,
          paymentLinkId: sess.id,
          amountCents: s.amountCents,
          frequency: s.frequency,
          firstChargeOn: parseDay(s.firstChargeOn ?? todayDay()),
          description: sess.description ?? null,
        });
        saved.subscriptionIds.push(sub.id);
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
    await recordAuthorization(saved);

    await closeIfSingleUse();
    await flowTexts();
    return NextResponse.json({ ok: true });
  } catch (e) {
    const status = e instanceof PaymentError ? e.status : 500;
    const displayMsg = e instanceof Error ? e.message : "Payment failed";
    const paidSoFar = charged as { amountCents: number } | null;

    if (e instanceof BadInput) {
      await finishLock("released");
      return NextResponse.json({ error: e.message }, { status: 400 });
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

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}
