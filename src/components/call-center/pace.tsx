import type { Pace } from "@/lib/call-center/team";

const BADGE: Record<Pace["status"], { cls: string; text: string }> = {
  hit: { cls: "badge-green", text: "Goal hit" },
  on: { cls: "badge-green", text: "On pace" },
  behind: { cls: "badge-yellow", text: "Behind" },
  none: { cls: "badge-slate", text: "No goal" },
};

export function PaceBadge({ pace }: { pace: Pace }) {
  const b = BADGE[pace.status];
  return <span className={b.cls}>{b.text}</span>;
}

/** "On pace for 131", "52 by now · need 6 a day for 12 work days". */
export function paceDetail(p: Pace): string {
  if (p.goal === null) return "Set a goal to see the pace.";
  if (p.status === "hit") return `${p.actual - p.goal} over the goal`;
  if (p.status === "on") return p.projected !== null ? `On pace for ${p.projected}` : "On pace";
  const need =
    p.perDayNeeded !== null
      ? ` · need ${p.perDayNeeded} a day for the ${p.remaining} work day${p.remaining === 1 ? "" : "s"} left`
      : "";
  return `${p.expected} by now${need}`;
}

/** Progress toward the goal, with a tick where the goal says we should be. */
export function PaceBar({ pace }: { pace: Pace }) {
  if (pace.goal === null) return null;
  const fill = Math.min(100, (pace.actual / pace.goal) * 100);
  const mark = pace.expected !== null ? Math.min(100, (pace.expected / pace.goal) * 100) : null;
  return (
    <div className="relative h-2 rounded-full bg-surface-base overflow-hidden" aria-hidden>
      <div
        className={`absolute inset-y-0 left-0 rounded-full ${pace.status === "behind" ? "bg-amber-400" : "bg-emerald-500"}`}
        style={{ width: `${fill}%` }}
      />
      {mark !== null && <div className="absolute inset-y-0 w-0.5 bg-ink/60" style={{ left: `${mark}%` }} />}
    </div>
  );
}

export function PaceCard({ title, pace, noun }: { title: string; pace: Pace; noun: string }) {
  return (
    <div className="card-pad space-y-3">
      <div className="flex items-center justify-between gap-3">
        <div className="text-[11px] uppercase tracking-wider text-ink-subtle">{title}</div>
        <PaceBadge pace={pace} />
      </div>
      <div className="text-3xl font-semibold tabular-nums text-ink">
        {pace.actual}
        {pace.goal !== null && <span className="text-lg text-ink-subtle font-normal"> / {pace.goal} {noun}</span>}
      </div>
      <PaceBar pace={pace} />
      <div className="text-sm text-ink-muted">{paceDetail(pace)}</div>
    </div>
  );
}
