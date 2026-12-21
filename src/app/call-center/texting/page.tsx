import { redirect } from "next/navigation";
import { logAudit } from "@/lib/audit";
import { requireCallCenterPage } from "@/lib/call-center/access";
import { telnyxConfigured } from "@/lib/call-center/telnyx";
import { formatDateTime } from "@/lib/call-center/time";
import { TEAM_TIMEZONE } from "@/lib/call-center/team-server";
import { formatPhone } from "@/lib/phone";
import { defaultHelpText } from "@/lib/sms-program";
import { textingPageData } from "@/lib/texting/admin";
import { TEXT_KIND_LABEL, type TextKind } from "@/lib/texting/messages";
import { SKIP_LABEL, type SkipReason } from "@/lib/texting/schedule";
import { TextingClient } from "./texting-client";
import { StatusTextsClient } from "./status-texts-client";

export const dynamic = "force-dynamic";

/** Super admin: the texting switch, number, HELP reply, Telnyx connection, test text, and recent texts. */
export default async function TextingPage() {
  const session = await requireCallCenterPage();
  if (session.user.originalRole !== "SUPER_ADMIN") redirect("/call-center");
  const d = await textingPageData();
  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    action: "ui.texting.view",
    targetType: "CallCenterSettings",
    targetId: "default",
    metadata: {
      smsEnabled: d.settings.smsEnabled,
      marketingEnabled: d.settings.marketingEnabled,
      accountTextsEnabled: d.settings.accountTextsEnabled,
      outbound: d.outbound.length,
      inbound: d.inbound.length,
      statusTextsOn: Object.entries(d.settings.desk.statusOn).filter(([, on]) => on).map(([o]) => o),
      deskTextsChanged: Object.keys(d.settings.desk.custom).length,
    },
  });
  const at = (iso: string | null) => (iso ? formatDateTime(iso, TEAM_TIMEZONE) : "");
  return (
    <>
    <TextingClient
      settings={{
        smsEnabled: d.settings.smsEnabled,
        marketingEnabled: d.settings.marketingEnabled,
        accountTextsEnabled: d.settings.accountTextsEnabled,
        smsFromNumber: d.settings.smsFromNumber,
        messagingProfileId: d.settings.telnyxMessagingProfileId,
        smsHelpText: d.settings.smsHelpText,
      }}
      defaultHelp={defaultHelpText()}
      numbers={d.numbers}
      consent={d.consent}
      telnyx={{ apiKey: telnyxConfigured(), webhookKey: !!process.env.TELNYX_PUBLIC_KEY, appUrl: process.env.NEXT_PUBLIC_APP_URL ?? null }}
      outbound={d.outbound.map((m) => ({
        id: m.id,
        at: at(m.sentAt ?? m.createdAt),
        phone: formatPhone(m.phone),
        kind: TEXT_KIND_LABEL[m.kind as TextKind] ?? m.kind,
        status: m.status,
        detail:
          m.status === "skipped"
            ? SKIP_LABEL[m.skipReason as SkipReason] ?? m.skipReason ?? ""
            : m.status === "failed"
              ? m.error ?? ""
              : m.status === "queued" && m.sendAfter
                ? `Waiting until ${at(m.sendAfter)}`
                : "",
      }))}
      inbound={d.inbound.map((m) => ({ id: m.id, at: at(m.createdAt), phone: formatPhone(m.phone), text: m.text }))}
    />
    <div className="mt-6">
      <StatusTextsClient initial={d.settings.desk} />
    </div>
    </>
  );
}
