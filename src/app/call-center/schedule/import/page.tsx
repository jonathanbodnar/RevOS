import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { logCallCenterView } from "@/lib/call-center/views";
import { requireScheduleAdminPage } from "@/lib/schedule/access";
import { listSheetImports } from "@/lib/schedule/sheet-import-server";
import { loadPeople } from "@/lib/schedule/team-server";
import { ScheduleImport } from "@/components/schedule/schedule-import";

export const dynamic = "force-dynamic";

/** Import the team's schedule sheet (super admins). */
export default async function ScheduleImportPage() {
  const session = await requireScheduleAdminPage();
  const [clinics, people, history] = await Promise.all([
    prisma.clinic.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    loadPeople(),
    listSheetImports({ clinicId: null, kinds: ["team_schedule"] }),
  ]);
  await logCallCenterView(session, "ui.team_schedule_import.view", null, { imports: history.length, people: people.length });
  return (
    <div className="space-y-6 max-w-6xl">
      <div>
        <Link href="/call-center/schedule" className="text-sm text-ink-muted hover:underline">
          ← Team schedule
        </Link>
        <h2 className="text-xl font-semibold text-ink mt-1">Import the team&apos;s schedule sheet</h2>
        <p className="text-sm text-ink-muted mt-0.5">
          Each row is a day; each clinic column says who&apos;s there (&quot;Amb, Jen &amp; Mich&quot;, &quot;remote 12-3&quot;, a
          &quot;?&quot; for not confirmed). Names are matched to RevOS logins and implementors. Anything that isn&apos;t a
          person is kept as a note and listed, never dropped.
        </p>
      </div>
      <ScheduleImport clinics={clinics} people={people} history={history} />
    </div>
  );
}
