"use client";

import { useState } from "react";

export function CopyButton({ value, label = "Copy", onCopied }: { value: string; label?: string; onCopied?: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="btn-secondary"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
          onCopied?.();
        } catch {
          // ignore
        }
      }}
    >
      {copied ? "Copied" : label}
    </button>
  );
}
