import { NextResponse } from "next/server";
import { z } from "zod";
import { logAudit } from "@/lib/audit";
import { clientIp, createRateLimiter } from "@/lib/rate-limit";

const PAGE = z.enum(["text_reminders", "privacy", "terms", "login"]);

// Taps and errors on the public pages. Only these shapes are accepted, so the
// open endpoint can't be used to write anything else into the audit log.
const Event = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("ui.text_reminders.consent_toggle"),
    box: z.enum(["appointments", "marketing"]),
    checked: z.boolean(),
  }),
  z.object({
    action: z.literal("ui.text_reminders.error"),
    reason: z.enum(["missing_name", "invalid_phone", "rate_limited", "stale_page", "server", "network"]),
  }),
  z.object({
    action: z.literal("ui.public_page.link_open"),
    from: PAGE,
    to: z.enum(["text_reminders", "privacy", "terms", "email", "phone", "sign_in"]),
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
  const { action, ...metadata } = parsed.data;
  await logAudit({ actorRole: "PUBLIC", action, metadata });
  return new NextResponse(null, { status: 204 });
}
