import { BRAND } from "@/lib/sms-program";

/** The Premier Wellness mark (a leaf in a rounded square) and wordmark. */
export function PremierWellnessMark({ className = "h-8 w-8" }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={`shrink-0 ${className}`} aria-hidden="true">
      <rect width="32" height="32" rx="9" className="fill-emerald-700" />
      <path d="M8.5 23.5C8.5 14.6 14.3 8.5 23.5 8.5c0 9.2-6.1 15-15 15Z" fill="#fff" />
      <path d="M8.5 23.5 18.6 13.4" className="stroke-emerald-700" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

export function PremierWellnessLogo({ tone = "dark" }: { tone?: "dark" | "light" }) {
  return (
    <span className="inline-flex items-center gap-2.5">
      <PremierWellnessMark />
      <span className={`text-[15px] font-semibold tracking-tight ${tone === "light" ? "text-white" : "text-ink"}`}>
        {BRAND}
      </span>
    </span>
  );
}
