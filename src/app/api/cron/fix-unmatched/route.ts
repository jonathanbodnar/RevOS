import { NextResponse } from "next/server";
import { z } from "zod";
import { payments } from "@/lib/payments";
import { logAudit } from "@/lib/audit";
import { FORTIS_ID } from "@/lib/fortis";
import { scanUnmatchedPayments, type ScanResult } from "@/lib/payment-scan";
import { explainSale, FixError, linkCharge, removeDuplicate } from "@/lib/payment-fix";

export const dynamic = "force-dynamic";
export const maxDuration = 90;

/** Start no new fix after this, so a run answers before Cloudflare's 100 s limit; a re-run continues. */
const BUDGET_MS = 45_000;
/** Rescan after the fixes only if the run is this young (so the answer comes before 100 s). */
const AFTER_SCAN_BY_MS = 40_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const Body = z.object({
  explain: z.object({ ids: z.array(z.string().regex(FORTIS_ID)).max(50), reason: z.string().trim().min(3).max(300) }).optional(),
});

const counts = (s: ScanResult) => ({
  inFortisNotRevos: s.inFortisNotRevos.length,
  linkable: s.linkable.length,
  duplicatePlaceholders: s.duplicatePlaceholders.length,
  inRevosNotFortis: s.inRevosNotFortis.length,
  refundsNotInRevos: s.refundsNotInRevos.length,
  explained: s.explained.length,
});

/**
 * Clean-up for the unmatched-payments scan, run from GitHub Actions
 * (.github/workflows/fix-unmatched-payments.yml): the fixes that need no
 * judgement, plus explaining sales a person named in the run.
 *
 * POST ?dryRun=1|0&from=YYYY-MM-DD&to=YYYY-MM-DD, body { explain?: { ids, reason } }
 *   1. link each RevOS row from LunarPay days to the one Fortis sale it
 *      provably is (the scan's "linkable": the patient's card, one-to-one);
 *   2. remove `recon:` placeholders that repeat a real charge, after checking
 *      Fortis has no unrecorded sale they could stand for;
 *   3. explain the named sales (only ones the scan lists as missing).
 * Recording a sale or a refund needs a person (Admin → Fortis billing): not
 * done here. dryRun (the default) runs every check, Fortis's included, and
 * writes nothing. Each write is one fortis_scan.* audit row, written with it
 * (src/lib/payment-fix.ts); each run, one fortis_scan.run row, even when it
 * fails part way. Run a month at a time; the fixes stop starting after 45 s
 * (stoppedEarly), and a re-run continues where it stopped.
 *
 * Auth: `Authorization: Bearer $CRON_SECRET`; off without CRON_SECRET.
 */
export async function POST(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ ok: false, error: "CRON_SECRET is not configured." }, { status: 503 });
  if ((req.headers.get("authorization") ?? "") !== `Bearer ${secret}`) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }
  const url = new URL(req.url);
  const dryRun = url.searchParams.get("dryRun") !== "0";
  const from = url.searchParams.get("from") ?? "";
  const to = url.searchParams.get("to") ?? "";
  if (!DAY.test(from) || !DAY.test(to) || from > to) return NextResponse.json({ ok: false, error: "from and to must be YYYY-MM-DD, from first." }, { status: 400 });
  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ ok: false, error: "Invalid body." }, { status: 400 });
  if (!payments.configured()) return NextResponse.json({ ok: false, error: "Fortis isn't configured." }, { status: 503 });

  const requestStarted = Date.now();
  const actor = { id: null, role: "WORKFLOW" };
  const range = { from: new Date(`${from}T00:00:00Z`), to: new Date(`${to}T23:59:59Z`) };
  const outcomes: { fix: string; id: string; ok: boolean; note?: string; result?: unknown }[] = [];
  let before: ScanResult | null = null;
  let after: ScanResult | null = null;
  let stoppedEarly = false;
  let failed: string | null = null;
  try {
    before = await scanUnmatchedPayments(range);
    // The budget is for the fixes, so a slow scan never leaves a run with none done.
    const started = Date.now();
    const attempt = async (fix: string, id: string, run: () => Promise<unknown>) => {
      if (Date.now() - started > BUDGET_MS) {
        stoppedEarly = true;
        return;
      }
      try {
        outcomes.push({ fix, id, ok: true, result: await run() });
      } catch (e) {
        // A refusal, or Fortis or the database failing on this one: noted, and the run goes on.
        outcomes.push({ fix, id, ok: false, note: e instanceof FixError ? e.message : `error: ${e instanceof Error ? e.message.slice(0, 200) : "unknown"}` });
      }
    };

    for (const r of before.linkable) await attempt("link", r.chargeId!, () => linkCharge({ chargeId: r.chargeId!, fortisTransactionId: r.ref! }, actor, dryRun));
    for (const r of before.duplicatePlaceholders) await attempt("remove_duplicate", r.chargeId!, () => removeDuplicate({ chargeId: r.chargeId! }, actor, dryRun));
    const missing = new Set(before.inFortisNotRevos.map((r) => r.fortisTransactionId));
    for (const id of parsed.data.explain?.ids ?? []) {
      if (!missing.has(id)) {
        outcomes.push({ fix: "explain", id, ok: false, note: "not listed as missing in this range" });
        continue;
      }
      await attempt("explain", id, () => explainSale({ fortisTransactionId: id, reason: parsed.data.explain!.reason }, actor, dryRun));
    }

    // The scan after the fixes only when there's time for it before Cloudflare's 100 s.
    after = dryRun || stoppedEarly || Date.now() - requestStarted > AFTER_SCAN_BY_MS ? null : await scanUnmatchedPayments(range);
    return NextResponse.json({
      ok: true,
      dryRun,
      stoppedEarly,
      before: counts(before),
      after: after ? counts(after) : null,
      tally: outcomes.reduce<Record<string, number>>((m, o) => ((m[`${o.fix}:${o.ok ? "ok" : "refused"}`] = (m[`${o.fix}:${o.ok ? "ok" : "refused"}`] ?? 0) + 1), m), {}),
      outcomes,
      left: after
        ? { inFortisNotRevos: after.inFortisNotRevos, inRevosNotFortis: after.inRevosNotFortis, refundsNotInRevos: after.refundsNotInRevos }
        : { inFortisNotRevos: before.inFortisNotRevos, inRevosNotFortis: before.inRevosNotFortis, refundsNotInRevos: before.refundsNotInRevos },
    });
  } catch (e) {
    console.error("[fix-unmatched] failed", e);
    failed = e instanceof Error ? e.message.slice(0, 200) : "unknown";
    return NextResponse.json(
      { ok: false, dryRun, error: "The clean-up failed; see the server log. It's safe to run again.", outcomes },
      { status: 500 },
    );
  } finally {
    const tally = outcomes.reduce<Record<string, number>>((m, o) => ((m[`${o.fix}:${o.ok ? "ok" : "refused"}`] = (m[`${o.fix}:${o.ok ? "ok" : "refused"}`] ?? 0) + 1), m), {});
    await logAudit({
      actorId: null,
      actorRole: "WORKFLOW",
      clinicId: null,
      action: "fortis_scan.run",
      targetType: "Charge",
      targetId: "ALL",
      metadata: {
        dryRun,
        from,
        to,
        before: before ? counts(before) : null,
        after: after ? counts(after) : null,
        tally,
        stoppedEarly,
        failed,
        // Each refusal, so the run's record says why (ids and reasons only).
        refused: outcomes.filter((o) => !o.ok).map((o) => ({ fix: o.fix, id: o.id, note: o.note })),
      },
    });
  }
}
