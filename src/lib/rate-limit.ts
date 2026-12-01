/**
 * Minimal in-process rate limit for the public (no session) routes. It's per
 * instance, which is enough to stop a script hammering one server; a
 * cross-instance limit would need a shared store.
 */
export function createRateLimiter(limit: number, windowMs: number) {
  const hits = new Map<string, { n: number; resetAt: number }>();
  return {
    /** Counts a hit and returns how many this key has made in the window. */
    hit(key: string, now = Date.now()): number {
      if (hits.size > 10_000) {
        for (const [k, w] of hits) if (now > w.resetAt) hits.delete(k);
      }
      const win = hits.get(key);
      if (!win || now > win.resetAt) {
        hits.set(key, { n: 1, resetAt: now + windowMs });
        return 1;
      }
      win.n += 1;
      return win.n;
    },
    limit,
  };
}

/** The caller's IP as the Railway proxy reports it, or "unknown". */
export function clientIp(req: Request): string {
  const real = req.headers.get("x-real-ip")?.trim();
  if (real) return real.slice(0, 64);
  const fwd = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return fwd ? fwd.slice(0, 64) : "unknown";
}
