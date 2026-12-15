import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { formatPhone } from "@/lib/phone";
import { clientIp, createRateLimiter } from "@/lib/rate-limit";
import { checkConsent, consentRecord } from "@/lib/sms-consent";
import { recordWebConsent } from "@/lib/texting/consent";

// Five submissions per IP per 10 minutes covers a family sharing a phone
// line and stops anyone signing up numbers in bulk.
const limiter = createRateLimiter(5, 10 * 60_000);

const rejected = (reason: string, ip: string) =>
  logAudit({ actorRole: "PUBLIC", action: "ui.text_reminders.rejected", metadata: { reason, ip } });

/** Records a yes or no from the public /text-reminders form. No session. */
export async function POST(req: Request) {
  const ip = clientIp(req);
  const n = limiter.hit(ip);
  if (n > limiter.limit) {
    // Log the first refusal in a window only, so a flood can't flood the log.
    if (n === limiter.limit + 1) await rejected("rate_limited", ip);
    return NextResponse.json({ error: "Too many tries. Please wait a few minutes." }, { status: 429 });
  }

  const check = checkConsent(await req.json().catch(() => null));
  if (!check.ok) {
    await rejected(check.reason, ip);
    // Answer a bot as if it worked, so it learns nothing.
    if (check.reason === "bot") return NextResponse.json({ ok: true });
    if (check.reason === "stale_page") {
      return NextResponse.json({ error: "This page was updated. Please reload it and try again." }, { status: 409 });
    }
    if (check.reason === "invalid_phone") {
      return NextResponse.json({ error: "Enter a 10-digit US mobile number." }, { status: 400 });
    }
    return NextResponse.json({ error: "Please fill in your first name, last name and mobile number." }, { status: 400 });
  }

  try {
    // Not logAudit: that swallows failures, and a consent that didn't save
    // must not look saved.
    await prisma.auditLog.create({ data: consentRecord(check, ip, req.headers.get("user-agent")) });
  } catch (e) {
    console.error("[sms-consent] failed to save", e);
    return NextResponse.json({ error: "We couldn't save that. Please try again." }, { status: 500 });
  }
  // The texting state and the opt-in confirmation text. The consent record
  // above is what counts, so a texting problem never fails the form.
  try {
    await recordWebConsent({
      phone: check.phone,
      appointments: check.input.appointments,
      marketing: check.input.marketing,
      ...(check.input.billing !== undefined ? { billing: check.input.billing } : {}),
    });
  } catch (e) {
    console.error("[sms-consent] texting update failed", e instanceof Error ? e.message : e);
  }
  return NextResponse.json({
    ok: true,
    appointments: check.input.appointments,
    marketing: check.input.marketing,
    ...(check.input.billing !== undefined ? { billing: check.input.billing } : {}),
    phone: formatPhone(check.phone),
  });
}
