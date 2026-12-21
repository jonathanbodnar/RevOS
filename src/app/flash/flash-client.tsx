"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatMoneyCents, parseMoneyInputToCents } from "@/lib/format";
import { formatDay } from "@/lib/call-center/time";
import {
  CLOSE_TONE_CLASS,
  FLASH_METHOD_LABEL,
  FLASH_METHODS,
  FLASH_METHOD_HINT,
  FLASH_STATUS_HELP,
  FLASH_STATUS_LABEL,
  FLASH_STATUSES,
  closeTone,
  consultName,
  flashTotals,
  formatRatio,
  rmrStartDay,
  submitProblems,
  timeLabel,
  type FlashMethod,
  type FlashStatus,
} from "@/lib/flash/report";
import type { FlashRowView } from "@/lib/flash/server";
import { trackSchedule } from "@/components/schedule/track";

type Row = FlashRowView & { amountText: string };
type SaveState = "idle" | "pending" | "saving" | "saved" | "error";

const AUTOSAVE_MS = 1200;
const RETRY_MS = 8000;

function toRow(r: FlashRowView): Row {
  return { ...r, amountText: r.downPaymentCents === null ? "" : (r.downPaymentCents / 100).toFixed(2) };
}

/** A browser-made row id (UUID where available; plain http on a LAN has no crypto.randomUUID). */
function newId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

const STATUS_ON: Record<FlashStatus, string> = {
  sold: "bg-emerald-600 border-emerald-600 text-white",
  not_sold: "bg-neutral-800 border-neutral-800 text-white",
  nq: "bg-amber-500 border-amber-500 text-white",
  push: "bg-sky-600 border-sky-600 text-white",
};

export function FlashClient(props: {
  clinics: { id: string; name: string }[];
  clinicId: string;
  day: string;
  today: string;
  minDay: string | null;
  implementorName: string;
  signerName: string;
  submittedLabel: string | null;
  locked: boolean;
  rows: FlashRowView[];
  suggestions: FlashRowView[];
  /** null = the saved notes couldn't be read; they're left alone. */
  notes: string | null;
  /** Who the team schedule has at this clinic that day (RevOS 2.0). */
  onDuty?: string[];
  /**
   * Where the form saves and how it moves between days and clinics. The
   * implementor's public link (/f/<token>) sets these; the signed-in /flash
   * uses the defaults.
   */
  api?: { report: string; submit: string; events: string; page: string; print: boolean };
}) {
  const { clinicId, day, today, locked } = props;
  const api = props.api ?? {
    report: `/api/flash/${clinicId}/report`,
    submit: `/api/flash/${clinicId}/report/submit`,
    events: "/api/flash/events",
    page: "/flash",
    print: true,
  };
  const router = useRouter();
  const [rows, setRows] = useState<Row[]>(() => props.rows.map(toRow));
  const [suggestions, setSuggestions] = useState<FlashRowView[]>(props.suggestions);
  const [notes, setNotes] = useState(props.notes ?? "");
  const notesReadable = props.notes !== null;
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [submittedLabel, setSubmittedLabel] = useState(props.submittedLabel);
  const [submitting, setSubmitting] = useState(false);
  const [problems, setProblems] = useState<string[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);

  const latest = useRef({ rows, notes });
  latest.current = { rows, notes };
  const dirty = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlight = useRef<Promise<boolean> | null>(null);
  // What the page opened with: no autosave until something differs (also
  // keeps React's double-run of effects in development from saving).
  const initial = useRef({ rows, notes });
  const reported = useRef(new Set<string>());

  const track = useCallback(
    (event: Record<string, unknown>) => {
      void fetch(api.events, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...event, clinicId, day }),
        keepalive: true,
      }).catch(() => {});
    },
    [clinicId, day, api.events],
  );

  /** Errors are reported once per kind per page load, so a flaky connection doesn't flood the log. */
  const trackError = useCallback(
    (reason: string, status?: number) => {
      if (reported.current.has(reason)) return;
      reported.current.add(reason);
      track({ action: "ui.flash.error", reason, ...(status ? { status } : {}) });
    },
    [track],
  );

  const payload = () => ({
    day,
    rows: latest.current.rows.map((r) => ({
      id: r.id,
      leadId: r.leadId,
      customerId: r.customerId,
      firstName: r.firstName,
      lastInitial: r.lastInitial,
      time: r.time || null,
      status: r.status,
      downPaymentCents: parseMoneyInputToCents(r.amountText),
      downPaymentDay: r.downPaymentDay || null,
      method: r.method,
      methodOther: r.methodOther,
      rpaFiled: r.rpaFiled,
    })),
    notes: notesReadable ? latest.current.notes : null,
  });

  const flush = useCallback(async (): Promise<boolean> => {
    if (timer.current) clearTimeout(timer.current);
    if (inFlight.current) await inFlight.current;
    if (!dirty.current) return true;
    dirty.current = false;
    const run = (async () => {
      setSaveState("saving");
      try {
        const res = await fetch(props.api ? `${api.report}?clinic=${encodeURIComponent(clinicId)}` : api.report, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload()),
        });
        if (!res.ok) {
          const d = (await res.json().catch(() => ({}))) as { error?: string };
          dirty.current = true;
          setSaveState("error");
          setSaveError(d.error || "Couldn't save. Trying again…");
          trackError(res.status === 409 ? "locked" : "save_failed", res.status);
          return false;
        }
        setSaveError(null);
        setSaveState(dirty.current ? "pending" : "saved");
        return true;
      } catch {
        dirty.current = true;
        setSaveState("error");
        setSaveError("No connection. Your changes will save when it's back.");
        trackError("network");
        return false;
      }
    })();
    inFlight.current = run;
    const ok = await run;
    inFlight.current = null;
    if (dirty.current) timer.current = setTimeout(() => void flush(), ok ? AUTOSAVE_MS : RETRY_MS);
    return ok;
    // payload() reads refs; clinicId and day are fixed for this page (it's keyed on them).
  }, [clinicId, trackError, api.report, props.api]);

  // Autosave a moment after each change.
  useEffect(() => {
    if (locked || (rows === initial.current.rows && notes === initial.current.notes)) return;
    dirty.current = true;
    setSaveState((s) => (s === "saving" ? s : "pending"));
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void flush(), AUTOSAVE_MS);
  }, [rows, notes, locked, flush]);

  // Warn before leaving with unsaved changes.
  useEffect(() => {
    const onLeave = (e: BeforeUnloadEvent) => {
      if (dirty.current || inFlight.current) e.preventDefault();
    };
    window.addEventListener("beforeunload", onLeave);
    return () => window.removeEventListener("beforeunload", onLeave);
  }, []);

  async function go(next: { clinic?: string; day?: string }) {
    if (!(await flush()) && !window.confirm("Your last changes haven't saved yet. Leave anyway?")) return;
    const p = new URLSearchParams({ clinic: next.clinic ?? clinicId, day: next.day ?? day });
    router.push(`${api.page}?${p.toString()}`);
  }

  const update = (id: string, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)));

  function setStatus(r: Row, status: FlashStatus) {
    const next = r.status === status ? null : status;
    const patch: Partial<Row> = { status: next };
    if (next === "sold") {
      // Fill in what RevOS already knows; the date defaults to the report's day.
      if (!r.amountText && r.revos) patch.amountText = (r.revos.downPaymentCents / 100).toFixed(2);
      if (!r.method && r.revos) patch.method = "revos";
      if (!r.downPaymentDay) patch.downPaymentDay = day;
    }
    update(r.id, patch);
    track({ action: "ui.flash.set_status", status: next, fromCallCenter: r.fromCallCenter, paidInRevos: !!r.revos });
  }

  function addConsult() {
    const id = newId();
    setRows((rs) => [
      ...rs,
      toRow({
        id,
        leadId: null,
        customerId: null,
        firstName: "",
        lastInitial: "",
        time: null,
        status: null,
        downPaymentCents: null,
        downPaymentDay: null,
        method: null,
        methodOther: null,
        rpaFiled: false,
        fromCallCenter: false,
        revos: null,
        prefilledPayment: false,
      }),
    ]);
    setFocusId(id);
    track({ action: "ui.flash.add_consult", source: "walk_in" });
  }

  function addSuggestion(s: FlashRowView) {
    setSuggestions((ss) => ss.filter((x) => x.id !== s.id));
    setRows((rs) => {
      const at = rs.findIndex((r) => (r.time ?? "99") > (s.time ?? "99"));
      const copy = [...rs];
      copy.splice(at === -1 ? copy.length : at, 0, toRow(s));
      return copy;
    });
    track({ action: "ui.flash.add_consult", source: "booked" });
  }

  function remove(r: Row) {
    const hasData = !!r.status || !!r.amountText || r.rpaFiled;
    if (hasData && !window.confirm(`Remove ${consultName(r)} from this report?`)) return;
    setRows((rs) => rs.filter((x) => x.id !== r.id));
    // A booked consult goes back to the suggestions, so it can be added again.
    if (r.fromCallCenter) {
      const { amountText: _drop, ...view } = r;
      void _drop;
      setSuggestions((ss) => [...ss, { ...view, status: null }]);
    }
    track({ action: "ui.flash.remove_consult", fromCallCenter: r.fromCallCenter, hadResult: !!r.status });
  }

  const totals = useMemo(
    () =>
      flashTotals(
        rows.map((r) => ({ status: r.status, downPaymentCents: parseMoneyInputToCents(r.amountText), method: r.method, rpaFiled: r.rpaFiled })),
      ),
    [rows],
  );
  const tone = closeTone(totals.closeRatio);

  async function submit() {
    setMessage(null);
    const found = submitProblems(
      rows.map((r) => ({
        firstName: r.firstName,
        lastInitial: r.lastInitial,
        status: r.status,
        downPaymentCents: parseMoneyInputToCents(r.amountText),
        method: r.method,
        methodOther: r.methodOther,
      })),
    );
    setProblems(found);
    if (found.length) {
      trackError("submit_blocked");
      return;
    }
    if (
      totals.open > 0 &&
      !window.confirm(
        `${totals.open} consult${totals.open === 1 ? " has" : "s have"} no result yet and won't count. Submit anyway?`,
      )
    ) {
      return;
    }
    if (timer.current) clearTimeout(timer.current);
    if (inFlight.current) await inFlight.current;
    setSubmitting(true);
    const wasDirty = dirty.current;
    dirty.current = false;
    try {
      const res = await fetch(props.api ? `${api.submit}?clinic=${encodeURIComponent(clinicId)}` : api.submit, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload()),
      });
      const d = (await res.json().catch(() => ({}))) as {
        error?: string;
        problems?: string[];
        submittedLabel?: string;
        leadsUpdated?: number;
        slack?: string;
      };
      if (!res.ok) {
        dirty.current = wasDirty;
        if (d.problems?.length) setProblems(d.problems);
        else setSaveError(d.error || "Couldn't submit. Try again.");
        trackError(res.status === 409 ? "locked" : "submit_failed", res.status);
        return;
      }
      setSubmittedLabel(d.submittedLabel ?? null);
      setSaveState("saved");
      setSaveError(null);
      const parts = ["Report submitted."];
      if (d.leadsUpdated) parts.push(`The call center now sees ${d.leadsUpdated} result${d.leadsUpdated === 1 ? "" : "s"}.`);
      if (d.slack === "sent") parts.push("Posted to Slack.");
      setMessage(parts.join(" "));
    } catch {
      dirty.current = wasDirty;
      setSaveError("No connection. The report wasn't submitted.");
      trackError("network");
    } finally {
      setSubmitting(false);
    }
  }

  const saveLabel =
    locked
      ? "Locked"
      : saveState === "saving"
        ? "Saving…"
        : saveState === "pending"
          ? "Unsaved changes"
          : saveState === "error"
            ? (saveError ?? "Not saved")
            : saveState === "saved"
              ? "All changes saved"
              : rows.length
                ? "Saves as you go"
                : "";

  return (
    <div className="space-y-5">
      {/* Header: the paper's Name / Clinic / Date */}
      <section className="card grid gap-4 p-4 sm:grid-cols-3 sm:p-5">
        <div>
          <div className="label">Name</div>
          <div className="flex min-h-12 items-center text-base font-medium text-ink">{props.implementorName}</div>
        </div>
        <div>
          <label className="label" htmlFor="flash-clinic">
            Clinic
          </label>
          {props.clinics.length > 1 ? (
            <select
              id="flash-clinic"
              className="input h-12 text-base"
              value={clinicId}
              onChange={(e) => void go({ clinic: e.target.value })}
            >
              {props.clinics.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          ) : (
            <div id="flash-clinic" className="flex min-h-12 items-center text-base font-medium text-ink">
              {props.clinics[0]?.name}
            </div>
          )}
        </div>
        <div>
          <label className="label" htmlFor="flash-day">
            Date
          </label>
          <div className="flex gap-2">
            <input
              id="flash-day"
              type="date"
              className="input h-12 min-w-0 flex-1 text-base"
              value={day}
              max={today}
              min={props.minDay ?? undefined}
              onChange={(e) => {
                const v = e.target.value;
                if (/^\d{4}-\d{2}-\d{2}$/.test(v) && v !== day && v <= today && (!props.minDay || v >= props.minDay)) void go({ day: v });
              }}
            />
            {day !== today && (
              <button type="button" className="btn-secondary h-12 shrink-0" onClick={() => void go({ day: today })}>
                Today
              </button>
            )}
          </div>
        </div>
      </section>

      <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-ink-muted">
        <span>
          {props.onDuty && props.onDuty.length
            ? `On the schedule here: ${props.onDuty.join(", ")}`
            : "Nobody is on the team schedule here this day."}
        </span>
        {api.print && (
          <a
            href={`/flash/print?clinic=${encodeURIComponent(clinicId)}&day=${day}`}
            target="_blank"
            rel="noopener"
            className="btn-link"
            onClick={() => trackSchedule("ui.flash.print_open", { target: clinicId, detail: day })}
          >
            Print this sheet
          </a>
        )}
      </div>

      {submittedLabel && (
        <div
          className={`rounded-2xl border px-4 py-3 text-sm ${locked ? "border-line bg-surface-alt text-ink-muted" : "border-emerald-200 bg-emerald-50 text-emerald-900"}`}
        >
          {locked
            ? `Submitted ${submittedLabel}. It can't be changed now; ask a RevOS admin if something is wrong.`
            : `Submitted at ${submittedLabel}. You can still correct it today; press Submit again when you do.`}
        </div>
      )}
      {message && <div className="rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">{message}</div>}

      {/* Consults */}
      <section className="space-y-3">
        <div className="flex items-end justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-ink">Consults</h2>
            <p className="text-sm text-ink-muted">{formatDay(day)}. Tap a result for each one.</p>
          </div>
          {!locked && (
            <button type="button" className="btn-secondary h-12 shrink-0 !px-5 text-base" onClick={addConsult}>
              + Add a consult
            </button>
          )}
        </div>

        {rows.length === 0 && (
          <div className="card-pad text-base text-ink-muted">
            No consults booked through the call center for this day. Add each consult you ran.
          </div>
        )}

        {rows.map((r, i) => (
          <ConsultCard
            key={r.id}
            row={r}
            index={i}
            day={day}
            disabled={locked}
            autoFocus={focusId === r.id}
            onChange={(patch) => update(r.id, patch)}
            onStatus={(s) => setStatus(r, s)}
            onMethod={(m) => {
              update(r.id, { method: m, methodOther: m === "other" ? r.methodOther : null });
              track({ action: "ui.flash.set_method", method: m, prefilled: r.prefilledPayment });
            }}
            onRpa={() => {
              update(r.id, { rpaFiled: !r.rpaFiled });
              track({ action: "ui.flash.rpa_toggle", checked: !r.rpaFiled });
            }}
            onRemove={() => remove(r)}
          />
        ))}

        {!locked && suggestions.length > 0 && (
          <div className="card space-y-2 p-4">
            <div className="text-sm font-medium text-ink">Also booked for this day</div>
            <div className="flex flex-wrap gap-2">
              {suggestions.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  className="btn-secondary h-11"
                  onClick={() => addSuggestion(s)}
                >
                  + {consultName(s)}
                  {s.time ? ` · ${timeLabel(s.time)}` : ""}
                </button>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* Totals */}
      <section className="card space-y-4 p-4 sm:p-5">
        <h2 className="text-lg font-semibold text-ink">Totals</h2>
        <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
          <Tile label="Consults" value={totals.consults} />
          <Tile label="Sold" value={totals.sold} />
          <Tile label="Not sold" value={totals.notSold} />
          <Tile label="NQ" value={totals.nq} />
          <Tile label="Push" value={totals.push} />
          <div className={`rounded-xl border px-3 py-2 ${CLOSE_TONE_CLASS[tone]}`}>
            <div className="text-2xl font-semibold tabular-nums">{formatRatio(totals.closeRatio)}</div>
            <div className="text-[11px] font-medium uppercase tracking-wider">Close ratio</div>
          </div>
        </div>
        <p className="text-sm text-ink-muted">
          Close ratio = sold ÷ consults. The goal is 75%+. 50% or less is a problem.
          {totals.open > 0 && ` ${totals.open} consult${totals.open === 1 ? " has" : "s have"} no result yet.`}
        </p>
        {totals.sold > 0 && (
          <div className="text-sm text-ink">
            <span className="font-medium">Down payments: {formatMoneyCents(totals.downPaymentCents)}</span>
            <span className="text-ink-muted">
              {" "}
              (
              {FLASH_METHODS.filter((m) => totals.byMethod[m] > 0)
                .map((m) => `${FLASH_METHOD_LABEL[m]} ${formatMoneyCents(totals.byMethod[m])}`)
                .join(" · ") || "no amounts yet"}
              )
            </span>
          </div>
        )}
        <p className="text-xs text-ink-subtle">
          RMR is always $250 a month, on a card in RevOS. It starts 30 days after the down payment.
        </p>
      </section>

      {/* Notes */}
      <section className="card space-y-2 p-4 sm:p-5">
        <label htmlFor="flash-notes" className="text-lg font-semibold text-ink">
          Notes
        </label>
        <p className="text-sm text-ink-muted">
          Takeaways, action items, and flags for managers, the clinic or accounting. These stay in RevOS; they aren&apos;t posted to Slack.
        </p>
        {notesReadable ? (
          <textarea
            id="flash-notes"
            className="input min-h-36 text-base"
            value={notes}
            maxLength={5000}
            disabled={locked}
            onChange={(e) => setNotes(e.target.value)}
          />
        ) : (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
            The saved notes can&apos;t be read right now. They&apos;re kept as they are; ask a RevOS admin.
          </div>
        )}
      </section>

      {problems.length > 0 && (
        <div className="rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          <div className="font-medium">Before you submit:</div>
          <ul className="mt-1 list-disc pl-5">
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Sticky bar: save state and Submit */}
      {!locked && (
        <div className="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-white/95 pb-[env(safe-area-inset-bottom)] backdrop-blur">
          <div className="mx-auto flex max-w-4xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
            <div className="min-w-0">
              <div className={`truncate text-sm ${saveState === "error" ? "text-red-700" : "text-ink-muted"}`} aria-live="polite">
                {saveLabel}
              </div>
              <div className="hidden truncate text-xs text-ink-subtle sm:block">Submitting signs this report as {props.signerName}.</div>
            </div>
            <button
              type="button"
              className="btn-primary h-12 shrink-0 !px-6 text-base"
              disabled={submitting || saveState === "saving"}
              onClick={() => void submit()}
            >
              {submitting ? "Submitting…" : submittedLabel ? "Submit again" : "Submit report"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function Tile({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-xl border border-line bg-white px-3 py-2">
      <div className="text-2xl font-semibold tabular-nums text-ink">{value}</div>
      <div className="text-[11px] font-medium uppercase tracking-wider text-ink-subtle">{label}</div>
    </div>
  );
}

function ConsultCard({
  row: r,
  index,
  day,
  disabled,
  autoFocus,
  onChange,
  onStatus,
  onMethod,
  onRpa,
  onRemove,
}: {
  row: Row;
  index: number;
  day: string;
  disabled: boolean;
  autoFocus: boolean;
  onChange: (patch: Partial<Row>) => void;
  onStatus: (s: FlashStatus) => void;
  onMethod: (m: FlashMethod) => void;
  onRpa: () => void;
  onRemove: () => void;
}) {
  const n = index + 1;
  const sold = r.status === "sold";
  const dpDay = r.downPaymentDay || day;
  return (
    <div className="card space-y-4 p-4 sm:p-5">
      <div className="grid grid-cols-[minmax(0,1fr)_5rem] items-end gap-3 sm:grid-cols-[minmax(0,1fr)_5rem_9rem_3rem]">
        <div>
          <label className="label" htmlFor={`fn-${r.id}`}>
            First name
          </label>
          <input
            id={`fn-${r.id}`}
            className="input h-12 text-base"
            value={r.firstName}
            autoComplete="off"
            autoCapitalize="words"
            autoFocus={autoFocus}
            maxLength={40}
            disabled={disabled}
            onChange={(e) => onChange({ firstName: e.target.value })}
          />
        </div>
        <div>
          <label className="label" htmlFor={`li-${r.id}`}>
            Last initial
          </label>
          <input
            id={`li-${r.id}`}
            className="input h-12 text-center text-base uppercase"
            value={r.lastInitial}
            autoComplete="off"
            maxLength={1}
            disabled={disabled}
            onChange={(e) => onChange({ lastInitial: e.target.value.toUpperCase() })}
          />
        </div>
        <div>
          <label className="label" htmlFor={`tm-${r.id}`}>
            Time
          </label>
          <input
            id={`tm-${r.id}`}
            type="time"
            className="input h-12 text-base"
            value={r.time ?? ""}
            disabled={disabled}
            onChange={(e) => onChange({ time: e.target.value || null })}
          />
        </div>
        {!disabled ? (
          <button
            type="button"
            className="h-12 rounded-xl border border-line bg-white text-lg text-ink-muted hover:bg-surface-alt"
            aria-label={`Remove consult ${n}`}
            title="Remove"
            onClick={onRemove}
          >
            ×
          </button>
        ) : (
          <span />
        )}
      </div>

      {(r.fromCallCenter || r.revos) && (
        <div className="flex flex-wrap gap-2">
          {r.fromCallCenter && <span className="badge-slate">Booked by the call center</span>}
          {r.revos && <span className="badge-green">Paid {formatMoneyCents(r.revos.chargedCents)} in RevOS this day</span>}
        </div>
      )}

      <div role="radiogroup" aria-label={`Result for consult ${n}`} className="grid grid-cols-4 gap-2">
        {FLASH_STATUSES.map((s) => {
          const on = r.status === s;
          return (
            <button
              key={s}
              type="button"
              role="radio"
              aria-checked={on}
              title={FLASH_STATUS_HELP[s]}
              disabled={disabled}
              className={`h-12 rounded-xl border px-1 text-sm font-semibold transition-colors disabled:opacity-60 ${
                on ? STATUS_ON[s] : "border-line bg-white text-ink hover:bg-surface-alt"
              }`}
              onClick={() => onStatus(s)}
            >
              {FLASH_STATUS_LABEL[s]}
            </button>
          );
        })}
      </div>

      {sold && (
        <div className="space-y-4 rounded-xl bg-surface-base p-3 sm:p-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="label" htmlFor={`dp-${r.id}`}>
                Down payment
              </label>
              <div className="relative">
                <span className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-base text-ink-muted">$</span>
                <input
                  id={`dp-${r.id}`}
                  className="input h-12 pl-7 text-base"
                  inputMode="decimal"
                  placeholder="0.00"
                  value={r.amountText}
                  disabled={disabled}
                  onChange={(e) => onChange({ amountText: e.target.value.replace(/[^\d.,]/g, "") })}
                />
              </div>
              {r.revos && (
                <p className="help-text">
                  RevOS charged {formatMoneyCents(r.revos.chargedCents)} this day: {formatMoneyCents(r.revos.downPaymentCents)} plus the card fee.
                </p>
              )}
            </div>
            <div>
              <label className="label" htmlFor={`dd-${r.id}`}>
                Down payment date
              </label>
              <input
                id={`dd-${r.id}`}
                type="date"
                className="input h-12 text-base"
                value={r.downPaymentDay ?? ""}
                disabled={disabled}
                onChange={(e) => onChange({ downPaymentDay: e.target.value || null })}
              />
            </div>
          </div>
          <div>
            <div className="label">Down payment paid with</div>
            <div role="radiogroup" aria-label={`Down payment method for consult ${n}`} className="grid grid-cols-4 gap-2 sm:grid-cols-8">
              {FLASH_METHODS.map((m) => {
                const on = r.method === m;
                return (
                  <button
                    key={m}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    disabled={disabled}
                    className={`h-12 rounded-xl border px-1 text-sm font-medium transition-colors disabled:opacity-60 ${
                      on ? "border-brand-900 bg-brand-900 text-white" : "border-line bg-white text-ink hover:bg-surface-alt"
                    }`}
                    onClick={() => onMethod(m)}
                  >
                    {FLASH_METHOD_LABEL[m]}
                  </button>
                );
              })}
            </div>
            {r.method && FLASH_METHOD_HINT[r.method] && (
              <p className="mt-1 text-xs text-ink-subtle">
                {FLASH_METHOD_LABEL[r.method]}: {FLASH_METHOD_HINT[r.method]}.
              </p>
            )}
            {r.method === "other" && (
              <input
                className="input mt-2 h-12 text-base"
                placeholder="What was it?"
                maxLength={60}
                value={r.methodOther ?? ""}
                disabled={disabled}
                aria-label="Other payment method"
                onChange={(e) => onChange({ methodOther: e.target.value })}
              />
            )}
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={r.rpaFiled}
            disabled={disabled}
            className={`flex h-12 w-full items-center gap-3 rounded-xl border px-4 text-base font-medium disabled:opacity-60 sm:w-auto ${
              r.rpaFiled ? "border-emerald-300 bg-emerald-50 text-emerald-900" : "border-line bg-white text-ink"
            }`}
            onClick={onRpa}
          >
            <span
              className={`grid h-6 w-6 place-items-center rounded-md border text-sm ${
                r.rpaFiled ? "border-emerald-600 bg-emerald-600 text-white" : "border-neutral-300 bg-white"
              }`}
              aria-hidden
            >
              {r.rpaFiled ? "✓" : ""}
            </span>
            Signed RPA filed
          </button>
          <p className="text-xs text-ink-subtle">
            RMR $250 a month on a card in RevOS, starting {formatDay(rmrStartDay(dpDay))}.
          </p>
        </div>
      )}
    </div>
  );
}
