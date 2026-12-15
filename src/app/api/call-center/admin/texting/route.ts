import { NextResponse } from "next/server";
import { z } from "zod";
import { logAudit } from "@/lib/audit";
import { requireCallCenterAdminApi } from "@/lib/call-center/access";
import { bad, readJson } from "@/lib/call-center/route-helpers";
import { usMobile } from "@/lib/phone";
import { textProblems } from "@/lib/texting/messages";
import { updateTextingSettings } from "@/lib/texting/admin";
import { loadTextingSettings } from "@/lib/texting/send";

export const dynamic = "force-dynamic";

const Body = z.object({
  smsEnabled: z.boolean().optional(),
  marketingEnabled: z.boolean().optional(),
  /** Account texts (welcome, receipts, reminders, card texts): off until the Telnyx campaign lists them. */
  accountTextsEnabled: z.boolean().optional(),
  smsFromNumber: z.string().max(20).nullable().optional(),
  /** Empty or null = the default HELP reply. */
  smsHelpText: z.string().max(400).nullable().optional(),
});

export async function GET() {
  const g = await requireCallCenterAdminApi();
  if ("error" in g) return g.error;
  return NextResponse.json({ data: await loadTextingSettings() });
}

/** Super admin: the texting switch, offers switch, from-number and HELP reply. */
export async function PUT(req: Request) {
  const g = await requireCallCenterAdminApi();
  if ("error" in g) return g.error;
  const parsed = Body.safeParse(await readJson(req));
  if (!parsed.success) return bad("Invalid input");
  const patch = { ...parsed.data };
  if (patch.smsFromNumber !== undefined && patch.smsFromNumber !== null) {
    const n = usMobile(patch.smsFromNumber);
    if (!n) return bad("Enter a US number, like +12145550100.");
    patch.smsFromNumber = `+1${n}`;
  }
  if (patch.smsHelpText !== undefined) {
    const t = patch.smsHelpText?.trim() || null;
    if (t) {
      const problems = textProblems(t, "help");
      if (problems.length) return bad(`The HELP reply ${problems.join(", ")}.`);
    }
    patch.smsHelpText = t;
  }
  const res = await updateTextingSettings(patch);
  const settings = await loadTextingSettings();
  await logAudit({
    actorId: g.session.user.id,
    actorRole: g.session.user.originalRole,
    action: res.ok ? "sms_settings.update" : "sms_settings.update_refused",
    targetType: "CallCenterSettings",
    targetId: "default",
    metadata: res.ok
      ? {
          changed: res.changed,
          smsEnabled: settings.smsEnabled,
          marketingEnabled: settings.marketingEnabled,
          accountTextsEnabled: settings.accountTextsEnabled,
          fromNumber: settings.smsFromNumber,
        }
      : { error: res.error, asked: Object.keys(patch) },
  });
  if (!res.ok) return bad(res.error, 409);
  return NextResponse.json({ data: settings });
}
