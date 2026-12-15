/**
 * The hourly flows cron (/api/cron/flows): renewal reminders, card requests
 * (Push) and win-back. Event-driven texts (welcome, receipts, card declined,
 * fees) are sent by the payment, billing and desk hooks instead. Texts held
 * by quiet hours or a cap go out with the 15-minute texting cron.
 *
 * Each call stops starting new work after `timeBudgetMs` and says `more`; the
 * workflow calls again (Cloudflare cuts requests at 100 seconds).
 */
import { runPreChargeNotices } from "./billing-texts";
import { runCardRequests } from "./push";
import { runWinBack } from "./winback";

export const FLOWS_TIME_BUDGET_MS = 50_000;

export async function runFlows(opts: { now?: Date; timeBudgetMs?: number } = {}) {
  const now = opts.now ?? new Date();
  const started = Date.now();
  const budget = opts.timeBudgetMs ?? FLOWS_TIME_BUDGET_MS;
  const outOfTime = () => Date.now() - started > budget;
  const precharge = await runPreChargeNotices(now, outOfTime);
  const cardRequests = outOfTime() ? null : await runCardRequests(now, outOfTime);
  const winBack = outOfTime() ? null : await runWinBack(now, outOfTime);
  const more = precharge.more || !cardRequests || cardRequests.more || !winBack || winBack.more;
  return { now: now.toISOString(), precharge, cardRequests, winBack, more };
}
