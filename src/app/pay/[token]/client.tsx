"use client";

import { useEffect, useRef, useState } from "react";
import { calcFee, FEE_LABEL } from "@/lib/fees";
import {
  MASTER_SUBSCRIPTION_CENTS,
  MASTER_SUBSCRIPTION_DEFAULT_DAYS,
  MASTER_SUBSCRIPTION_OPTIONS_CENTS,
  type MasterSubscriptionCents,
} from "@/lib/master-link";
import { trackPublic, type MasterToggle, type PayFailReason, type PayMode } from "@/components/public/track";
import { ACCOUNT_DISCLOSURE_BODY, ACCOUNT_DISCLOSURE_VERSION, PRIVACY_PATH, TERMS_PATH } from "@/lib/sms-program";
import {
  hasLaterCharges,
  masterLaterCharges,
  planKind,
  RECURRING_AUTH_VERSION,
  recurringAuthDigest,
  recurringAuthText,
  type MasterChoice,
  type RecurringPlanKind,
} from "@/lib/recurring-auth";
import { RecurringAuthBox, RecurringAuthGate } from "@/components/public/recurring-auth-box";

/**
 * Public payment-link page client.
 *
 * The server always returns a tokenization intention: Fortis saves the card
 * with NO charge, and on `done` we POST { tokenizeId, ... } so the backend
 * reads the card back from Fortis, charges what's due today, and saves any
 * subscription / plan for RevOS's billing to run. (The "transaction" branch
 * below is only for an old intention type the server no longer sends.)
 */

type Status = "loading" | "ready" | "submitting" | "done" | "error" | "sdk-missing";

// For BOTH transaction and tokenization intentions, Fortis fires `done`.
// The semantics of `data.id` differ:
//   - transaction intention  → data.id is the transaction id
//   - tokenization intention → data.id is the account_vault_id (= tokenizeId)
// Card metadata is also on data (last_four, exp_date) for tokenization.
interface FortisDonePayload {
  data?: {
    id?: string;
    account_holder_name?: string;
    last_four?: string;
    exp_date?: string; // "MMYY"
    account?: {
      last_four?: string;
      exp_date?: string;
    };
  };
}

interface FortisTokenizePayload {
  id?: string;
  last_four?: string;
  exp_date?: string;
  account_holder_name?: string;
}

interface FortisElementsInstance {
  create(params: {
    container: HTMLElement | string;
    environment?: "sandbox" | "production";
    showSubmitButton?: boolean;
    showReceipt?: boolean;
    hideAmount?: boolean;
    [key: string]: unknown;
  }): void;
  on(event: string, cb: (payload: unknown) => void): void;
  submit(): void;
}

type WindowWithCommerce = Window & {
  Commerce?: {
    elements: new (token: string) => FortisElementsInstance;
  };
};

function toCents(input: string): number | null {
  const cleaned = input.replace(/[^0-9.]/g, "");
  if (!cleaned) return null;
  const dollars = parseFloat(cleaned);
  if (Number.isNaN(dollars)) return null;
  return Math.round(dollars * 100);
}

function defaultSubDateStr(): string {
  const d = new Date();
  d.setDate(d.getDate() + MASTER_SUBSCRIPTION_DEFAULT_DAYS);
  return d.toISOString().slice(0, 10);
}

/** Today in UTC, "YYYY-MM-DD" (the day the server counts from). */
const todayUtc = () => new Date().toISOString().slice(0, 10);

type MasterState = {
  downPayment: string;
  splitDown: boolean;
  firstAmount: string;
  secondDate: string;
  scheduleFirst: boolean;
  firstDate: string;
  firstCareCredit: boolean;
  secondCareCredit: boolean;
  enableSub: boolean;
  subCents: MasterSubscriptionCents;
  subDate: string;
};

/**
 * The master link's choices as the route takes them, or what's wrong with
 * them. The same payload builds the recurring-billing box and is submitted.
 */
function masterPayloadFrom(m: MasterState): { ok: true; payload: MasterChoice & { subscriptionCents?: MasterSubscriptionCents } } | { ok: false; message: string } {
  // Down payment may be $0 (blank counts as 0) as long as a
  // subscription is enabled — e.g. start a subscription with no
  // money down. Any positive amount must still clear the $0.50 floor.
  const downCents = m.downPayment.trim() === "" ? 0 : toCents(m.downPayment) ?? -1;
  if (downCents < 0 || (downCents > 0 && downCents < 50)) return { ok: false, message: "Down payment must be $0 or at least $0.50." };
  if (downCents === 0 && !m.enableSub) return { ok: false, message: "Enter a down payment or turn on a subscription." };
  const useSplit = m.splitDown && downCents > 0;
  const firstCC = downCents > 0 && m.firstCareCredit;
  const secondCC = useSplit && m.secondCareCredit;
  let firstCents: number | undefined;
  if (useSplit) {
    if (downCents < 100) return { ok: false, message: "A split down payment must be at least $1.00 total." };
    // Amount due today: defaults to half if left blank.
    firstCents = m.firstAmount.trim() === "" ? Math.floor(downCents / 2) : toCents(m.firstAmount) ?? -1;
    if (firstCents < 50 || downCents - firstCents < 50) {
      return { ok: false, message: "Each payment must be at least $0.50, and the first payment must be less than the total." };
    }
    // A second-payment date is only needed if it's actually charged (not care credit).
    if (!secondCC && !m.secondDate) return { ok: false, message: "Please choose a date for the second payment." };
  }
  // Optionally defer the first/down payment to a chosen date — not
  // applicable when the first payment is care credit (never charged).
  const deferFirst = m.scheduleFirst && downCents > 0 && !firstCC;
  if (deferFirst && !m.firstDate) return { ok: false, message: "Please choose a date for the first payment." };
  return {
    ok: true,
    payload: {
      downPaymentCents: downCents,
      split: useSplit,
      firstPaymentCents: useSplit ? firstCents : undefined,
      firstPaymentDate: deferFirst ? m.firstDate : undefined,
      secondPaymentDate: useSplit && !secondCC ? m.secondDate : undefined,
      firstIsCareCredit: firstCC,
      secondIsCareCredit: secondCC,
      subscription: m.enableSub,
      subscriptionDate: m.enableSub ? m.subDate : undefined,
      subscriptionCents: m.enableSub ? m.subCents : undefined,
    },
  };
}

function fmtMoney(cents: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format(cents / 100);
}

export function PayClient({
  token,
  sessionId,
  mode,
  clinicId,
  implementor,
  implementorOptions = [],
  clinicName = null,
  recurringAuth = null,
}: {
  token: string;
  /** The checkout session's id, for telemetry only (the token stays private). */
  sessionId: string;
  mode: PayMode;
  clinicId?: string;
  implementor?: string;
  implementorOptions?: string[];
  /** The clinic the page is branded for (the master link's recurring-billing box names it). */
  clinicName?: string | null;
  /** A fixed link's recurring-billing box, built by the page from what the route will save; none for one-time links. */
  recurringAuth?: { text: string; plan: RecurringPlanKind } | null;
}) {
  const [status, setStatus] = useState<Status>("loading");
  const [error, setError] = useState<string | null>(null);

  const [email, setEmail] = useState("");
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [phone, setPhone] = useState("");
  // The optional "text me about my plan" box (unchecked until they tick it).
  const [accountTexts, setAccountTexts] = useState(false);

  // Master (configurable) link state.
  const isMaster = mode === "master";
  const [downPayment, setDownPayment] = useState("");
  const [splitDown, setSplitDown] = useState(false);
  const [firstAmount, setFirstAmount] = useState(""); // amount due today when split
  const [secondDate, setSecondDate] = useState("");
  // When on, the (first) down payment is scheduled for `firstDate` instead of
  // being charged today.
  const [scheduleFirst, setScheduleFirst] = useState(false);
  const [firstDate, setFirstDate] = useState("");
  // Care credit = clinic-financed, logged but NOT charged here.
  const [firstCareCredit, setFirstCareCredit] = useState(false);
  const [secondCareCredit, setSecondCareCredit] = useState(false);
  const [enableSub, setEnableSub] = useState(false);
  // Which monthly amount the subscription is for ($250 or $350, pre-fee).
  const [subCents, setSubCents] = useState<MasterSubscriptionCents>(MASTER_SUBSCRIPTION_CENTS);
  const [subDate, setSubDate] = useState(defaultSubDateStr());
  // Selected implementor (master link dropdown). Defaults to the ?implementor= tag.
  const [selectedImplementor, setSelectedImplementor] = useState(implementor ?? "");

  const formRef = useRef({ email, firstName, lastName, phone, accountTexts });
  formRef.current = { email, firstName, lastName, phone, accountTexts };

  const implementorRef = useRef(selectedImplementor);
  implementorRef.current = selectedImplementor;

  const masterRef = useRef<MasterState>({ downPayment, splitDown, firstAmount, secondDate, scheduleFirst, firstDate, firstCareCredit, secondCareCredit, enableSub, subCents, subDate });
  masterRef.current = { downPayment, splitDown, firstAmount, secondDate, scheduleFirst, firstDate, firstCareCredit, secondCareCredit, enableSub, subCents, subDate };

  // The recurring-billing box: a fixed link's comes from the page; the master
  // link's follows the payer's choices (and unticks when they change).
  const masterBuilt = isMaster ? masterPayloadFrom(masterRef.current) : null;
  const masterTerms = masterBuilt?.ok ? masterLaterCharges(masterBuilt.payload, todayUtc()) : null;
  const built = isMaster
    ? masterTerms && hasLaterCharges(masterTerms)
      ? { text: recurringAuthText(masterTerms, { clinicName }), plan: planKind(masterTerms) }
      : null
    : recurringAuth;
  // When the server refused the box because the terms moved on (UTC midnight
  // rolled the dates, a settings change), it sent the wording it checks now:
  // the box shows that until the payer changes their choices.
  const [override, setOverride] = useState<{ base: string | null; text: string; version: string; plan: RecurringPlanKind } | null>(null);
  const overrideRef = useRef(override);
  overrideRef.current = override;
  const auth = override && override.base === (built?.text ?? null) ? { text: override.text, plan: override.plan } : built;
  const [authChecked, setAuthChecked] = useState(false);
  const authRef = useRef({ text: auth?.text ?? null, checked: authChecked });
  authRef.current = { text: auth?.text ?? null, checked: authChecked };
  useEffect(() => {
    setAuthChecked(false);
  }, [auth?.text]);
  // One view of the box per page view (the master link's comes and goes with its switches).
  const authSeen = useRef(false);
  useEffect(() => {
    if (!auth || authSeen.current) return;
    authSeen.current = true;
    trackPublic({ action: "ui.pay.recurring_auth.view", session: sessionId, mode, plan: auth.plan });
  }, [auth, sessionId, mode]);
  // The card was refused for the box alone (before anything was saved or
  // charged): it stays on the page and goes again once the box is ticked.
  const [resubmit, setResubmit] = useState(false);
  const submitRef = useRef<(() => Promise<void>) | null>(null);

  // A failed step: show the message and record why (a code, never the text,
  // which can carry what the payer typed).
  const fail = (reason: PayFailReason, message: string, status?: number) => {
    setStatus("error");
    setError(message);
    trackPublic({ action: "ui.pay.result", session: sessionId, mode, ok: false, reason, ...(status ? { status } : {}) });
  };
  // The box wasn't agreed (or no longer matches): keep the card form and the
  // card entered, and offer to submit it again once ticked.
  const authFail = (message: string, status?: number) => {
    setStatus("ready");
    setError(message);
    setResubmit(true);
    trackPublic({ action: "ui.pay.result", session: sessionId, mode, ok: false, reason: "recurring_auth", ...(status ? { status } : {}) });
  };

  const mountRef = useRef<HTMLDivElement | null>(null);
  const elementsRef = useRef<FortisElementsInstance | null>(null);
  const intentionTypeRef = useRef<"transaction" | "tokenization">(
    "tokenization",
  );

  const pendingRef = useRef<{
    transactionId?: string;
    tokenizeId?: string;
    lastFour?: string;
    expMonth?: string;
    expYear?: string;
    submitted?: boolean;
  }>({});

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(
          `/api/public/payment-link/${token}/intention`,
          { method: "POST" },
        );
        if (!res.ok) {
          const d = (await res.json().catch(() => ({}))) as {
            error?: string;
            sentBody?: unknown;
          };
          // eslint-disable-next-line no-console
          console.error("[intention] init failed", d);
          throw new Error(d.error || "Could not initialize form");
        }
        const intention = (await res.json()) as {
          clientToken: string;
          intentionType?: "transaction" | "tokenization";
        };
        intentionTypeRef.current = intention.intentionType ?? "tokenization";

        await loadScript(
          process.env.NEXT_PUBLIC_FORTIS_ELEMENTS_URL ||
            "https://js.fortis.tech/commercejs-v1.0.0.min.js",
        );
        if (cancelled) return;

        const Commerce = (window as WindowWithCommerce).Commerce;
        if (!Commerce?.elements) {
          setStatus("sdk-missing");
          trackPublic({ action: "ui.pay.result", session: sessionId, mode, ok: false, reason: "sdk_missing" });
          return;
        }

        const elements = new Commerce.elements(intention.clientToken);

        const submitIfReady = async () => {
          const p = pendingRef.current;
          if (p.submitted) return;
          const type = intentionTypeRef.current;
          const ready =
            (type === "transaction" && !!p.transactionId) ||
            (type === "tokenization" && !!p.tokenizeId);
          if (!ready) return;
          p.submitted = true;

          const { email, firstName, lastName, phone, accountTexts } = formRef.current;
          if (!email || !firstName || !lastName) {
            fail("missing_fields", "Please fill in your name and email above.");
            p.submitted = false;
            return;
          }
          if (isMaster && !phone.trim()) {
            fail("missing_fields", "Please fill in your phone number above.");
            p.submitted = false;
            return;
          }

          // Master link: validate the payer's configuration before submitting.
          let masterPayload: (MasterChoice & { subscriptionCents?: MasterSubscriptionCents }) | undefined;
          if (isMaster) {
            const built = masterPayloadFrom(masterRef.current);
            if (!built.ok) {
              fail("invalid_plan", built.message);
              p.submitted = false;
              return;
            }
            masterPayload = built.payload;
          }

          // The recurring-billing box, for exactly what's submitted (or the
          // server's current wording, after a refusal).
          let recurringAuthClaim: { version: string; digest: string } | undefined;
          const builtText = isMaster
            ? (() => {
                const terms = masterLaterCharges(masterPayload!, todayUtc());
                return hasLaterCharges(terms) ? recurringAuthText(terms, { clinicName }) : null;
              })()
            : recurringAuth?.text ?? null;
          const o = overrideRef.current;
          const swapped = !!o && o.base === builtText;
          const laterText = swapped ? o!.text : builtText;
          // The version goes with the wording: the server's, after a refusal.
          const laterVersion = swapped ? o!.version : RECURRING_AUTH_VERSION;
          if (laterText) {
            if (!authRef.current.checked || authRef.current.text !== laterText) {
              trackPublic({ action: "ui.pay.recurring_auth.blocked", session: sessionId, mode, at: "submit" });
              authFail("Tick the box agreeing to the later payments, then submit your card again.");
              p.submitted = false;
              return;
            }
            try {
              recurringAuthClaim = { version: laterVersion, digest: await recurringAuthDigest(laterText) };
            } catch (e) {
              fail("recurring_auth", e instanceof Error ? e.message : "Couldn't confirm the payment terms.");
              p.submitted = false;
              return;
            }
          }

          setStatus("submitting");
          trackPublic({ action: "ui.pay.submit", session: sessionId, mode });
          try {
            const submit = await fetch(`/api/public/payment-link/${token}`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                transactionId: p.transactionId,
                tokenizeId: p.tokenizeId,
                lastFour: p.lastFour,
                expMonth: p.expMonth,
                expYear: p.expYear,
                paymentMethod: "cc",
                email,
                firstName,
                lastName,
                phone: phone || undefined,
                clinicId: clinicId || undefined,
                implementor: implementorRef.current || implementor || undefined,
                master: masterPayload,
                ...(recurringAuthClaim ? { recurringAuth: recurringAuthClaim } : {}),
                ...(accountTexts && phone ? { accountTexts: true, accountDisclosureVersion: ACCOUNT_DISCLOSURE_VERSION } : {}),
              }),
            });
            // Require explicit { ok: true } in the response body — a 200 with
            // an error message still counts as a failure.
            const body = (await submit.json().catch(() => ({}))) as {
              ok?: boolean;
              error?: string;
              charged?: boolean;
              code?: string;
              recurringAuth?: { text?: string; version?: string; plan?: RecurringPlanKind };
            };
            if (body.code === "recurring_auth") {
              // Refused before anything was saved or charged: show the
              // wording the server checks now, to tick again.
              trackPublic({ action: "ui.pay.recurring_auth.blocked", session: sessionId, mode, at: "server" });
              const now = body.recurringAuth;
              if (now?.text && now.plan && now.version) setOverride({ base: builtText, text: now.text, version: now.version, plan: now.plan });
              authFail(body.error || "Please review the payment terms, tick the box and submit again.", submit.status);
              p.submitted = false;
              return;
            }
            if (!submit.ok || !body.ok) {
              fail(body.charged ? "incomplete" : "server", body.error || "Payment failed. Please try again.", submit.status);
              p.submitted = false;
              return;
            }
          } catch {
            fail("network", "Network error. Please check your connection and try again.");
            p.submitted = false;
            return;
          }
          setResubmit(false);
          setStatus("done");
          trackPublic({ action: "ui.pay.result", session: sessionId, mode, ok: true });
        };
        submitRef.current = submitIfReady;

        // Fortis fires `done` for BOTH intention types — interpret data.id
        // based on which intention we requested.
        elements.on("done", async (payload: unknown) => {
          // eslint-disable-next-line no-console
          console.info("[fortis] done", payload);
          const p = payload as FortisDonePayload;
          const id = p.data?.id;
          if (!id) {
            fail(
              "card_entry",
              intentionTypeRef.current === "tokenization"
                ? "Card could not be saved. Please try again."
                : "Payment could not be processed. Please try again.",
            );
            return;
          }
          if (intentionTypeRef.current === "tokenization") {
            // For tokenization intentions, data.id IS the account vault id.
            pendingRef.current.tokenizeId = id;
            const lastFour = p.data?.last_four ?? p.data?.account?.last_four;
            const expDate = p.data?.exp_date ?? p.data?.account?.exp_date;
            pendingRef.current.lastFour = lastFour;
            pendingRef.current.expMonth = expDate?.slice(0, 2);
            pendingRef.current.expYear = expDate?.slice(2);
          } else {
            pendingRef.current.transactionId = id;
          }
          await submitIfReady();
        });

        // Some SDK versions also fire `tokenize_success` for tokenization
        // intentions. Treat it as a fallback for the vault id.
        elements.on("tokenize_success", async (payload: unknown) => {
          // eslint-disable-next-line no-console
          console.info("[fortis] tokenize_success", payload);
          if (intentionTypeRef.current !== "tokenization") return;
          if (pendingRef.current.tokenizeId) return; // already captured from `done`
          const p = (payload ?? {}) as FortisTokenizePayload;
          if (!p.id) return;
          pendingRef.current.tokenizeId = p.id;
          pendingRef.current.lastFour = p.last_four;
          pendingRef.current.expMonth = p.exp_date?.slice(0, 2);
          pendingRef.current.expYear = p.exp_date?.slice(2);
          await submitIfReady();
        });

        elements.on("error", (payload: unknown) => {
          // eslint-disable-next-line no-console
          console.error("[fortis] error", payload);
          const p = (payload ?? {}) as { message?: string };
          fail("card_entry", p.message || "Card entry failed. Please try again.");
        });

        ["submit", "ready", "validation_error"].forEach((evt) => {
          elements.on(evt, (payload: unknown) => {
            // eslint-disable-next-line no-console
            console.info(`[fortis] ${evt}`, payload);
          });
        });

        if (mountRef.current) {
          elements.create({
            container: mountRef.current,
            environment:
              (process.env.NEXT_PUBLIC_FORTIS_ENVIRONMENT as
                | "sandbox"
                | "production") || "production",
            // Fortis IGNORES elements.submit() when
            // showSubmitButton is false, so we MUST let Fortis render its
            // own button — calling submit() from a custom button is a no-op.
            showSubmitButton: true,
            showReceipt: false,
          });
          elementsRef.current = elements;
        }

        setStatus("ready");
      } catch (e) {
        if (cancelled) return;
        const msg = e instanceof Error ? e.message : "Error";
        if (msg === "load failed") {
          setStatus("sdk-missing");
          trackPublic({ action: "ui.pay.result", session: sessionId, mode, ok: false, reason: "sdk_missing" });
        } else fail("init", msg);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token]);

  if (status === "done") {
    return (
      <div className="text-center py-6">
        <div className="inline-flex h-12 w-12 items-center justify-center rounded-full bg-emerald-100 text-emerald-700 mb-3">
          <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
          </svg>
        </div>
        <h2 className="text-lg font-semibold text-slate-900 mb-1">
          {mode === "payment" || mode === "master"
            ? "Payment received"
            : mode === "installments"
            ? "Plan started"
            : "Subscription started"}
        </h2>
        <p className="text-sm text-slate-500">
          Thanks! You can close this window.
        </p>
      </div>
    );
  }

  if (status === "sdk-missing") {
    return (
      <div className="text-sm text-amber-800 bg-amber-50 border border-amber-100 rounded-md p-3">
        The secure payment form couldn&apos;t load. Please contact the clinic.
      </div>
    );
  }

  const fieldsDisabled = status === "submitting";

  // Soft validation hint shown above the card form when name/email aren't
  // filled — the Fortis button will trigger the flow regardless, but our
  // submitIfReady handler will surface "fill in name/email" before sending.
  const missingCustomerInfo =
    !email || !firstName || !lastName || (isMaster && !phone.trim());

  // Live master-link summary.
  const downCents = isMaster ? toCents(downPayment) ?? 0 : 0;
  const firstBaseCents = splitDown
    ? firstAmount.trim() === ""
      ? Math.floor(downCents / 2)
      : toCents(firstAmount) ?? 0
    : downCents;
  const secondBaseCents = splitDown ? Math.max(0, downCents - firstBaseCents) : 0;
  const firstCC = downCents > 0 && firstCareCredit;
  const secondCC = splitDown && downCents > 0 && secondCareCredit;
  const firstScheduled = scheduleFirst && downCents > 0 && !firstCC;
  const firstTotalCents = firstBaseCents >= 50 ? calcFee(firstBaseCents).totalCents : 0;
  const dueTodayCents = firstScheduled || firstCC ? 0 : firstTotalCents;
  const secondTotalCents =
    !secondCC && secondBaseCents >= 50 ? calcFee(secondBaseCents).totalCents : 0;
  // Care-credit amounts are logged at their base value (no processing fee).
  const careCreditCents = (firstCC ? firstBaseCents : 0) + (secondCC ? secondBaseCents : 0);
  const subTotalCents = calcFee(subCents).totalCents;

  // A master-link switch: flip it and record which one, on or off.
  const flip = (control: MasterToggle, on: boolean, set: (v: boolean) => void) => {
    if (fieldsDisabled) return;
    set(!on);
    trackPublic({ action: "ui.pay_master.toggle", session: sessionId, control, on: !on });
  };
  // The two subscription switches work as one choice: turning one on turns the
  // other off; turning the lit one off means no subscription.
  const pickSubscription = (cents: MasterSubscriptionCents) => {
    if (fieldsDisabled) return;
    const on = !(enableSub && subCents === cents);
    setEnableSub(on);
    if (on) setSubCents(cents);
    trackPublic({ action: "ui.pay_master.toggle", session: sessionId, control: `subscription_${cents / 100}` as MasterToggle, on });
  };

  return (
    <div className="space-y-4">
      {isMaster && (
        <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/60 p-4">
          {(implementorOptions.length > 0 || implementor) && (
            <div>
              <label className="label">Implementor</label>
              <select
                className="input"
                value={selectedImplementor}
                onChange={(e) => setSelectedImplementor(e.target.value)}
                disabled={fieldsDisabled}
              >
                <option value="">— Select —</option>
                {/* Preserve a ?implementor= tag value even if not in the list */}
                {implementor && !implementorOptions.includes(implementor) && (
                  <option value={implementor}>{implementor}</option>
                )}
                {implementorOptions.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div>
            <label className="label">Down payment (optional)</label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">$</span>
              <input
                className="input pl-7"
                inputMode="decimal"
                placeholder="0.00"
                value={downPayment}
                onChange={(e) => setDownPayment(e.target.value)}
                disabled={fieldsDisabled}
              />
            </div>
            <p className="text-xs text-slate-500 mt-1">
              Leave at $0 to start a subscription with no money down.
            </p>
          </div>

          {/* Care-credit toggle for a non-split down payment */}
          {downCents > 0 && !splitDown && (
            <button
              type="button"
              onClick={() => flip("care_credit_first", firstCareCredit, setFirstCareCredit)}
              className="flex w-full items-center justify-between gap-3 text-left"
            >
              <span className="text-sm text-slate-700">
                Down payment is care credit (financed — not charged here)
              </span>
              <Switch on={firstCareCredit} />
            </button>
          )}

          {/* Split toggle — only relevant with a down payment */}
          {downCents > 0 && (
          <button
            type="button"
            onClick={() => flip("split", splitDown, setSplitDown)}
            className="flex w-full items-center justify-between gap-3 text-left"
          >
            <span className="text-sm text-slate-700">
              Split the down payment into two payments
            </span>
            <Switch on={splitDown} />
          </button>
          )}
          {splitDown && downCents > 0 && (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="label">First payment{firstCC ? " (care credit)" : ""}</label>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">$</span>
                    <input
                      className="input pl-7"
                      inputMode="decimal"
                      placeholder={
                        downCents >= 100 ? (downCents / 200).toFixed(2) : "0.00"
                      }
                      value={firstAmount}
                      onChange={(e) => setFirstAmount(e.target.value)}
                      disabled={fieldsDisabled}
                    />
                  </div>
                  <p className="text-xs text-slate-500 mt-1">
                    Remainder: {fmtMoney(Math.max(0, secondBaseCents))}
                  </p>
                </div>
                <div>
                  <label className="label">Second payment date</label>
                  <input
                    type="date"
                    className="input disabled:opacity-50"
                    value={secondDate}
                    min={new Date(Date.now() + 86400000).toISOString().slice(0, 10)}
                    onChange={(e) => setSecondDate(e.target.value)}
                    disabled={fieldsDisabled || secondCC}
                  />
                  {secondCC && (
                    <p className="text-xs text-slate-500 mt-1">Care credit — no charge.</p>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={() => flip("care_credit_first", firstCareCredit, setFirstCareCredit)}
                className="flex w-full items-center justify-between gap-3 text-left"
              >
                <span className="text-sm text-slate-700">First payment is care credit</span>
                <Switch on={firstCareCredit} />
              </button>
              <button
                type="button"
                onClick={() => flip("care_credit_second", secondCareCredit, setSecondCareCredit)}
                className="flex w-full items-center justify-between gap-3 text-left"
              >
                <span className="text-sm text-slate-700">Second payment is care credit</span>
                <Switch on={secondCareCredit} />
              </button>
            </div>
          )}

          {/* Schedule the first/down payment for later instead of charging now */}
          {downCents > 0 && !firstCC && (
            <>
              <button
                type="button"
                onClick={() => flip("schedule_first", scheduleFirst, setScheduleFirst)}
                className="flex w-full items-center justify-between gap-3 text-left"
              >
                <span className="text-sm text-slate-700">
                  Schedule the {splitDown ? "first " : "down "}payment for later
                </span>
                <Switch on={scheduleFirst} />
              </button>
              {scheduleFirst && (
                <div>
                  <label className="label">
                    {splitDown ? "First payment date" : "Down payment date"}
                  </label>
                  <input
                    type="date"
                    className="input"
                    value={firstDate}
                    min={new Date().toISOString().slice(0, 10)}
                    onChange={(e) => setFirstDate(e.target.value)}
                    disabled={fieldsDisabled}
                  />
                  <p className="text-xs text-slate-500 mt-1">
                    Nothing is charged today — this payment runs on the date you
                    choose.
                  </p>
                </div>
              )}
            </>
          )}

          {/* Subscription toggles: $250 or $350 a month, at most one on */}
          <div className="space-y-3 border-t border-slate-200 pt-3">
            {MASTER_SUBSCRIPTION_OPTIONS_CENTS.map((cents) => (
              <button
                key={cents}
                type="button"
                onClick={() => pickSubscription(cents)}
                className="flex w-full items-center justify-between gap-3 text-left"
              >
                <span className="text-sm text-slate-700">
                  Add {fmtMoney(cents)}/month subscription
                </span>
                <Switch on={enableSub && subCents === cents} />
              </button>
            ))}
          </div>
          {enableSub && (
            <div>
              <label className="label">First subscription charge</label>
              <input
                type="date"
                className="input"
                value={subDate}
                min={new Date().toISOString().slice(0, 10)}
                onChange={(e) => setSubDate(e.target.value)}
                disabled={fieldsDisabled}
              />
            </div>
          )}

          {/* Live summary */}
          {(downCents >= 50 || enableSub || careCreditCents > 0) && (
            <ul className="text-sm text-slate-600 space-y-1 border-t border-slate-200 pt-3">
              <li className="flex justify-between">
                <span>Due today{splitDown && downCents > 0 && !firstScheduled ? " (1st payment)" : ""}</span>
                <span className="tabular-nums font-medium text-slate-900">
                  {fmtMoney(dueTodayCents)}
                </span>
              </li>
              {firstScheduled && firstTotalCents > 0 && (
                <li className="flex justify-between text-slate-500 text-xs">
                  <span>
                    {splitDown ? "1st payment" : "Down payment"}
                    {firstDate ? ` · ${firstDate}` : ""}
                  </span>
                  <span className="tabular-nums">{fmtMoney(firstTotalCents)}</span>
                </li>
              )}
              {splitDown && downCents > 0 && secondTotalCents > 0 && (
                <li className="flex justify-between text-slate-500 text-xs">
                  <span>2nd payment{secondDate ? ` · ${secondDate}` : ""}</span>
                  <span className="tabular-nums">{fmtMoney(secondTotalCents)}</span>
                </li>
              )}
              {careCreditCents > 0 && (
                <li className="flex justify-between text-slate-500 text-xs">
                  <span>Care credit (financed · not charged)</span>
                  <span className="tabular-nums">{fmtMoney(careCreditCents)}</span>
                </li>
              )}
              {enableSub && (
                <li className="flex justify-between text-slate-500 text-xs">
                  <span>Subscription{subDate ? ` · from ${subDate}` : ""}</span>
                  <span className="tabular-nums">{fmtMoney(subTotalCents)}/mo</span>
                </li>
              )}
              <li className="text-[11px] text-slate-400 pt-1">
                Includes {FEE_LABEL} processing fee on each payment.
              </li>
            </ul>
          )}
        </div>
      )}

      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="label">First name</label>
          <input
            className="input"
            placeholder="Jane"
            autoComplete="given-name"
            value={firstName}
            onChange={(e) => setFirstName(e.target.value)}
            disabled={fieldsDisabled}
            required
          />
        </div>
        <div>
          <label className="label">Last name</label>
          <input
            className="input"
            placeholder="Doe"
            autoComplete="family-name"
            value={lastName}
            onChange={(e) => setLastName(e.target.value)}
            disabled={fieldsDisabled}
            required
          />
        </div>
      </div>

      <div>
        <label className="label">Email</label>
        <input
          type="email"
          className="input"
          placeholder="you@example.com"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          disabled={fieldsDisabled}
          required
        />
      </div>

      <div>
        <label className="label">Phone{isMaster ? "" : " (optional)"}</label>
        <input
          type="tel"
          className="input"
          placeholder="+1 (555) 555-5555"
          autoComplete="tel"
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
          disabled={fieldsDisabled}
          required={isMaster}
        />
        {phone.trim() && (
          <label className="mt-2 flex items-start gap-2 text-xs text-slate-600">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={accountTexts}
              disabled={fieldsDisabled}
              onChange={(e) => {
                setAccountTexts(e.target.checked);
                trackPublic({ action: "ui.pay.texts_toggle", session: sessionId, mode, checked: e.target.checked });
              }}
            />
            <span>
              {ACCOUNT_DISCLOSURE_BODY} See our{" "}
              <a className="underline" href={PRIVACY_PATH} target="_blank" rel="noreferrer">
                Privacy Policy
              </a>{" "}
              and{" "}
              <a className="underline" href={TERMS_PATH} target="_blank" rel="noreferrer">
                Terms
              </a>
              .
            </span>
          </label>
        )}
      </div>

      {auth && (
        <RecurringAuthBox
          text={auth.text}
          sessionId={sessionId}
          mode={mode}
          checked={authChecked}
          disabled={fieldsDisabled}
          onChange={setAuthChecked}
        />
      )}

      <div className="border-t border-slate-200 pt-4">
        <label className="label">Card details</label>

        {status === "loading" && (
          <div className="text-sm text-slate-500 py-8 text-center">
            Loading secure form…
          </div>
        )}

        {missingCustomerInfo && (status === "ready" || status === "submitting") && (
          <div className="text-xs text-amber-700 bg-amber-50 border border-amber-100 rounded-md px-3 py-2 mb-2">
            Fill in your name, email{isMaster ? ", phone" : ""} and the fields above
            before submitting your card.
          </div>
        )}

        {/* Clip wrapper — crops the "Payment Info" header from the top of
            the Fortis iframe. The Fortis-rendered submit button at the
            bottom stays visible so customers can complete the payment. */}
        <div
          className={
            status === "ready" || status === "submitting"
              ? "rounded-lg border border-slate-200 overflow-hidden"
              : "hidden"
          }
        >
          <RecurringAuthGate locked={!!auth && !authChecked} sessionId={sessionId} mode={mode}>
            <div ref={mountRef} style={{ marginTop: -130 }} />
          </RecurringAuthGate>
        </div>

        {resubmit && status === "ready" && (
          <button
            type="button"
            className="btn-primary w-full mt-3 disabled:opacity-50"
            disabled={!!auth && !authChecked}
            onClick={() => {
              setError(null);
              trackPublic({ action: "ui.pay.recurring_auth.resubmit", session: sessionId, mode });
              void submitRef.current?.();
            }}
          >
            Submit my card again
          </button>
        )}

        {status === "submitting" && (
          <div className="text-sm text-slate-500 py-3 text-center">
            Processing payment…
          </div>
        )}

        {error && (
          <div className="text-sm text-red-700 bg-red-50 border border-red-100 rounded-md p-3 mt-3">
            {error}
          </div>
        )}
      </div>
    </div>
  );
}

function Switch({ on }: { on: boolean }) {
  return (
    <span
      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
        on ? "bg-brand-600" : "bg-slate-300"
      }`}
    >
      <span
        className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${
          on ? "translate-x-5" : "translate-x-0.5"
        }`}
      />
    </span>
  );
}

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(
      `script[data-src="${src}"]`,
    ) as HTMLScriptElement | null;
    if (existing) {
      if (existing.dataset.loaded === "1") return resolve();
      existing.addEventListener("load", () => resolve());
      existing.addEventListener("error", () => reject(new Error("load failed")));
      return;
    }
    const s = document.createElement("script");
    s.src = src;
    s.async = true;
    s.dataset.src = src;
    s.addEventListener("load", () => {
      s.dataset.loaded = "1";
      resolve();
    });
    s.addEventListener("error", () => reject(new Error("load failed")));
    document.head.appendChild(s);
  });
}
