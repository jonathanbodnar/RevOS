import Link from "next/link";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { requireCallCenterPage } from "@/lib/call-center/access";
import { offerRecipients } from "@/lib/texting/admin";
import { loadTextingSettings } from "@/lib/texting/send";
import { OffersClient } from "./offers-client";

export const dynamic = "force-dynamic";

/** Super admin: write an offer and queue it for everyone with web offers consent. */
export default async function OffersPage() {
  const session = await requireCallCenterPage();
  if (session.user.originalRole !== "SUPER_ADMIN") redirect("/call-center");
  const since = new Date(Date.now() - 30 * 86400_000);
  const [settings, recipients, byStatus] = await Promise.all([
    loadTextingSettings(),
    offerRecipients(),
    prisma.smsMessage.groupBy({ by: ["status"], where: { kind: "offer", direction: "out", createdAt: { gte: since } }, _count: { _all: true } }),
  ]);
  const last30 = Object.fromEntries(byStatus.map((r) => [r.status, r._count._all]));
  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    action: "ui.texting_offers.view",
    targetType: "CallCenterSettings",
    targetId: "default",
    metadata: { smsEnabled: settings.smsEnabled, marketingEnabled: settings.marketingEnabled, recipients: recipients.length },
  });
  return (
    <div className="space-y-5 max-w-3xl">
      <Link className="btn-ghost !py-1.5" href="/call-center/texting">
        ← Texting
      </Link>
      <OffersClient
        on={settings.smsEnabled && settings.marketingEnabled}
        smsEnabled={settings.smsEnabled}
        recipients={recipients.length}
        last30={last30}
      />
    </div>
  );
}
