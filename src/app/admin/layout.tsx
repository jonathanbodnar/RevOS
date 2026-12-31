import { requireAdmin } from "@/lib/session";
import { AppShell } from "@/components/app-shell";
import { ImpersonationBanner } from "./impersonation-banner";
import type { SidebarNavItem } from "@/components/sidebar-nav";

export const dynamic = "force-dynamic";

export default async function AdminLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await requireAdmin();
  const isBilling = session.user.originalRole === "BILLING_DEPT";

  // Billing department: cross-clinic money only (reporting + payouts + costs,
  // and the implementors' flash reports, which carry outside payments).
  // No clinic/user management, no impersonation, no InBody/patient PHI tools.
  const nav: SidebarNavItem[] = isBilling
    ? [
        { href: "/admin", label: "Overview", icon: "home" },
        { href: "/admin/reports", label: "Reports", icon: "receipt" },
        { href: "/admin/payouts", label: "Payouts", icon: "receipt" },
        { href: "/admin/disputes", label: "Disputes", icon: "shield" },
        { href: "/admin/payroll", label: "Payroll", icon: "users" },
        { href: "/admin/flash-reports", label: "Flash reports", icon: "clipboard" },
      ]
    : [
        { href: "/admin", label: "Overview", icon: "home" },
        { href: "/admin/customers", label: "Patients", icon: "users" },
        { href: "/admin/transactions", label: "Transactions", icon: "receipt" },
        { href: "/admin/subscriptions", label: "Recurring revenue", icon: "refresh" },
        { href: "/admin/churn", label: "Cancellations", icon: "list" },
        { href: "/admin/anomalies", label: "Anomalies", icon: "target" },
        { href: "/admin/flows", label: "Flows", icon: "refresh" },
        { href: "/admin/reports", label: "Reports", icon: "receipt" },
        { href: "/admin/payouts", label: "Payouts", icon: "receipt" },
        { href: "/admin/disputes", label: "Disputes", icon: "shield" },
        { href: "/admin/payroll", label: "Payroll", icon: "users" },
        { href: "/admin/flash-reports", label: "Flash reports", icon: "clipboard" },
        { href: "/admin/kpis", label: "KPIs", icon: "target" },
        { href: "/call-center", label: "Call center", icon: "phone" },
        { href: "/call-center/schedule", label: "Team schedule", icon: "calendar" },
        { href: "/admin/clinics", label: "Clinics", icon: "building" },
        { href: "/admin/clinics/new", label: "New clinic", icon: "plus-circle" },
        { href: "/admin/users", label: "Users", icon: "user" },
        { href: "/admin/implementors", label: "Implementors", icon: "users" },
        { href: "/admin/inbody", label: "InBody", icon: "activity" },
        { href: "/admin/learning", label: "Training", icon: "book" },
        { href: "/admin/payment-links", label: "Payment links", icon: "link" },
        { href: "/admin/fortis", label: "Fortis billing", icon: "refresh" },
        { href: "/admin/audit", label: "Audit log", icon: "list" },
        { href: "/account/security", label: "Security", icon: "shield" },
      ];

  return (
    <AppShell
      title={isBilling ? "Billing" : "Super Admin"}
      subtitle={
        isBilling ? "Cross-clinic billing" : "Global control across all clinics"
      }
      nav={nav}
      session={session}
      banner={<ImpersonationBanner impersonating={session.user.impersonating} />}
    >
      {children}
    </AppShell>
  );
}
