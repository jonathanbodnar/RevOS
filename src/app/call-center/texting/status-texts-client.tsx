"use client";

import { useState } from "react";
import {
  DEFAULT_DESK_TEXTS,
  DEFAULT_REASONS,
  DESK_TEXT_LABEL,
  DESK_TEXT_VARIABLES,
  DESK_VARIABLES,
  EDITABLE_REASON_OUTCOMES,
  REASON_PROMPT,
  STATUS_TEXT_HELP,
  STATUS_TEXT_KEY,
  STATUS_TEXT_LABEL,
  STATUS_TEXT_OUTCOMES,
  previewDeskText,
  type DeskTextKey,
  type DeskTextSettings,
  type EditableReasonOutcome,
  type StatusTextOutcome,
} from "@/lib/texting/desk-texts";
import { NQ_REASONS } from "@/lib/call-center/stages";

/** Desk texts that aren't a status's: the reminders and the answers to their YES. */
const OTHER_KEYS: DeskTextKey[] = ["appt_d2", "appt_d1", "appt_d0", "appt_missed", "confirm_reply"];

type SaveBody =
  | { action: "template"; key: DeskTextKey; body: string | null }
  | { action: "status"; status: StatusTextOutcome; on: boolean }
  | { action: "reasons"; outcome: EditableReasonOutcome; reasons: string[] | null };

/** Opening an editor, errors and cancelled edits: which text or setting, never wording. */
function track(action: "ui.texting.desk_text_open" | "ui.texting.error" | "ui.texting.dismiss", detail: string) {
  void fetch("/api/call-center/events", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, detail }),
    keepalive: true,
  }).catch(() => {});
}

async function save(body: SaveBody): Promise<DeskTextSettings> {
  const res = await fetch("/api/call-center/admin/desk-texts", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const json = (await res.json().catch(() => ({}))) as { data?: DeskTextSettings; error?: string; problems?: string[] };
  if (!res.ok) throw new Error(json.problems?.length ? json.problems.join(" ") : json.error || `Couldn't save (${res.status})`);
  return json.data!;
}

/**
 * Texting page → Status texts: which desk statuses send a text, every desk
 * text's wording (one for all clinics), and the reasons the desk offers.
 */
export function StatusTextsClient({ initial }: { initial: DeskTextSettings }) {
  const [s, setS] = useState(initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<DeskTextKey | null>(null);

  async function run(label: string, body: SaveBody) {
    setBusy(label);
    setError(null);
    try {
      setS(await save(body));
      return true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Couldn't save.";
      setError(msg);
      track("ui.texting.error", `desk_texts:${body.action}`);
      return false;
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-6">
      <section className="card-pad space-y-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900">Status texts</h2>
          <p className="text-sm text-slate-500">
            When a caller picks one of these on the desk, the person gets this text (if they agreed to that kind of text). One wording for every clinic:{" "}
            {"{{clinic}}"}, {"{{date}}"}, {"{{time}}"} and the rest are filled in for each text.
          </p>
        </div>
        {error && <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">{error}</div>}
        <div className="divide-y divide-slate-100 border-y border-slate-100">
          {STATUS_TEXT_OUTCOMES.map((o) => {
            const key = STATUS_TEXT_KEY[o];
            return (
              <div key={o} className="py-3">
                <div className="flex flex-wrap items-center gap-3">
                  <label className="flex items-center gap-2 text-sm font-medium text-slate-900 min-w-[13rem]">
                    <input
                      type="checkbox"
                      checked={s.statusOn[o]}
                      disabled={!!busy}
                      onChange={(e) => void run(`status:${o}`, { action: "status", status: o, on: e.target.checked })}
                    />
                    {STATUS_TEXT_LABEL[o]}
                  </label>
                  <span className="text-xs text-slate-500 flex-1">{STATUS_TEXT_HELP[o]}</span>
                  <button
                    className="text-sm text-indigo-600 underline"
                    onClick={() => {
                      setOpen(open === key ? null : key);
                      if (open !== key) track("ui.texting.desk_text_open", key);
                    }}
                  >
                    {open === key ? "Close" : s.custom[key] ? "Edit text (changed)" : "Edit text"}
                  </button>
                </div>
                {!s.statusOn[o] && open !== key && <p className="text-xs text-slate-400 mt-1">Off: this status sends nothing.</p>}
                {open === key && <TextEditor k={key} saved={s.templates[key]} busy={busy} onSave={(body) => run(`template:${key}`, { action: "template", key, body })} onClose={() => setOpen(null)} />}
              </div>
            );
          })}
        </div>
      </section>

      <section className="card-pad space-y-3">
        <div>
          <h2 className="text-base font-semibold text-slate-900">Reminders and replies</h2>
          <p className="text-sm text-slate-500">
            Sent on their own: the reminders before an appointment (timing per clinic in Admin → Flows), the text when the morning-of call doesn&apos;t
            reach them, and the answer to their YES.
          </p>
        </div>
        <div className="divide-y divide-slate-100 border-y border-slate-100">
          {OTHER_KEYS.map((key) => (
            <div key={key} className="py-3">
              <div className="flex items-center gap-3">
                <span className="text-sm font-medium text-slate-900 flex-1">{DESK_TEXT_LABEL[key]}</span>
                <button
                  className="text-sm text-indigo-600 underline"
                  onClick={() => {
                    setOpen(open === key ? null : key);
                    if (open !== key) track("ui.texting.desk_text_open", key);
                  }}
                >
                  {open === key ? "Close" : s.custom[key] ? "Edit text (changed)" : "Edit text"}
                </button>
              </div>
              {open === key && <TextEditor k={key} saved={s.templates[key]} busy={busy} onSave={(body) => run(`template:${key}`, { action: "template", key, body })} onClose={() => setOpen(null)} />}
            </div>
          ))}
        </div>
      </section>

      <section className="card-pad space-y-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900">Reasons</h2>
          <p className="text-sm text-slate-500">After these statuses the desk asks why, with a Skip button. One reason per line.</p>
        </div>
        <div>
          <div className="text-sm font-medium text-slate-900">{REASON_PROMPT.dnq}</div>
          <p className="text-xs text-slate-500">{NQ_REASONS.join(", ")}. These match the clinics&apos; sheets, so they can&apos;t be changed here.</p>
        </div>
        {EDITABLE_REASON_OUTCOMES.map((o) => (
          <ReasonEditor key={o} outcome={o} saved={s.reasons[o]} busy={busy} onSave={(reasons) => run(`reasons:${o}`, { action: "reasons", outcome: o, reasons })} />
        ))}
      </section>
    </div>
  );
}

function TextEditor(props: { k: DeskTextKey; saved: string; busy: string | null; onSave: (body: string | null) => Promise<boolean>; onClose: () => void }) {
  const [body, setBody] = useState(props.saved);
  const preview = previewDeskText(props.k, body);
  const isDefault = body.trim() === DEFAULT_DESK_TEXTS[props.k];
  return (
    <div className="mt-3 space-y-2 rounded-lg border border-slate-200 bg-slate-50/60 p-3">
      <textarea className="input font-mono text-xs" rows={4} value={body} onChange={(e) => setBody(e.target.value)} />
      <div className="text-xs text-slate-500">
        You can use:{" "}
        {DESK_TEXT_VARIABLES[props.k].map((v) => (
          <span key={v} className="mr-2" title={DESK_VARIABLES[v]}>
            <code>{`{{${v}}}`}</code>
          </span>
        ))}
      </div>
      <div className="rounded border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800">
        <div className="text-[10px] uppercase tracking-wider text-slate-400 mb-1">Preview ({preview.length} characters)</div>
        {preview.text}
      </div>
      {preview.problems.length > 0 && (
        <ul className="list-disc pl-5 text-xs text-red-700">
          {preview.problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-2">
        <button
          className="btn-primary"
          disabled={!!props.busy || preview.problems.length > 0 || body.trim() === props.saved}
          onClick={() => void props.onSave(body).then((ok) => ok && props.onClose())}
        >
          {props.busy === `template:${props.k}` ? "Saving..." : "Save for every clinic"}
        </button>
        {!isDefault && (
          <button className="btn-secondary" disabled={!!props.busy} onClick={() => setBody(DEFAULT_DESK_TEXTS[props.k])}>
            Use the default
          </button>
        )}
        <button
          className="btn-ghost"
          onClick={() => {
            if (body.trim() !== props.saved) track("ui.texting.dismiss", `desk_text:${props.k}`);
            props.onClose();
          }}
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

function ReasonEditor(props: { outcome: EditableReasonOutcome; saved: string[]; busy: string | null; onSave: (reasons: string[] | null) => Promise<boolean> }) {
  const [text, setText] = useState(props.saved.join("\n"));
  const list = text.split("\n").map((r) => r.trim()).filter(Boolean);
  const changed = list.join("\n") !== props.saved.join("\n");
  const isDefault = list.join("\n") === DEFAULT_REASONS[props.outcome].join("\n");
  return (
    <div className="space-y-2">
      <div className="text-sm font-medium text-slate-900">{REASON_PROMPT[props.outcome]}</div>
      <textarea className="input text-sm" rows={Math.max(4, list.length + 1)} value={text} onChange={(e) => setText(e.target.value)} />
      <div className="flex flex-wrap gap-2">
        <button className="btn-primary" disabled={!!props.busy || !changed} onClick={() => void props.onSave(list)}>
          {props.busy === `reasons:${props.outcome}` ? "Saving..." : "Save"}
        </button>
        {!isDefault && (
          <button className="btn-secondary" disabled={!!props.busy} onClick={() => setText(DEFAULT_REASONS[props.outcome].join("\n"))}>
            Use the defaults
          </button>
        )}
      </div>
    </div>
  );
}
