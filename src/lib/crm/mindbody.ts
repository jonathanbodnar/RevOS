/**
 * Mindbody connector, Public API v6 (built to the docs; RevOS has no Mindbody
 * developer key yet, so it has never run against a live site).
 *
 * Needs RevOS's own developer account:
 *   MINDBODY_API_KEY          developer API key (sent as Api-Key)
 *   MINDBODY_SOURCE_NAME      the developer account's source name
 *   MINDBODY_SOURCE_PASSWORD  its source password
 * Until all three are set the card says Mindbody isn't available yet.
 *
 * Flow:
 *  1. The clinic enters its Site ID. We ask Mindbody for an activation link
 *     and code (GET /site/activationcode). The owner opens the link and logs
 *     in (or enters the code under Manager Tools > Mindbody Add Ons > API
 *     Integrations) to approve RevOS.
 *  2. "Check": Mindbody creates staff credentials for the integration
 *     ("_" + source name, same password) when the site is approved. We issue
 *     a staff token with them (POST /usertoken/issue) and read one client to
 *     prove access. No clinic password is ever asked for or stored.
 *  3. Syncs page GET /client/clients (200 per page, request.lastModifiedDate
 *     for later syncs) with that token.
 *
 * Before turning this on: Mindbody's API terms (§8) limit caching Mindbody
 * data past 48 hours, which conflicts with keeping clients as leads. Get
 * Mindbody's written OK first (docs/call-center-import.md).
 */
import type { LeadRecord } from "../call-center/import";
import { arr, http, obj, requestJson, retryAfterMs, str } from "./http";
import {
  CrmError,
  decodeCursor,
  encodeCursor,
  type BookingConfig,
  type BookingField,
  type ConnectOutcome,
  type CrmAdapter,
  type CrmBookingRequest,
  type CrmAppointmentRecord,
  type CrmAppointmentStatus,
  type CrmBookingResult,
  type CrmNoteRecord,
  type CrmPersonRef,
  type Credentials,
  type FetchOptions,
  type FetchResult,
} from "./types";

export const MINDBODY_BASE = "https://api.mindbodyonline.com/public/v6";
export const MINDBODY_PAGE_SIZE = 200;

function config() {
  return {
    apiKey: process.env.MINDBODY_API_KEY?.trim() || "",
    sourceName: process.env.MINDBODY_SOURCE_NAME?.trim() || "",
    sourcePassword: process.env.MINDBODY_SOURCE_PASSWORD || "",
  };
}

function unavailableReason(): string | null {
  const c = config();
  if (!c.apiKey || !c.sourceName || !c.sourcePassword) {
    return "Mindbody isn't available yet. RevOS is still setting up its Mindbody access. Upload a spreadsheet for now.";
  }
  return null;
}

function headers(siteId: string, token?: string): Record<string, string> {
  const h: Record<string, string> = {
    "Api-Key": config().apiKey,
    SiteId: siteId,
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

function errorCode(body: unknown): string | null {
  return str(obj(obj(body).Error).Code);
}

async function call(
  method: "GET" | "POST",
  path: string,
  siteId: string,
  opts: { query?: [string, string][]; body?: unknown; token?: string } = {},
): Promise<Record<string, unknown>> {
  const url = new URL(`${MINDBODY_BASE}${path}`);
  for (const [k, v] of opts.query ?? []) url.searchParams.append(k, v);
  const init: RequestInit = {
    method,
    headers: headers(siteId, opts.token),
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  };
  let res = await requestJson("Mindbody", url.toString(), init);
  if (res.status === 429) {
    await http.sleep(retryAfterMs(res.headers));
    res = await requestJson("Mindbody", url.toString(), init);
  }
  if (res.status < 400) return obj(res.body);
  const code = errorCode(res.body);
  if (res.status === 429 || code === "TooManyRequests") {
    throw new CrmError("Mindbody is busy right now. Try again in a minute.", "rate");
  }
  if (code === "InvalidSiteId") throw new CrmError("Mindbody doesn't recognize that Site ID.", "input");
  if (code === "DeniedAccess" || code === "InvalidUserCredentials" || code === "StaffMemberNotFound" || res.status === 401 || res.status === 403) {
    throw new CrmError(
      "Mindbody hasn't approved RevOS for this site yet. The owner needs to open the approval link and log in.",
      "pending",
    );
  }
  if (code === "SQLDBMaintenance") throw new CrmError("Mindbody is down for maintenance. Try again later.", "upstream");
  throw new CrmError(`Mindbody returned an error (${res.status}). Try again later.`, "upstream");
}

function cleanSiteId(v: string | undefined): string {
  const id = (v ?? "").trim();
  if (!/^-?\d{1,10}$/.test(id)) {
    throw new CrmError("Enter your Mindbody Site ID (numbers only). It's in your Mindbody account settings.", "input");
  }
  return id;
}

/** A staff token for the integration's auto-created "_SourceName" login. */
async function issueToken(siteId: string): Promise<string> {
  const c = config();
  const body = await call("POST", "/usertoken/issue", siteId, {
    body: { Username: `_${c.sourceName}`, Password: c.sourcePassword },
  });
  const token = str(body.AccessToken);
  if (!token) throw new CrmError("Mindbody didn't return a sign-in token. Try again later.", "upstream");
  return token;
}

async function siteName(siteId: string): Promise<string | null> {
  const body = await call("GET", "/site/sites", siteId, { query: [["request.siteIds[0]", siteId]] });
  return str(obj(arr(body.Sites)[0]).Name);
}

async function connect(input: Record<string, string>, pending: Credentials | null): Promise<ConnectOutcome> {
  const reason = unavailableReason();
  if (reason) throw new CrmError(reason, "unavailable");

  if (input.action === "check") {
    if (!pending?.siteId) throw new CrmError("Start again and enter your Site ID.", "input");
    const siteId = pending.siteId;
    const token = await issueToken(siteId);
    // Prove we can read clients, not just sign in.
    await call("GET", "/client/clients", siteId, { token, query: [["request.limit", "1"]] });
    const name = (await siteName(siteId)) ?? `Site ${siteId}`;
    return { status: "connected", credentials: { siteId }, accountLabel: name, externalId: siteId };
  }

  const siteId = input.action === "resume" && pending?.siteId ? pending.siteId : cleanSiteId(input.siteId);
  const body = await call("GET", "/site/activationcode", siteId);
  return {
    status: "pending",
    credentials: { siteId },
    accountLabel: `Site ${siteId}`,
    externalId: siteId,
    step: { kind: "approve", url: str(body.ActivationLink), code: str(body.ActivationCode) },
  };
}

function clientRecord(c: unknown): LeadRecord {
  const o = obj(c);
  const stage = str(obj(o.ProspectStage).Description);
  return {
    externalId: str(o.UniqueId) ?? str(o.Id),
    firstName: str(o.FirstName),
    lastName: str(o.LastName),
    email: str(o.Email),
    phones: [str(o.MobilePhone), str(o.HomePhone), str(o.WorkPhone)],
    // A prospect's stage reads best as a status ("Prospect" otherwise);
    // members carry their membership status (Active, Non-Member, …).
    status: o.IsProspect === true ? (stage ?? "Prospect") : str(o.Status),
  };
}

async function fetchLeads(creds: Credentials, opts: FetchOptions): Promise<FetchResult> {
  const reason = unavailableReason();
  if (reason) throw new CrmError(reason, "unavailable");
  const siteId = creds.siteId;
  if (!siteId) throw new CrmError("Connect Mindbody again.", "auth");
  const cur = decodeCursor(opts.cursor);
  const start = typeof cur?.o === "number" && cur.o >= 0 && cur.o <= 10_000_000 ? Math.floor(cur.o) : 0;
  const since =
    typeof cur?.s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(cur.s)
      ? cur.s
      : cur
        ? null
        : opts.since
          ? opts.since.toISOString().slice(0, 10)
          : null;

  const token = await issueToken(siteId);
  const records: LeadRecord[] = [];
  let offset = start;
  let more = true;
  while (more && records.length < opts.limit) {
    const limit = Math.min(MINDBODY_PAGE_SIZE, opts.limit - records.length);
    const query: [string, string][] = [
      ["request.limit", String(limit)],
      ["request.offset", String(offset)],
    ];
    if (since) query.push(["request.lastModifiedDate", since]);
    const body = await call("GET", "/client/clients", siteId, { token, query });
    const clients = arr(body.Clients);
    for (const c of clients) records.push(clientRecord(c));
    offset += clients.length;
    const total = Number(obj(body.PaginationResponse).TotalResults);
    more = clients.length >= limit && (!Number.isFinite(total) || offset < total);
  }
  return { records, startIndex: start, nextCursor: more ? encodeCursor({ o: offset, s: since }) : null };
}

// ── Bookings and notes (RevOS 2.0; built to the Public API v6 docs, not yet run live) ──
//
//  - The client: found by phone (GET /client/clients?request.searchText=…),
//    else by email, else added (POST /client/addclient).
//  - Booking: POST /appointment/addappointment with ClientId, LocationId,
//    SessionTypeId, StaffId and StartDateTime (site local time) → Appointment.Id.
//  - Settings: GET /site/locations, /site/sessiontypes, /staff/staff.
//  - Notes: GET /client/clientformulanotes?request.clientId=… → FormulaNotes.

function phoneDigits(v: unknown): string {
  return (str(v) ?? "").replace(/\D/g, "");
}

/**
 * The one Mindbody client whose phone is this patient's. Never by email
 * alone (families share emails), never a search result whose phone doesn't
 * match. Null when not found or more than one client has the number.
 */
async function findClient(siteId: string, token: string, person: CrmPersonRef): Promise<string | null> {
  if (!person.phone) return null;
  const body = await call("GET", "/client/clients", siteId, {
    token,
    query: [
      ["request.searchText", person.phone],
      ["request.limit", "10"],
    ],
  });
  const ids = Array.from(
    new Set(
      arr(body.Clients)
        .map(obj)
        .filter((c) => [c.MobilePhone, c.HomePhone, c.WorkPhone].some((p) => phoneDigits(p).endsWith(person.phone!)))
        .map((c) => str(c.Id))
        .filter((x): x is string => !!x),
    ),
  );
  if (ids.length > 1) throw new CrmError("More than one client in Mindbody has this phone number. Do this one in Mindbody by hand.", "input");
  return ids[0] ?? null;
}

async function addClient(siteId: string, token: string, req: CrmBookingRequest): Promise<string> {
  const body = await call("POST", "/client/addclient", siteId, {
    token,
    body: { FirstName: req.firstName ?? "Guest", LastName: req.lastName ?? "Guest", MobilePhone: req.phone, Email: req.email ?? undefined },
  });
  const id = str(obj(body.Client).Id);
  if (!id) throw new CrmError("Mindbody didn't add the client. Book it there by hand.", "upstream");
  return id;
}

function numericId(v: string | undefined, label: string): number {
  const n = Number((v ?? "").trim());
  if (!Number.isInteger(n) || n <= 0) throw new CrmError(`Pick the ${label} in the booking settings first.`, "input");
  return n;
}

async function bookAppointment(creds: Credentials, config: BookingConfig, req: CrmBookingRequest): Promise<CrmBookingResult> {
  const reason = unavailableReason();
  if (reason) throw new CrmError(reason, "unavailable");
  const siteId = creds.siteId;
  if (!siteId) throw new CrmError("Connect Mindbody again.", "auth");
  const locationId = numericId(config.locationId, "location");
  const sessionTypeId = numericId(config.sessionTypeId, "consult type");
  const staffId = numericId(config.staffId, "provider");
  const token = await issueToken(siteId);
  const clientId = (await findClient(siteId, token, req)) ?? (await addClient(siteId, token, req));
  let body: Record<string, unknown>;
  try {
    body = await call("POST", "/appointment/addappointment", siteId, {
      token,
      body: {
        ClientId: clientId,
        LocationId: locationId,
        SessionTypeId: sessionTypeId,
        StaffId: staffId,
        StartDateTime: `${req.startLocal}:00`,
        Notes: req.notes,
        SendEmail: false,
        ApplyPayment: false,
      },
    });
  } catch (e) {
    // No clear answer to the call that makes the appointment: Mindbody may have it.
    if (e instanceof CrmError && e.kind !== "upstream") throw e;
    throw new CrmError("Mindbody didn't answer when booking. Check Mindbody before booking it again.", "upstream", true);
  }
  const id = str(obj(body.Appointment).Id);
  if (!id) throw new CrmError("Mindbody didn't confirm the appointment. Check Mindbody before booking it again.", "upstream", true);
  return { externalId: id };
}

/** An appointment the client already has at that time (GET /appointment/staffappointments), or null. */
async function findAppointment(creds: Credentials, _config: BookingConfig, req: CrmBookingRequest): Promise<string | null> {
  const reason = unavailableReason();
  if (reason) throw new CrmError(reason, "unavailable");
  const siteId = creds.siteId;
  if (!siteId) throw new CrmError("Connect Mindbody again.", "auth");
  const token = await issueToken(siteId);
  const clientId = await findClient(siteId, token, req);
  if (!clientId) return null;
  const day = req.startLocal.slice(0, 10);
  const body = await call("GET", "/appointment/staffappointments", siteId, {
    token,
    query: [
      ["request.clientId", clientId],
      ["request.startDate", `${day}T00:00:00`],
      ["request.endDate", `${day}T23:59:59`],
    ],
  });
  for (const raw of arr(body.Appointments)) {
    const a = obj(raw);
    const start = str(a.StartDateTime);
    // This client's appointment at this time; a staff list can hold others.
    if (str(a.ClientId) !== clientId) continue;
    if (start && start.slice(0, 16) === req.startLocal.slice(0, 16) && !/cancel/i.test(str(a.Status) ?? "")) {
      return str(a.Id) ?? "found";
    }
  }
  return null;
}

async function bookingFields(creds: Credentials): Promise<BookingField[]> {
  const reason = unavailableReason();
  if (reason) throw new CrmError(reason, "unavailable");
  const siteId = creds.siteId;
  if (!siteId) throw new CrmError("Connect Mindbody again.", "auth");
  const token = await issueToken(siteId);
  const [locations, sessionTypes, staff] = [
    await call("GET", "/site/locations", siteId, { token }),
    await call("GET", "/site/sessiontypes", siteId, { token }),
    await call("GET", "/staff/staff", siteId, { token }),
  ];
  const opt = (id: unknown, label: string | null) => ({ value: str(id) ?? "", label: label ?? "Unnamed" });
  const types = arr(sessionTypes.SessionTypes).map(obj);
  const appointmentTypes = types.filter((t) => /appointment/i.test(str(t.Type) ?? ""));
  return [
    {
      name: "locationId",
      label: "Location",
      required: true,
      options: arr(locations.Locations).map(obj).map((l) => opt(l.Id, str(l.Name))).filter((o) => o.value),
    },
    {
      name: "sessionTypeId",
      label: "Consult type",
      required: true,
      options: (appointmentTypes.length ? appointmentTypes : types).map((t) => opt(t.Id, str(t.Name))).filter((o) => o.value),
      help: "The appointment type the call center books consults as.",
    },
    {
      name: "staffId",
      label: "Provider",
      required: true,
      options: arr(staff.StaffMembers)
        .map(obj)
        .map((s) => opt(s.Id, str(s.DisplayName) ?? ([str(s.FirstName), str(s.LastName)].filter(Boolean).join(" ") || null)))
        .filter((o) => o.value),
    },
  ];
}

async function fetchNotes(creds: Credentials, person: CrmPersonRef, opts: { limit: number }): Promise<CrmNoteRecord[]> {
  const reason = unavailableReason();
  if (reason) throw new CrmError(reason, "unavailable");
  const siteId = creds.siteId;
  if (!siteId) throw new CrmError("Connect Mindbody again.", "auth");
  const token = await issueToken(siteId);
  const clientId = await findClient(siteId, token, person);
  if (!clientId) throw new CrmError("This patient isn't in Mindbody (no client with this phone or email).", "not_found");
  const body = await call("GET", "/client/clientformulanotes", siteId, {
    token,
    query: [
      ["request.clientId", clientId],
      ["request.limit", String(Math.min(opts.limit, 200))],
    ],
  });
  const out: CrmNoteRecord[] = [];
  for (const raw of arr(body.FormulaNotes)) {
    const n = obj(raw);
    const text = str(n.Note);
    const id = str(n.Id);
    const when = str(n.EntryDate);
    const notedAt = when ? new Date(when) : null;
    if (!text || !id || !notedAt || Number.isNaN(notedAt.getTime())) continue;
    const author = [str(n.StaffFirstName), str(n.StaffLastName)].filter(Boolean).join(" ") || str(n.StaffName);
    out.push({ externalId: id, notedAt, author: author ? author.slice(0, 80) : null, body: text.slice(0, 4000) });
  }
  return out.sort((a, b) => b.notedAt.getTime() - a.notedAt.getTime()).slice(0, opts.limit);
}

// ── Appointments into RevOS (two-way; built to the v6 docs, not yet run live) ──
//
// GET /appointment/staffappointments?request.startDate&request.endDate
//   &request.limit&request.offset → { Appointments: [{ Id, StartDateTime (site
//   local), Status, ClientId, SessionTypeId }], PaginationResponse }, then the
//   clients in batches: GET /client/clients?request.clientIds=…
// Mindbody's appointment statuses: Booked, Confirmed, Requested (on the
// books), Arrived, Completed, NoShow, Cancelled, LateCancelled.

export function mindbodyStatus(raw: string | null): CrmAppointmentStatus {
  const s = (raw ?? "").toLowerCase().replace(/[^a-z]/g, "");
  if (s === "noshow") return "no_show";
  if (s.includes("cancel")) return "cancelled";
  if (s === "arrived") return "arrived";
  if (s === "completed") return "completed";
  return "booked";
}

async function fetchAppointments(creds: Credentials, opts: { fromDay: string; toDay: string; config: Record<string, string> }): Promise<CrmAppointmentRecord[]> {
  const reason = unavailableReason();
  if (reason) throw new CrmError(reason, "unavailable");
  const siteId = creds.siteId;
  if (!siteId) throw new CrmError("Connect Mindbody again.", "auth");
  // One Mindbody site can hold several RevOS clinics: only this clinic's location.
  const locationId = opts.config.locationId;
  if (!locationId) throw new CrmError("Pick the clinic's Mindbody location in the booking settings first.", "input");
  const token = await issueToken(siteId);
  const raw: Record<string, unknown>[] = [];
  for (let offset = 0; offset < 10_000; offset += MINDBODY_PAGE_SIZE) {
    const body = await call("GET", "/appointment/staffappointments", siteId, {
      token,
      query: [
        ["request.startDate", `${opts.fromDay}T00:00:00`],
        ["request.endDate", `${opts.toDay}T00:00:00`],
        ["request.limit", String(MINDBODY_PAGE_SIZE)],
        ["request.offset", String(offset)],
        ["request.locationIds", locationId],
      ],
    });
    const page = arr(body.Appointments).map(obj).filter((a) => !str(a.LocationId) || str(a.LocationId) === locationId);
    raw.push(...page);
    if (page.length < MINDBODY_PAGE_SIZE) break;
  }
  // The people, 50 at a time.
  const ids = Array.from(new Set(raw.map((a) => str(a.ClientId)).filter((x): x is string => !!x)));
  const people = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < ids.length; i += 50) {
    const body = await call("GET", "/client/clients", siteId, { token, query: ids.slice(i, i + 50).map((id) => ["request.clientIds", id] as [string, string]) });
    for (const c of arr(body.Clients).map(obj)) {
      const id = str(c.Id);
      if (id) people.set(id, c);
    }
  }
  const out: CrmAppointmentRecord[] = [];
  for (const a of raw) {
    const id = str(a.Id);
    const start = str(a.StartDateTime);
    const clientId = str(a.ClientId);
    if (!id || !start || !clientId) continue;
    const c = people.get(clientId) ?? {};
    out.push({
      externalId: id,
      startLocal: start.slice(0, 16),
      status: mindbodyStatus(str(a.Status)),
      serviceId: str(a.SessionTypeId),
      serviceName: str(obj(a.SessionType).Name) ?? null,
      person: {
        // The same id lead imports keep (clientRecord: UniqueId, else Id).
        externalId: str(c.UniqueId) ?? clientId,
        firstName: str(c.FirstName),
        lastName: str(c.LastName),
        email: str(c.Email),
        phone: str(c.MobilePhone) ?? str(c.HomePhone) ?? str(c.WorkPhone),
        phones: [str(c.MobilePhone), str(c.HomePhone), str(c.WorkPhone)],
      },
    });
  }
  return out;
}

export const mindbody: CrmAdapter = {
  provider: "mindbody",
  label: "Mindbody",
  unavailableReason,
  connectFields: [
    {
      name: "siteId",
      label: "Site ID",
      type: "text",
      placeholder: "e.g. 123456",
      help: "Your Mindbody Site ID. We'll give you a link for the account owner to approve RevOS.",
    },
  ],
  connect,
  fetchLeads,
  bookAppointment,
  findAppointment,
  bookingFields,
  fetchNotes,
  fetchAppointments,
};
