import { NextResponse } from "next/server";
import { z } from "zod";
import { logAudit } from "@/lib/audit";
import { clientIp, createRateLimiter } from "@/lib/rate-limit";
import {
  MASTER_TOGGLES,
  PAY_FAIL_REASONS,
  PAY_MODES,
  RECURRING_AUTH_BLOCKED_AT,
  RECURRING_AUTH_MODES,
  RECURRING_AUTH_PLANS,
} from "@/lib/pay-events";

const PAGE = z.enum(["home", "text_reminders", "privacy", "terms", "login"]);
// A checkout session id (a cuid): stored as the event's target.
const SESSION = z.string().regex(/^[a-z0-9]{10,40}$/i);
const PAY_MODE = z.enum(PAY_MODES);
const AUTH_MODE = z.enum(RECURRING_AUTH_MODES);

// Taps and errors on the public pages. Only these shapes are accepted, so the
// open endpoint can't be used to write anything else into the audit log.
const Event = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("ui.text_reminders.consent_toggle"),
    box: z.enum(["appointments", "marketing", "billing"]),
    checked: z.boolean(),
  }),
  // The "text me about my plan" box on the pay page and the save-card page.
  z.object({ action: z.literal("ui.pay.texts_toggle"), session: SESSION, mode: PAY_MODE, checked: z.boolean() }),
  z.object({ action: z.literal("ui.save_card.texts_toggle"), session: SESSION, checked: z.boolean() }),
  z.object({
    action: z.literal("ui.text_reminders.error"),
    reason: z.enum(["missing_name", "invalid_phone", "rate_limited", "stale_page", "server", "network"]),
  }),
  z.object({
    action: z.literal("ui.public_page.link_open"),
    from: PAGE,
    to: z.enum([
      "home", "text_reminders", "privacy", "terms", "email", "phone", "sign_in", "revos_platform",
      "services", "how_it_works", "clinics", "contact",
    ]),
  }),
  // The pay page: card submitted, the outcome, and master-link switches.
  z.object({ action: z.literal("ui.pay.submit"), session: SESSION, mode: PAY_MODE }),
  z.object({
    action: z.literal("ui.pay.result"),
    session: SESSION,
    mode: PAY_MODE,
    ok: z.boolean(),
    reason: z.enum(PAY_FAIL_REASONS).optional(),
    status: z.number().int().min(100).max(599).optional(),
  }),
  z.object({
    action: z.literal("ui.pay_master.toggle"),
    session: SESSION,
    control: z.enum(MASTER_TOGGLES),
    on: z.boolean(),
  }),
  // The recurring-billing box on the pay page and the save-card page.
  z.object({ action: z.literal("ui.pay.recurring_auth.view"), session: SESSION, mode: AUTH_MODE, plan: z.enum(RECURRING_AUTH_PLANS) }),
  z.object({ action: z.literal("ui.pay.recurring_auth.toggle"), session: SESSION, mode: AUTH_MODE, checked: z.boolean() }),
  z.object({ action: z.literal("ui.pay.recurring_auth.blocked"), session: SESSION, mode: AUTH_MODE, at: z.enum(RECURRING_AUTH_BLOCKED_AT) }),
  z.object({ action: z.literal("ui.pay.recurring_auth.resubmit"), session: SESSION, mode: AUTH_MODE }),
  // The save-card page: card submitted, and the outcome.
  z.object({ action: z.literal("ui.save_card.submit"), session: SESSION }),
  z.object({
    action: z.literal("ui.save_card.result"),
    session: SESSION,
    ok: z.boolean(),
    reason: z.enum(PAY_FAIL_REASONS).optional(),
    status: z.number().int().min(100).max(599).optional(),
  }),
]);

const limiter = createRateLimiter(60, 60_000);

/** Telemetry from the public pages (sent with sendBeacon). No session. */
export async function POST(req: Request) {
  if (limiter.hit(clientIp(req)) > limiter.limit) return new NextResponse(null, { status: 204 });
  let raw: unknown = null;
  try {
    raw = JSON.parse(await req.text());
  } catch {
    return NextResponse.json({ error: "Invalid event" }, { status: 400 });
  }
  const parsed = Event.safeParse(raw);
  if (!parsed.success) return NextResponse.json({ error: "Invalid event" }, { status: 400 });
  const { action, ...rest } = parsed.data;
  // Pay-page events are about one checkout session; keep it as the target.
  const { session, ...metadata } = rest as typeof rest & { session?: string };
  await logAudit({
    actorRole: "PUBLIC",
    action,
    targetType: session ? "CheckoutSession" : null,
    targetId: session ?? null,
    metadata,
  });
  return new NextResponse(null, { status: 204 });
}
