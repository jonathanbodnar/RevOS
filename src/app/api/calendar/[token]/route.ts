import { NextResponse } from "next/server";
import { clientIp } from "@/lib/rate-limit";
import { FEED_LIMITS, feedCalendar, hashFeedToken, isFeedToken } from "@/lib/schedule/feeds-server";

export const dynamic = "force-dynamic";

/**
 * A calendar link (ICS) for Google Calendar: /api/calendar/<token>.ics. No
 * sign-in; the secret token is the only key, and it's rate-limited per IP and
 * per link. A wrong, made-up or turned-off token gets the same 404.
 */
export async function GET(req: Request, ctx: { params: Promise<{ token: string }> }) {
  const { token: raw } = await ctx.params;
  const token = typeof raw === "string" ? raw.replace(/\.ics$/i, "") : "";
  const ip = clientIp(req);
  if (FEED_LIMITS.perIp.hit(ip) > FEED_LIMITS.perIp.limit) return new NextResponse("Too many requests", { status: 429 });
  if (!isFeedToken(token)) return new NextResponse("Not found", { status: 404 });
  if (FEED_LIMITS.perFeed.hit(hashFeedToken(token)) > FEED_LIMITS.perFeed.limit) return new NextResponse("Too many requests", { status: 429 });
  const feed = await feedCalendar(token);
  if (!feed) return new NextResponse("Not found", { status: 404 });
  return new NextResponse(feed.ics, {
    status: 200,
    headers: {
      "Content-Type": "text/calendar; charset=utf-8",
      "Content-Disposition": 'inline; filename="revos.ics"',
      "Cache-Control": "private, max-age=900",
      "X-Robots-Tag": "noindex",
    },
  });
}
