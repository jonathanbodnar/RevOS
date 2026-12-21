"use client";

import { useState } from "react";
import { trackCallCenter } from "@/components/call-center/track";

type Kind = "implementors" | "callcenter";
type Last = { at: string; sent: boolean; why: string | null } | null;

const LABEL: Record<Kind, { title: string; when: string }> = {
  implementors: { title: "Implementors: daily flash consults", when: "6 PM Central" },
  callcenter: { title: "Call center: daily flash calls (and the morning report)", when: "7 PM Central" },
};

/**
 * Super admin: where the evening reports go in Slack. The RevOS bot posts to
 * each channel once it's invited (/invite @revos_alerts in the channel).
 */
export function SlackReportsCard(props: { channels: Record<Kind, string | null>; last: Record<Kind, Last> }) {
  const [values, setValues] = useState<Record<Kind, string>>({ implementors: props.channels.implementors ?? "", callcenter: props.channels.callcenter ?? "" });
  const [saved, setSaved] = useState(props.channels);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  async function call(label: string, method: "PUT" | "POST", body: unknown) {
    setBusy(label);
    setMsg(null);
    try {
      const res = await fetch("/api/call-center/admin/slack-reports", { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const json = (await res.json().catch(() => ({}))) as { data?: Record<Kind, string | null>; error?: string };
      if (!res.ok) throw new Error(json.error || `Failed (${res.status})`);
      return json.data;
    } catch (e) {
      const text = e instanceof Error ? e.message : "Failed";
      setMsg({ ok: false, text });
      trackCallCenter("ui.call_center_team.error", { detail: `slack_${label}: ${text}` });
      return undefined;
    } finally {
      setBusy(null);
    }
  }

  async function save() {
    const data = await call("save", "PUT", { implementors: values.implementors.trim() || null, callcenter: values.callcenter.trim() || null });
    if (data) {
      setSaved(data);
      setMsg({ ok: true, text: "Saved." });
    }
  }

  async function test(kind: Kind) {
    trackCallCenter("ui.call_center_team.slack_test", { detail: kind });
    if (await call(`test_${kind}`, "POST", { kind })) setMsg({ ok: true, text: `Posted a test to ${saved[kind]}.` });
  }

  const changed = (["implementors", "callcenter"] as Kind[]).some((k) => (values[k].trim() || null) !== saved[k]);
  return (
    <section className="card-pad space-y-3">
      <div>
        <div className="text-base font-semibold text-ink">Slack reports</div>
        <p className="text-xs text-ink-subtle">
          Posted every evening: counts, clinics and staff names only, never a patient&apos;s name. Invite the RevOS bot to each channel first:{" "}
          <code>/invite @revos_alerts</code>.
        </p>
      </div>
      {(["implementors", "callcenter"] as Kind[]).map((k) => (
        <div key={k} className="flex flex-wrap items-end gap-2">
          <label className="text-sm text-ink min-w-[18rem]">
            <span className="block text-xs text-ink-subtle">
              {LABEL[k].title} · {LABEL[k].when}
            </span>
            <input className="input" placeholder="#channel-name" value={values[k]} onChange={(e) => setValues((v) => ({ ...v, [k]: e.target.value }))} />
          </label>
          <button className="btn-secondary !py-1.5" disabled={!!busy || !saved[k] || changed} onClick={() => void test(k)}>
            {busy === `test_${k}` ? "Posting…" : "Post a test now"}
          </button>
          <span className="text-xs text-ink-subtle">
            {props.last[k] ? `Last: ${props.last[k]!.at} · ${props.last[k]!.sent ? "sent" : `not sent (${props.last[k]!.why ?? "unknown"})`}` : "Not sent yet"}
          </span>
        </div>
      ))}
      <div className="flex items-center gap-3">
        <button className="btn-primary !py-1.5" disabled={!!busy || !changed} onClick={() => void save()}>
          {busy === "save" ? "Saving…" : "Save channels"}
        </button>
        {msg && <span className={`text-sm ${msg.ok ? "text-emerald-700" : "text-red-700"}`}>{msg.text}</span>}
      </div>
    </section>
  );
}
