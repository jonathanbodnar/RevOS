"use client";

import { useState } from "react";
import { trackEvent } from "@/components/track";
import { DEFAULT_TEMPLATES, previewTemplate, TEMPLATE_LABEL, TEMPLATE_VARIABLES, VARIABLES, type TemplateKey } from "@/lib/flows/templates";

/**
 * Admin → Flows → Texts for every clinic: the flows' wording (welcome,
 * receipts, renewal reminder, card declined, card request, win-back) that
 * every clinic without its own sends. Each clinic can still change its own.
 */
export function FlowTextsClient(props: { keys: TemplateKey[]; templates: Record<TemplateKey, string>; custom: TemplateKey[] }) {
  const [templates, setTemplates] = useState(props.templates);
  const [custom, setCustom] = useState(new Set(props.custom));
  const [open, setOpen] = useState<TemplateKey | null>(null);
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function edit(k: TemplateKey) {
    if (open === k) return setOpen(null);
    setOpen(k);
    setBody(templates[k]);
    setError(null);
    trackEvent("ui.admin_flows.all_clinics_text_open", { detail: k });
  }

  async function save(k: TemplateKey, next: string | null) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/flows/templates", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key: k, body: next }) });
      const json = (await res.json().catch(() => ({}))) as { data?: { templates: Record<TemplateKey, string>; custom: TemplateKey[] }; error?: string };
      if (!res.ok || !json.data) throw new Error(json.error || `Couldn't save (${res.status})`);
      setTemplates(json.data.templates);
      setCustom(new Set(json.data.custom));
      setOpen(null);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Couldn't save.";
      setError(msg);
      trackEvent("ui.admin_flows.error", { detail: `all_clinics_text:${k}` });
    } finally {
      setBusy(false);
    }
  }

  const preview = open ? previewTemplate(open, body) : null;
  return (
    <section className="card-pad space-y-3">
      <div>
        <h2 className="text-base font-semibold text-slate-900">Texts for every clinic</h2>
        <p className="text-sm text-slate-500">
          What each flow text says at every clinic that hasn&apos;t changed its own (a clinic&apos;s settings can still change it for that clinic).
          Account texts go only while Account texts are on (Call center → Texting).
        </p>
      </div>
      <div className="divide-y divide-slate-100 border-y border-slate-100">
        {props.keys.map((k) => (
          <div key={k} className="py-3">
            <div className="flex items-center gap-3">
              <span className="text-sm font-medium text-slate-900 flex-1">
                {TEMPLATE_LABEL[k]} {custom.has(k) ? <span className="badge-indigo ml-1">Changed</span> : null}
              </span>
              <button className="text-sm text-indigo-600 underline" onClick={() => edit(k)}>
                {open === k ? "Close" : "Edit"}
              </button>
            </div>
            {open !== k && <p className="text-xs text-slate-500 mt-1">{templates[k]}</p>}
            {open === k && preview && (
              <div className="mt-3 space-y-2 rounded-lg border border-slate-200 bg-slate-50/60 p-3">
                <textarea className="input font-mono text-xs" rows={4} value={body} onChange={(e) => setBody(e.target.value)} />
                <div className="text-xs text-slate-500">
                  You can use:{" "}
                  {TEMPLATE_VARIABLES[k].map((v) => (
                    <span key={v} className="mr-2" title={VARIABLES[v]}>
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
                {error && <p className="text-xs text-red-700">{error}</p>}
                <div className="flex flex-wrap gap-2">
                  <button className="btn-primary" disabled={busy || preview.problems.length > 0 || body.trim() === templates[k]} onClick={() => void save(k, body)}>
                    {busy ? "Saving..." : "Save for every clinic"}
                  </button>
                  {body.trim() !== DEFAULT_TEMPLATES[k] && (
                    <button className="btn-secondary" disabled={busy} onClick={() => setBody(DEFAULT_TEMPLATES[k])}>
                      Use the built-in default
                    </button>
                  )}
                  <button
                    className="btn-ghost"
                    onClick={() => {
                      if (body.trim() !== templates[k]) trackEvent("ui.admin_flows.dismiss", { detail: `all_clinics_text:${k}` });
                      setOpen(null);
                    }}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
