import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { payments } from "@/lib/payments";
import { lunarpay } from "@/lib/lunarpay";
import { cancelLunarPayOnlySubscription, moveOneSchedule, moveOneSubscription } from "@/lib/fortis-migration";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const CUID = /^c[a-z0-9]{20,32}$/;

/**
 * Moving billing from LunarPay to RevOS (Fortis) without a browser, from
 * GitHub Actions (.github/workflows/fortis-move-one.yml and fortis-move-all.yml):
 * the same moves as Admin → Fortis move.
 *
 * POST ?id=<subscription id>[&card=<payment method id>]        one subscription
 * POST ?kind=schedule&id=<payment schedule id>[&pastDue=1]       one payment plan
 *   (&dryRun=1 only checks). Each move checks amount, dates and card against
 *   LunarPay, refuses anything LunarPay charges within 2 hours, confirms
 *   LunarPay's cancel before RevOS takes it, and writes fortis_move.* audit
 *   rows (actor role WORKFLOW).
 * POST ?kind=lunarpay_cancel&lpId=<LunarPay subscription id>     cancel a subscription
 *   active at LunarPay that RevOS has no row for (from the list below).
 * GET ?list=1   what's still billed by LunarPay: RevOS's rows, plus anything
 *   active at LunarPay that RevOS has no row for.
 *
 * Auth: `Authorization: Bearer $CRON_SECRET`; off without CRON_SECRET.
 */
function authed(req: Request): NextResponse | null {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ ok: false, error: "CRON_SECRET is not configured." }, { status: 503 });
  if ((req.headers.get("authorization") ?? "") !== `Bearer ${secret}`) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }
  return null;
}

export async function POST(req: Request) {
  const denied = authed(req);
  if (denied) return denied;
  const url = new URL(req.url);
  if (url.searchParams.get("kind") === "lunarpay_cancel") {
    const lpId = Number(url.searchParams.get("lpId"));
    if (!Number.isInteger(lpId) || lpId <= 0) return NextResponse.json({ ok: false, error: "Pass lpId=<LunarPay subscription id>." }, { status: 400 });
    const result = await cancelLunarPayOnlySubscription(lpId, { id: null, role: "WORKFLOW" });
    const ok = result.outcome === "cancelled";
    return NextResponse.json({ ok, result }, { status: ok ? 200 : 409 });
  }
  const id = url.searchParams.get("id") ?? "";
  const kind = url.searchParams.get("kind") === "schedule" ? "schedule" : "subscription";
  const card = url.searchParams.get("card");
  if (!CUID.test(id) || (card && !CUID.test(card))) {
    return NextResponse.json({ ok: false, error: "Pass ?id=<id> (and card=<payment method id>)." }, { status: 400 });
  }
  if (!payments.configured()) return NextResponse.json({ ok: false, error: "Fortis isn't configured." }, { status: 503 });
  const dryRun = url.searchParams.get("dryRun") === "1";
  const actor = { id: null, role: "WORKFLOW" };

  const result =
    kind === "schedule"
      ? await moveOneSchedule(id, { dryRun, actor, minDaysAhead: 2 / 24, allowPastDue: url.searchParams.get("pastDue") === "1" })
      : await moveOneSubscription(id, { dryRun, actor, minDaysAhead: 2 / 24, ...(card ? { paymentMethodId: card } : {}) });
  const ok = dryRun ? result.outcome === "would_move" : result.outcome === "moved";
  return NextResponse.json({ ok, dryRun, result }, { status: ok ? 200 : 409 });
}

/** Every page of an active LunarPay list (stops at 50 pages). */
async function allActive<T>(load: (page: number) => Promise<{ data: T[]; pagination?: { pages: number } }>): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; page <= 50; page++) {
    const res = await load(page);
    out.push(...(res.data ?? []));
    if (!res.data?.length || page >= (res.pagination?.pages ?? page)) break;
  }
  return out;
}

export async function GET(req: Request) {
  const denied = authed(req);
  if (denied) return denied;
  if (new URL(req.url).searchParams.get("list") !== "1") return NextResponse.json({ ok: false, error: "Pass ?list=1." }, { status: 400 });

  const [subs, schedules] = await Promise.all([
    prisma.subscription.findMany({
      where: { processor: "lunarpay", status: "active" },
      select: { id: true, lunarpaySubscriptionId: true, nextPaymentOn: true },
      orderBy: { nextPaymentOn: "desc" },
    }),
    prisma.paymentSchedule.findMany({
      where: { processor: "lunarpay", status: "active" },
      select: { id: true, lunarpayScheduleId: true },
    }),
  ]);
  let lunarpayOnly: { subscriptions: number[]; schedules: number[] } | { error: string };
  // Active at LunarPay but RevOS's row says otherwise (cancelled, or already moved):
  // LunarPay would still bill these.
  let lunarpayStillBilling: { subscription: number; revos: string }[] | { schedule: number; revos: string }[] | Record<string, unknown> = [];
  try {
    const [lpSubs, lpScheds] = await Promise.all([
      allActive((page) => lunarpay.listSubscriptions({ status: "active", page })),
      allActive((page) => lunarpay.listSchedules({ status: "active", page })),
    ]);
    const known = await Promise.all([
      prisma.subscription.findMany({ where: { lunarpaySubscriptionId: { in: lpSubs.map((s) => s.id) } }, select: { lunarpaySubscriptionId: true, processor: true, status: true } }),
      prisma.paymentSchedule.findMany({ where: { lunarpayScheduleId: { in: lpScheds.map((s) => s.id) } }, select: { lunarpayScheduleId: true, processor: true, status: true } }),
    ]);
    lunarpayStillBilling = [
      ...known[0].filter((r) => !(r.processor === "lunarpay" && r.status === "active")).map((r) => ({ subscription: r.lunarpaySubscriptionId!, revos: `${r.processor}/${r.status}` })),
      ...known[1].filter((r) => !(r.processor === "lunarpay" && r.status === "active")).map((r) => ({ schedule: r.lunarpayScheduleId!, revos: `${r.processor}/${r.status}` })),
    ] as never;
    const subIds = new Set(known[0].map((r) => r.lunarpaySubscriptionId));
    const schedIds = new Set(known[1].map((r) => r.lunarpayScheduleId));
    lunarpayOnly = {
      subscriptions: lpSubs.map((s) => s.id).filter((x) => !subIds.has(x)),
      schedules: lpScheds.map((s) => s.id).filter((x) => !schedIds.has(x)),
    };
  } catch (e) {
    lunarpayOnly = { error: e instanceof Error ? e.message : String(e) };
  }
  return NextResponse.json({
    ok: true,
    subscriptions: subs.map((s) => ({ id: s.id, next: s.nextPaymentOn?.toISOString().slice(0, 10) ?? null })),
    schedules: schedules.map((s) => ({ id: s.id })),
    lunarpayOnly,
    lunarpayStillBilling,
  });
}
