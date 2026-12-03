import { EFFECTIVE_DATE } from "@/lib/sms-program";

/** Type styles for the public policy pages. */
export function LegalTitle({ children }: { children: React.ReactNode }) {
  return (
    <div className="mb-8">
      <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight">{children}</h1>
      <p className="mt-2 text-sm text-ink-subtle">Effective {EFFECTIVE_DATE}</p>
    </div>
  );
}

export function H2({ id, children }: { id?: string; children: React.ReactNode }) {
  return (
    <h2 id={id} className="mt-10 mb-3 text-base font-semibold text-ink scroll-mt-6">
      {children}
    </h2>
  );
}

export function P({ children }: { children: React.ReactNode }) {
  return <p className="mt-3 text-sm leading-7 text-ink-muted">{children}</p>;
}

export function UL({ children }: { children: React.ReactNode }) {
  return <ul className="mt-3 space-y-2 list-disc pl-5 text-sm leading-7 text-ink-muted">{children}</ul>;
}
