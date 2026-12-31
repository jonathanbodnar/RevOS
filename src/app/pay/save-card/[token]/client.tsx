"use client";

import { useEffect, useRef, useState } from "react";
import { trackPublic, type PayFailReason } from "@/components/public/track";
import { ACCOUNT_DISCLOSURE_BODY, ACCOUNT_DISCLOSURE_VERSION, PRIVACY_PATH, TERMS_PATH } from "@/lib/sms-program";
import { RECURRING_AUTH_VERSION, recurringAuthDigest, type RecurringPlanKind } from "@/lib/recurring-auth";
import { RecurringAuthBox, RecurringAuthGate } from "@/components/public/recurring-auth-box";

interface FortisElementsSDK {
  create(params: {
    container: HTMLElement | string;
    environment?: "sandbox" | "production";
    showReceipt?: boolean;
    showSubmitButton?: boolean;
    hideAmount?: boolean;
    [key: string]: unknown;
  }): void;
  on(event: string, cb: (payload: unknown) => void): void;
  submit(): void;
}

export function SaveCardClient({
  token,
  sessionId,
  phoneLast4,
  recurringAuth = null,
}: {
  token: string;
  /** The checkout session's id (telemetry only, never the token). */
  sessionId: string;
  /** The last 4 of the mobile number on file, when there is one: the account-texts box is for that number. */
  phoneLast4: string | null;
  /** The recurring-billing box for the patient's current plan, when they have one. */
  recurringAuth?: { text: string; plan: RecurringPlanKind } | null;
}) {
  const [status, setStatus] = useState<
    "loading" | "ready" | "saving" | "done" | "error" | "sdk-missing"
  >("loading");
  const [error, setError] = useState<string | null>(null);
  const mountRef = useRef<HTMLDivElement | null>(null);
  const elementsRef = useRef<FortisElementsSDK | null>(null);
  // The optional "text me about my plan" box; read when the card is submitted.
  const [accountTexts, setAccountTexts] = useState(false);
  const textsRef = useRef(false);
  textsRef.current = accountTexts;
  // The recurring-billing box (required when the patient has a plan). After
  // a refusal because the plan moved on (a payment settled since the page
  // opened), it shows the wording the server checks now.
  const [authNow, setAuthNow] = useState<{ text: string; version: string; plan: RecurringPlanKind } | null>(
    recurringAuth ? { ...recurringAuth, version: RECURRING_AUTH_VERSION } : null,
  );
  const authValueRef = useRef(authNow);
  authValueRef.current = authNow;
  const [authChecked, setAuthChecked] = useState(false);
  const authRef = useRef(false);
  authRef.current = authChecked;
  useEffect(() => {
    setAuthChecked(false);
  }, [authNow?.text]);
  // One view of the box per page view.
  const authSeen = useRef(false);
  useEffect(() => {
    if (!authNow || authSeen.current) return;
    authSeen.current = true;
    trackPublic({ action: "ui.pay.recurring_auth.view", session: sessionId, mode: "save_card", plan: authNow.plan });
  }, [authNow, sessionId]);
  // A card refused for the box alone (nothing was saved) stays, to send again once ticked.
  const retryRef = useRef<(() => Promise<void>) | null>(null);
  const [resubmit, setResubmit] = useState(false);
  // The outcome of a save (a code, never the message shown).
  const result = (ok: boolean, reason?: PayFailReason, status?: number) =>
    trackPublic({ action: "ui.save_card.result", session: sessionId, ok, ...(reason ? { reason } : {}), ...(status ? { status } : {}) });
  const authFail = (message: string, status?: number) => {
    result(false, "recurring_auth", status);
    setStatus("ready");
    setError(message);
    setResubmit(true);
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/public/save-card/${token}/intention`, {
          method: "POST",
        });
        if (!res.ok) {
          const d = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(d.error || "Could not initialize form");
        }
        const intention = (await res.json()) as { clientToken: string };

        await loadScript(
          process.env.NEXT_PUBLIC_FORTIS_ELEMENTS_URL ||
            "https://js.fortis.tech/commercejs-v1.0.0.min.js",
        );
        if (cancelled) return;

        const Commerce = (window as Window & {
          Commerce?: { elements: new (token: string) => FortisElementsSDK };
        }).Commerce;
        if (!Commerce?.elements) {
          result(false, "sdk_missing");
          setStatus("sdk-missing");
          return;
        }

        const elements = new Commerce.elements(intention.clientToken);

        let submitted = false;
        const submitVault = async (
          tokenizeId: string,
          lastFour?: string,
          expDate?: string,
          nameHolder?: string,
        ) => {
          if (submitted) return;
          // Taken before the first wait, so a second tap or a second Fortis
          // event can't send the card twice.
          submitted = true;
          retryRef.current = () => submitVault(tokenizeId, lastFour, expDate, nameHolder);
          let recurringAuthClaim: { version: string; digest: string } | undefined;
          const auth = authValueRef.current;
          if (auth) {
            if (!authRef.current) {
              trackPublic({ action: "ui.pay.recurring_auth.blocked", session: sessionId, mode: "save_card", at: "submit" });
              authFail("Tick the box agreeing to the payments, then save your card again.");
              submitted = false;
              return;
            }
            try {
              // The version goes with the wording: the server's, after a refusal.
              recurringAuthClaim = { version: auth.version, digest: await recurringAuthDigest(auth.text) };
            } catch (e) {
              result(false, "recurring_auth");
              setStatus("error");
              setError(e instanceof Error ? e.message : "Couldn't confirm the payment terms.");
              submitted = false;
              return;
            }
          }
          setStatus("saving");
          trackPublic({ action: "ui.save_card.submit", session: sessionId });
          try {
            const saveRes = await fetch(`/api/public/save-card/${token}`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                tokenizeId,
                paymentMethod: "cc",
                lastFour,
                expMonth: expDate?.slice(0, 2),
                expYear: expDate?.slice(2),
                nameHolder,
                ...(recurringAuthClaim ? { recurringAuth: recurringAuthClaim } : {}),
                ...(textsRef.current ? { accountTexts: true, accountDisclosureVersion: ACCOUNT_DISCLOSURE_VERSION } : {}),
              }),
            });
            const body = (await saveRes.json().catch(() => ({}))) as {
              ok?: boolean;
              error?: string;
              code?: string;
              recurringAuth?: { text?: string; version?: string; plan?: RecurringPlanKind };
            };
            if (body.code === "recurring_auth") {
              // Nothing was saved: show the wording the server checks now, to tick again.
              trackPublic({ action: "ui.pay.recurring_auth.blocked", session: sessionId, mode: "save_card", at: "server" });
              const now = body.recurringAuth;
              if (now?.text && now.plan && now.version) setAuthNow({ text: now.text, version: now.version, plan: now.plan });
              authFail(body.error || "Please review the payment terms, tick the box and save your card again.", saveRes.status);
              submitted = false;
              return;
            }
            if (!saveRes.ok || !body.ok) {
              result(false, "server", saveRes.status);
              setStatus("error");
              setError(body.error || "Failed to save card.");
              submitted = false;
              return;
            }
            result(true);
            setResubmit(false);
            setStatus("done");
          } catch {
            result(false, "network");
            setStatus("error");
            setError("Network error. Please try again.");
            submitted = false;
          }
        };

        // Tokenization intentions fire `done` with
        // data.id = account_vault_id. Some SDK versions also emit
        // `tokenize_success` — treat both as the same success signal.
        elements.on("done", async (payload: unknown) => {
          // eslint-disable-next-line no-console
          console.info("[fortis] done", payload);
          const p = payload as {
            data?: {
              id?: string;
              last_four?: string;
              exp_date?: string;
              account_holder_name?: string;
              account?: { last_four?: string; exp_date?: string };
            };
          };
          const id = p.data?.id;
          if (!id) {
            result(false, "card_entry");
            setStatus("error");
            setError("Card not saved. Please try again.");
            return;
          }
          await submitVault(
            id,
            p.data?.last_four ?? p.data?.account?.last_four,
            p.data?.exp_date ?? p.data?.account?.exp_date,
            p.data?.account_holder_name,
          );
        });

        elements.on("tokenize_success", async (payload: unknown) => {
          // eslint-disable-next-line no-console
          console.info("[fortis] tokenize_success", payload);
          const p = (payload ?? {}) as {
            id?: string;
            last_four?: string;
            exp_date?: string;
            account_holder_name?: string;
          };
          if (!p.id) return;
          await submitVault(p.id, p.last_four, p.exp_date, p.account_holder_name);
        });

        elements.on("error", (payload: unknown) => {
          // eslint-disable-next-line no-console
          console.error("[fortis] error", payload);
          const p = (payload ?? {}) as { message?: string };
          result(false, "card_entry");
          setStatus("error");
          setError(p.message || "Card entry failed.");
        });

        if (mountRef.current) {
          elements.create({
            container: mountRef.current,
            environment:
              (process.env.NEXT_PUBLIC_FORTIS_ENVIRONMENT as
                | "sandbox"
                | "production") || "production",
            // Fortis ignores elements.submit() when this is false, so let
            // Fortis render its own button (playbook-compliant).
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
          result(false, "sdk_missing");
          setStatus("sdk-missing");
        } else {
          result(false, "init");
          setStatus("error");
          setError(msg);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token]);

  if (status === "done") {
    return (
      <div className="text-sm text-emerald-700 bg-emerald-50 border border-emerald-100 rounded-md p-3 text-center">
        Payment method saved. You can close this window.
      </div>
    );
  }
  if (status === "sdk-missing") {
    return (
      <div className="text-sm text-amber-800 bg-amber-50 border border-amber-100 rounded-md p-3">
        The secure payment form couldn't load. Please contact the clinic.
      </div>
    );
  }
  return (
    <div className="space-y-4">
      {status === "loading" && (
        <div className="text-sm text-slate-500 py-8 text-center">
          Loading secure form…
        </div>
      )}
      {error && (status === "error" || status === "ready") && (
        <div className="text-sm text-red-700 bg-red-50 border border-red-100 rounded-md p-3">
          {error}
        </div>
      )}
      {phoneLast4 && (status === "ready" || status === "error") && (
        <label className="flex items-start gap-2 text-xs text-slate-600">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={accountTexts}
            onChange={(e) => {
              setAccountTexts(e.target.checked);
              trackPublic({ action: "ui.save_card.texts_toggle", session: sessionId, checked: e.target.checked });
            }}
          />
          <span>
            Text me at the number ending in {phoneLast4}. {ACCOUNT_DISCLOSURE_BODY} See our{" "}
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
      {authNow && (status === "loading" || status === "ready" || status === "saving" || status === "error") && (
        <RecurringAuthBox
          text={authNow.text}
          sessionId={sessionId}
          mode="save_card"
          checked={authChecked}
          disabled={status === "saving"}
          onChange={setAuthChecked}
        />
      )}
      <div
        className={
          status === "ready" || status === "saving"
            ? "rounded-lg border border-slate-200 overflow-hidden"
            : "hidden"
        }
      >
        <RecurringAuthGate locked={!!authNow && !authChecked} sessionId={sessionId} mode="save_card">
          <div ref={mountRef} style={{ marginTop: -130 }} />
        </RecurringAuthGate>
      </div>
      {resubmit && status === "ready" && (
        <button
          type="button"
          className="btn-primary w-full disabled:opacity-50"
          disabled={!!authNow && !authChecked}
          onClick={() => {
            setError(null);
            trackPublic({ action: "ui.pay.recurring_auth.resubmit", session: sessionId, mode: "save_card" });
            void retryRef.current?.();
          }}
        >
          Save my card again
        </button>
      )}
      {status === "saving" && (
        <div className="text-sm text-slate-500 py-3 text-center">Saving…</div>
      )}
    </div>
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
