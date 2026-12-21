/**
 * Outbound notifications (Slack, or Zapier and the like) for operational events.
 *
 * Fire-and-forget with a short timeout so a slow/down receiver never blocks or
 * breaks the payment flow. Destinations, first match wins:
 *  - SLACK_BOT_TOKEN (a Slack app's xoxb- bot token) + SLACK_ALERT_CHANNEL
 *    (e.g. #revos-support): posted with chat.postMessage. The app needs the
 *    chat:write scope and the bot added to the channel.
 *  - FAILED_PAYMENT_WEBHOOK_URL: a Slack incoming-webhook URL
 *    (hooks.slack.com) gets a Slack message; any other URL gets the JSON
 *    event below.
 * With neither, notifications are skipped.
 * Either way the receiver's answer is
 * returned, so the caller can record whether the alert was accepted: the
 * #revos-support alert stopped in October 2026 and nothing showed it, because
 * the reply was never looked at.
 */

export type FailedPaymentNotification = {
  customer: {
    id: string;
    name: string;
    email: string | null;
    phone: string | null;
  };
  clinic: { id: string | null; name: string | null };
  amountCents: number;
  amount: string;
  error: string;
  description: string | null;
  source: string;
};

/** What happened to one alert. Null when no destination is configured. */
export type AlertDelivery = {
  channel: "slack_bot" | "slack" | "webhook";
  /** The receiver's HTTP status; 0 when it couldn't be reached in time. */
  status: number;
  accepted: boolean;
  /** Slack's reason when a bot post was refused (not_in_channel, missing_scope, invalid_auth…). */
  slackError?: string;
} | null;

/** A Slack incoming-webhook URL, which takes a Slack message instead of our JSON. */
export function isSlackWebhook(url: string): boolean {
  try {
    return new URL(url).hostname === "hooks.slack.com";
  } catch {
    return false;
  }
}

// Slack treats &, < and > as control characters in message text.
const slackEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * The Slack message for a failed payment. The patient's name is included only
 * when FAILED_PAYMENT_WEBHOOK_INCLUDE_PII is on; never their email or phone.
 */
export function failedPaymentSlackText(
  payload: FailedPaymentNotification,
  opts: { includePii: boolean; profileUrl: string | null },
): string {
  const who = opts.includePii ? ` · ${slackEscape(payload.customer.name)}` : "";
  const lines = [
    `:warning: *Payment failed* · ${slackEscape(payload.clinic.name ?? "No clinic")}`,
    `${slackEscape(payload.amount)} · ${slackEscape(payload.source)}${who}`,
    `Reason: ${slackEscape(payload.error)}`,
  ];
  if (opts.profileUrl) lines.push(`<${opts.profileUrl}|Open the patient in RevOS>`);
  return lines.join("\n");
}

/**
 * Post to a Slack channel (a #name the bot was invited to, or a channel id)
 * as RevOS's bot (SLACK_BOT_TOKEN). Null when there's no token.
 */
export async function postSlackMessage(channel: string, text: string, opts: { timeoutMs?: number } = {}): Promise<NonNullable<AlertDelivery> | null> {
  const token = process.env.SLACK_BOT_TOKEN;
  if (!token || !channel.trim()) return null;
  return postAsSlackBot(token, channel.trim(), text, opts.timeoutMs);
}

/**
 * A Slack app's bot posting to one channel. Slack answers 200 with
 * { ok: false, error } when it refuses, so `ok` is what counts.
 */
async function postAsSlackBot(token: string, channel: string, text: string, timeoutMs = 5000): Promise<NonNullable<AlertDelivery>> {
  let status = 0;
  let ok = false;
  let slackError: string | undefined;
  try {
    const res = await fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ channel, text, unfurl_links: false, unfurl_media: false }),
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
    status = res.status;
    const json = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
    ok = json?.ok === true;
    if (!ok) slackError = json?.error ?? "no_answer";
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error("[notifyFailedPayment] Slack delivery failed", e instanceof Error ? e.message : e);
  }
  if (!ok && status !== 0) {
    // eslint-disable-next-line no-console
    console.error(`[notifyFailedPayment] Slack refused the alert: ${slackError ?? `HTTP ${status}`}`);
  }
  return { channel: "slack_bot", status, accepted: ok && status >= 200 && status < 300, ...(slackError ? { slackError } : {}) };
}

export async function notifyFailedPayment(
  payload: FailedPaymentNotification,
): Promise<AlertDelivery> {
  const botToken = process.env.SLACK_BOT_TOKEN;
  const botChannel = process.env.SLACK_ALERT_CHANNEL;
  const url = process.env.FAILED_PAYMENT_WEBHOOK_URL;
  if (!(botToken && botChannel) && !url) return null;

  // The receiver (e.g. Zapier) is generally NOT HIPAA-eligible, so no PHI
  // leaves by default: we send ids + a deep link to the patient's RevOS
  // profile so staff can act, but not name/email/phone. Set
  // FAILED_PAYMENT_WEBHOOK_INCLUDE_PII=true ONLY if the receiver is covered by
  // a BAA.
  const includePii = process.env.FAILED_PAYMENT_WEBHOOK_INCLUDE_PII === "true";
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || "";
  const profileUrl = appUrl
    ? `${appUrl.replace(/\/$/, "")}/clinic/customers/${payload.customer.id}`
    : null;

  if (botToken && botChannel) {
    return postAsSlackBot(botToken, botChannel, failedPaymentSlackText(payload, { includePii, profileUrl }));
  }
  if (!url) return null;

  const channel = isSlackWebhook(url) ? "slack" : "webhook";
  const body =
    channel === "slack"
      ? { text: failedPaymentSlackText(payload, { includePii, profileUrl }) }
      : {
          event: "payment.failed",
          timestamp: new Date().toISOString(),
          customer_id: payload.customer.id,
          customer_profile_url: profileUrl,
          clinic_id: payload.clinic.id,
          clinic_name: payload.clinic.name,
          amount_cents: payload.amountCents,
          amount: payload.amount,
          error: payload.error,
          description: payload.description,
          source: payload.source,
          ...(includePii
            ? {
                customer_name: payload.customer.name,
                customer_email: payload.customer.email,
                customer_phone: payload.customer.phone,
              }
            : {}),
        };

  let status = 0;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
    status = res.status;
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error("[notifyFailedPayment] delivery failed", e instanceof Error ? e.message : e);
  }
  const accepted = status >= 200 && status < 300;
  if (!accepted && status !== 0) {
    // eslint-disable-next-line no-console
    console.error(`[notifyFailedPayment] ${channel} refused the alert: HTTP ${status}`);
  }
  return { channel, status, accepted };
}
