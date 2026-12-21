/**
 * Boulevard connector, Admin API (GraphQL). Built to Boulevard's Admin API
 * docs; RevOS has no Boulevard developer app yet, so it has never run live.
 *
 * Needs RevOS's own Boulevard app (developers.joinblvd.com):
 *   BOULEVARD_API_KEY     the app's API key
 *   BOULEVARD_API_SECRET  its secret key (base64, as Boulevard shows it)
 *   BOULEVARD_ENV         "sandbox" for Boulevard's sandbox (default production)
 * Until both keys are set the card says Boulevard isn't available yet.
 *
 * Each request is signed for one business: the token is
 *   base64(HMAC-SHA256(base64decode(secret), "blvd-admin-v1" + businessId + unixSeconds))
 *   + "blvd-admin-v1" + businessId + unixSeconds
 * sent as HTTP Basic auth with the API key (`apiKey:token`).
 *
 * Flow: the clinic enters its Business ID (Boulevard: Settings › Business
 * information, or the dashboard URL). We list its locations to prove access;
 * with more than one, it picks the location. Leads page `clients`;
 * appointments page `appointments(locationId, query)` by start time.
 * Booking into Boulevard isn't here (its Admin API has no plain create): those
 * consults go on the clinic's "Bookings to enter" list as before.
 */
import crypto from "crypto";
import type { LeadRecord } from "../call-center/import";
import { arr, http, obj, requestJson, retryAfterMs, str } from "./http";
import {
  CrmError,
  decodeCursor,
  encodeCursor,
  type ConnectOutcome,
  type CrmAdapter,
  type CrmAppointmentRecord,
  type CrmAppointmentStatus,
  type Credentials,
  type FetchOptions,
  type FetchResult,
} from "./types";

export const BOULEVARD_PAGE_SIZE = 100;

function config() {
  const sandbox = (process.env.BOULEVARD_ENV ?? "").trim().toLowerCase() === "sandbox";
  return {
    apiKey: process.env.BOULEVARD_API_KEY?.trim() || "",
    secret: process.env.BOULEVARD_API_SECRET?.trim() || "",
    url: sandbox ? "https://sandbox.joinblvd.com/api/2020-01/admin" : "https://dashboard.boulevard.io/api/2020-01/admin",
  };
}

function unavailableReason(): string | null {
  const c = config();
  return c.apiKey && c.secret ? null : "Boulevard isn't available yet. RevOS is still setting up its Boulevard access.";
}

/** The Basic auth header for one business (exported for tests). */
export function boulevardAuth(apiKey: string, secret: string, businessId: string, unixSeconds: number): string {
  const payload = `blvd-admin-v1${businessId}${unixSeconds}`;
  const signature = crypto.createHmac("sha256", Buffer.from(secret, "base64")).update(payload, "utf8").digest("base64");
  return `Basic ${Buffer.from(`${apiKey}:${signature}${payload}`, "utf8").toString("base64")}`;
}

/** A bare business id from what a clinic pastes (an id, a URN, or a dashboard URL). */
export function cleanBusinessId(v: string | undefined): string {
  const t = (v ?? "").trim();
  const m = t.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  if (!m) throw new CrmError("Enter your Boulevard Business ID (it looks like 1a2b3c4d-…). It's in Settings › Business information.", "input");
  return m[0].toLowerCase();
}

async function gql(businessId: string, query: string, variables: Record<string, unknown>): Promise<Record<string, unknown>> {
  const reason = unavailableReason();
  if (reason) throw new CrmError(reason, "unavailable");
  const c = config();
  const init = (): RequestInit => ({
    method: "POST",
    headers: {
      Authorization: boulevardAuth(c.apiKey, c.secret, businessId, Math.floor(Date.now() / 1000)),
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ query, variables }),
  });
  let res = await requestJson("Boulevard", c.url, init());
  if (res.status === 429) {
    await http.sleep(retryAfterMs(res.headers));
    res = await requestJson("Boulevard", c.url, init());
  }
  if (res.status === 401 || res.status === 403) {
    throw new CrmError("Boulevard didn't accept RevOS for this business. Check the Business ID, and that the business has added RevOS's app.", "auth");
  }
  if (res.status === 429) throw new CrmError("Boulevard is busy right now. Try again in a minute.", "rate");
  if (res.status >= 400) throw new CrmError(`Boulevard returned an error (${res.status}). Try again later.`, "upstream");
  const body = obj(res.body);
  if (arr(body.errors).length) throw new CrmError("Boulevard couldn't answer that. Try again later.", "upstream");
  return obj(body.data);
}

const LOCATIONS = `query Locations($first: Int!) { locations(first: $first) { edges { node { id name tz } } } }`;

async function listLocations(businessId: string): Promise<{ id: string; name: string }[]> {
  const data = await gql(businessId, LOCATIONS, { first: 100 });
  return arr(obj(data.locations).edges)
    .map((e) => obj(obj(e).node))
    .map((n) => ({ id: str(n.id) ?? "", name: str(n.name) ?? "Location" }))
    .filter((l) => l.id);
}

async function connect(input: Record<string, string>, pending: Credentials | null): Promise<ConnectOutcome> {
  const reason = unavailableReason();
  if (reason) throw new CrmError(reason, "unavailable");
  const businessId = pending?.businessId ?? cleanBusinessId(input.businessId);
  const locations = await listLocations(businessId);
  if (!locations.length) throw new CrmError("That Boulevard business has no locations RevOS can see.", "input");
  const chosen = input.locationId ? locations.find((l) => l.id === input.locationId) : locations.length === 1 ? locations[0] : null;
  if (!chosen) {
    return {
      status: "pending",
      credentials: { businessId },
      accountLabel: null,
      externalId: businessId,
      step: { kind: "choose", field: "locationId", label: "Which location?", options: locations.map((l) => ({ value: l.id, label: l.name })) },
    };
  }
  return { status: "connected", credentials: { businessId, locationId: chosen.id }, accountLabel: chosen.name, externalId: businessId };
}

const CLIENTS = `query Clients($first: Int!, $after: String, $query: QueryString) {
  clients(first: $first, after: $after, query: $query) {
    pageInfo { hasNextPage endCursor }
    edges { node { id firstName lastName email mobilePhone } }
  }
}`;

async function fetchLeads(creds: Credentials, opts: FetchOptions): Promise<FetchResult> {
  const { businessId } = creds;
  if (!businessId) throw new CrmError("Connect Boulevard again.", "auth");
  const cur = decodeCursor(opts.cursor);
  const after = typeof cur?.a === "string" ? cur.a : null;
  const start = typeof cur?.n === "number" ? cur.n : 0;
  const since =
    typeof cur?.s === "string" && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(cur.s) ? cur.s : cur ? null : opts.since ? opts.since.toISOString() : null;
  const records: LeadRecord[] = [];
  let cursor = after;
  let more = true;
  while (more && records.length < opts.limit) {
    const data = await gql(businessId, CLIENTS, {
      first: Math.min(BOULEVARD_PAGE_SIZE, opts.limit - records.length),
      after: cursor,
      query: since ? `updatedAt >= '${since}'` : null,
    });
    const conn = obj(data.clients);
    for (const e of arr(conn.edges)) {
      const n = obj(obj(e).node);
      records.push({ externalId: str(n.id), firstName: str(n.firstName), lastName: str(n.lastName), email: str(n.email), phones: [str(n.mobilePhone)], status: null });
    }
    const page = obj(conn.pageInfo);
    more = page.hasNextPage === true;
    cursor = str(page.endCursor);
  }
  return { records, startIndex: start, nextCursor: more && cursor ? encodeCursor({ a: cursor, n: start + records.length, s: since }) : null };
}

const APPOINTMENTS = `query Appointments($locationId: ID!, $first: Int!, $after: String, $query: QueryString) {
  appointments(locationId: $locationId, first: $first, after: $after, query: $query) {
    pageInfo { hasNextPage endCursor }
    edges { node {
      id startAt cancelled state
      client { id firstName lastName email mobilePhone }
      appointmentServices { service { id name } }
    } }
  }
}`;

export function boulevardStatus(state: string | null, cancelled: boolean): CrmAppointmentStatus {
  if (cancelled) return "cancelled";
  const s = (state ?? "").toUpperCase();
  if (s.includes("NO_SHOW") || s.includes("NOSHOW")) return "no_show";
  if (s.includes("CANCEL")) return "cancelled";
  if (s === "ARRIVED" || s === "ACTIVE") return "arrived";
  if (s === "FINAL" || s === "COMPLETED") return "completed";
  return "booked";
}

async function fetchAppointments(creds: Credentials, opts: { fromDay: string; toDay: string }): Promise<CrmAppointmentRecord[]> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(opts.fromDay) || !/^\d{4}-\d{2}-\d{2}$/.test(opts.toDay)) throw new CrmError("Bad dates.", "input");
  const { businessId, locationId } = creds;
  if (!businessId || !locationId) throw new CrmError("Connect Boulevard again.", "auth");
  const out: CrmAppointmentRecord[] = [];
  let after: string | null = null;
  for (let i = 0; i < 50; i++) {
    // Start times are instants; a day either side covers any US zone, and the sync keeps the clinic's days.
    const data = await gql(businessId, APPOINTMENTS, {
      locationId,
      first: BOULEVARD_PAGE_SIZE,
      after,
      query: `startAt >= '${opts.fromDay}T00:00:00Z' AND startAt < '${opts.toDay}T12:00:00Z'`,
    });
    const conn = obj(data.appointments);
    for (const e of arr(conn.edges)) {
      const n = obj(obj(e).node);
      const id = str(n.id);
      const client = obj(n.client);
      const start = str(n.startAt);
      if (!id || !start || !str(client.id)) continue;
      const service = obj(obj(arr(n.appointmentServices)[0]).service);
      out.push({
        externalId: id,
        startLocal: null,
        startUtc: start,
        status: boulevardStatus(str(n.state), n.cancelled === true),
        serviceId: str(service.id),
        serviceName: str(service.name),
        person: { externalId: str(client.id), firstName: str(client.firstName), lastName: str(client.lastName), email: str(client.email), phone: str(client.mobilePhone) },
      });
    }
    const page = obj(conn.pageInfo);
    if (page.hasNextPage !== true) break;
    after = str(page.endCursor);
    if (!after) break;
  }
  return out;
}

export const boulevard: CrmAdapter = {
  provider: "boulevard",
  label: "Boulevard",
  unavailableReason,
  connectFields: [
    {
      name: "businessId",
      label: "Business ID",
      type: "text",
      placeholder: "1a2b3c4d-…",
      help: "In Boulevard: Settings › Business information. The business must have added RevOS's app.",
    },
  ],
  connect,
  fetchLeads,
  fetchAppointments,
};
